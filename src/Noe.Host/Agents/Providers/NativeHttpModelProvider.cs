using System.Net;
using System.Net.Http.Headers;
using System.Net.ServerSentEvents;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Contracts.Ui;
using Noe.Providers.Profiles;

namespace Noe.Host.Agents.Providers;

/// <summary>Bounds for <see cref="NativeHttpModelProvider"/>.</summary>
public sealed record NativeProviderOptions
{
    /// <summary>Longest wait for response headers (per attempt) and between two stream reads.</summary>
    public TimeSpan IdleTimeout { get; init; } = TimeSpan.FromSeconds(120);

    /// <summary>Cap on the streamed body of one call.</summary>
    public long MaxResponseBytes { get; init; } = 64L * 1024 * 1024;

    /// <summary>Cap on how much of an error body is read for the failure message.</summary>
    public int MaxErrorBodyBytes { get; init; } = 16 * 1024;

    /// <summary>Total attempts for transient and rate-limit failures, all before the first event is yielded.</summary>
    public int MaxAttempts { get; init; } = 3;

    public TimeSpan BaseRetryDelay { get; init; } = TimeSpan.FromMilliseconds(500);

    public TimeSpan MaxRetryDelay { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary><c>max_tokens</c> for Anthropic when the request sets none (the field is required there).</summary>
    public int DefaultAnthropicMaxTokens { get; init; } = 16_384;

    public string AnthropicVersion { get; init; } = "2023-06-01";
}

/// <summary>
/// Noe-native <see cref="INoeModelClient"/> over pooled HTTP: OpenAI Chat Completions (also Mistral, xAI and any
/// OpenAI-compatible server), OpenAI Responses and Anthropic Messages. Every instance shares one
/// <see cref="SocketsHttpHandler"/>, so connections (HTTP/2 where offered) are reused across workspaces and threads.
/// Retries happen only before the first event, so streamed output is never duplicated.
/// </summary>
public sealed class NativeHttpModelProvider : INoeModelClient, IDisposable
{
    private static readonly Lazy<SocketsHttpHandler> s_sharedHandler = new(() => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
        ConnectTimeout = TimeSpan.FromSeconds(15),
        KeepAlivePingDelay = TimeSpan.FromSeconds(30),
        KeepAlivePingTimeout = TimeSpan.FromSeconds(15),
        KeepAlivePingPolicy = HttpKeepAlivePingPolicy.WithActiveRequests,
        AutomaticDecompression = DecompressionMethods.All,
    });

    private static readonly MediaTypeWithQualityHeaderValue s_eventStream = new("text/event-stream");

    private readonly HttpMessageInvoker _invoker;
    private readonly NativeProviderOptions _options;
    private readonly TimeProvider _time;

    /// <summary>DI constructor: shared pooled handler, default bounds.</summary>
    public NativeHttpModelProvider()
        : this(null)
    {
    }

    /// <param name="options">Bounds; defaults when <see langword="null"/>.</param>
    /// <param name="handler">Transport; the process-wide pooled handler when <see langword="null"/>. Never disposed here.</param>
    /// <param name="timeProvider">Clock for retry backoff.</param>
    public NativeHttpModelProvider(NativeProviderOptions? options, HttpMessageHandler? handler = null, TimeProvider? timeProvider = null)
    {
        _options = options ?? new NativeProviderOptions();
        _invoker = new HttpMessageInvoker(handler ?? s_sharedHandler.Value, disposeHandler: false);
        _time = timeProvider ?? TimeProvider.System;
    }

    public void Dispose() => _invoker.Dispose();

    public bool Supports(NoeModelEndpoint endpoint) => endpoint is not null && Resolve(endpoint) is not null;

    public async IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var target = Resolve(request.Endpoint)
            ?? throw new NoeModelException(NoeModelErrorKind.ModelUnavailable,
                $"Provider type '{request.Endpoint.ProviderType}' is not supported by the native client.");
        var files = await ReadFilesAsync(request, ct).ConfigureAwait(false);
        var body = NativeWireWriter.Write(request, target, files, _options.DefaultAnthropicMaxTokens);

        var (response, timeout) = await SendWithRetryAsync(target, request.Credential, body, ct).ConfigureAwait(false);
        using var responseScope = response;
        using var timeoutScope = timeout;

        NativeStreamDecoder decoder = target.Api switch
        {
            WireApi.ChatCompletions => new ChatCompletionsDecoder(),
            WireApi.Responses => new ResponsesDecoder(),
            _ => new AnthropicDecoder(),
        };

        timeout.CancelAfter(_options.IdleTimeout);
        Stream raw;
        try
        {
            raw = await response.Content.ReadAsStreamAsync(timeout.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not NoeModelException)
        {
            throw MapStreamFailure(ex, ct);
        }

        await using var bounded = new BoundedReadStream(raw, _options.MaxResponseBytes);
        await using var items = SseParser.Create(bounded, ParseItem).EnumerateAsync(timeout.Token).GetAsyncEnumerator(timeout.Token);
        var pending = new List<NoeModelEvent>(4);
        while (true)
        {
            bool more;
            try
            {
                more = await items.MoveNextAsync().ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not NoeModelException)
            {
                throw MapStreamFailure(ex, ct);
            }

            if (!more)
            {
                break;
            }

            timeout.CancelAfter(_options.IdleTimeout);
            var data = items.Current.Data;
            using (data)
            {
                decoder.Decode(data?.RootElement, pending);
            }

            foreach (var evt in pending)
            {
                yield return evt;
            }

            pending.Clear();
            if (decoder.IsComplete)
            {
                break;
            }
        }

        decoder.Finish(pending);
        foreach (var evt in pending)
        {
            yield return evt;
        }
    }

    /// <summary>Maps an endpoint to its wire and URL, or <see langword="null"/> when this client cannot serve it.</summary>
    internal static NativeWireTarget? Resolve(NoeModelEndpoint endpoint)
    {
        if (endpoint.Kind is not (TeamSubscriptionKind.ApiKey or TeamSubscriptionKind.OpenAiCompatibleEndpoint)
            || string.IsNullOrWhiteSpace(endpoint.ModelId))
        {
            return null;
        }

        var official = endpoint.Kind == TeamSubscriptionKind.ApiKey;
        // Reasoning effort only where the wire accepts it for every model: xAI and Mistral reject it on some
        // models, and Anthropic thinking would need signed thinking blocks replayed, which the contract does not carry.
        (WireApi Api, string DefaultBase, bool StreamOptions, bool CacheKey, bool Effort)? shape = endpoint.ProviderType switch
        {
            "openai-chat" => (WireApi.ChatCompletions, "https://api.openai.com/v1/", true, official, true),
            "openai-responses" => (WireApi.Responses, "https://api.openai.com/v1/", false, official, true),
            "anthropic" when official => (WireApi.AnthropicMessages, "https://api.anthropic.com/v1/", false, false, false),
            "xai" when official => (WireApi.ChatCompletions, "https://api.x.ai/v1/", true, false, false),
            "mistral" when official => (WireApi.ChatCompletions, "https://api.mistral.ai/v1/", false, false, false),
            _ => null,
        };
        if (shape is not { } s)
        {
            return null;
        }

        var baseText = string.IsNullOrWhiteSpace(endpoint.ApiBaseUrl) ? s.DefaultBase : endpoint.ApiBaseUrl.Trim();
        if (!Uri.TryCreate(baseText, UriKind.Absolute, out var baseUri) || baseUri.Scheme is not ("https" or "http"))
        {
            return null;
        }

        return new NativeWireTarget(s.Api, OperationUri(baseUri, s.Api), s.StreamOptions, s.CacheKey, s.Effort);
    }

    /// <summary>
    /// Appends the operation path. A base that already ends with it is used as-is; an Anthropic base without a
    /// version segment (<c>https://api.anthropic.com</c>) gets <c>v1/</c>.
    /// </summary>
    private static Uri OperationUri(Uri baseUri, WireApi api)
    {
        var operation = api switch
        {
            WireApi.ChatCompletions => "chat/completions",
            WireApi.Responses => "responses",
            _ => "messages",
        };
        var path = baseUri.AbsolutePath.TrimEnd('/');
        if (path.EndsWith("/" + operation, StringComparison.OrdinalIgnoreCase))
        {
            return baseUri;
        }

        if (api == WireApi.AnthropicMessages && !path.EndsWith("/v1", StringComparison.OrdinalIgnoreCase))
        {
            operation = "v1/messages";
        }

        return new Uri(new UriBuilder(baseUri) { Path = path + "/" }.Uri, operation);
    }

    private static async Task<IReadOnlyDictionary<NoeContentPart.File, byte[]>> ReadFilesAsync(NoeModelRequest request, CancellationToken ct)
    {
        Dictionary<NoeContentPart.File, byte[]>? files = null;
        foreach (var message in request.Messages)
        {
            foreach (var part in message.Parts)
            {
                if (part is not NoeContentPart.File file || files?.ContainsKey(file) == true)
                {
                    continue;
                }

                try
                {
                    var info = new FileInfo(file.Path);
                    if (info.Length > NativeMedia.MaxFileBytes)
                    {
                        throw new NoeModelException(NoeModelErrorKind.InvalidRequest,
                            $"'{file.Name}' is larger than {NativeMedia.MaxFileBytes / (1024 * 1024)} MB.");
                    }

                    (files ??= []).Add(file, await File.ReadAllBytesAsync(file.Path, ct).ConfigureAwait(false));
                }
                catch (IOException ex)
                {
                    throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
                }
                catch (UnauthorizedAccessException ex)
                {
                    throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
                }
            }
        }

        return files ?? (IReadOnlyDictionary<NoeContentPart.File, byte[]>)new Dictionary<NoeContentPart.File, byte[]>(0);
    }

    private static JsonDocument? ParseItem(string eventType, ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty || data.SequenceEqual("[DONE]"u8))
        {
            return null;
        }

        var reader = new Utf8JsonReader(data);
        return JsonDocument.ParseValue(ref reader);
    }

    /// <summary>Sends with bounded retries. The returned token source belongs to the winning attempt and then guards the stream.</summary>
    private async Task<(HttpResponseMessage Response, CancellationTokenSource Timeout)> SendWithRetryAsync(
        NativeWireTarget target, NoeModelCredential credential, ReadOnlyMemory<byte> body, CancellationToken ct)
    {
        var attempts = Math.Max(1, _options.MaxAttempts);
        for (var attempt = 1; ; attempt++)
        {
            NoeModelException failure;
            var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(_options.IdleTimeout);
            var keep = false;
            try
            {
                using var message = CreateRequest(target, credential, body);
                var response = await _invoker.SendAsync(message, timeout.Token).ConfigureAwait(false);
                if (response.IsSuccessStatusCode)
                {
                    keep = true;
                    return (response, timeout);
                }

                using (response)
                {
                    failure = await ReadFailureAsync(response, timeout.Token).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (OperationCanceledException ex)
            {
                failure = new NoeModelException(NoeModelErrorKind.Transient,
                    $"The model provider did not respond within {_options.IdleTimeout.TotalSeconds:0.#}s.", inner: ex);
            }
            catch (HttpRequestException ex)
            {
                failure = new NoeModelException(NoeModelErrorKind.Transient,
                    $"Could not reach the model provider ({ex.HttpRequestError}).", inner: ex);
            }
            finally
            {
                if (!keep)
                {
                    timeout.Dispose();
                }
            }

            if (failure.Kind is not (NoeModelErrorKind.Transient or NoeModelErrorKind.RateLimited) || attempt >= attempts)
            {
                throw failure;
            }

            var backoff = failure.RetryAfter is { } wait && wait > TimeSpan.Zero
                ? wait
                : _options.BaseRetryDelay * Math.Pow(2, attempt - 1) * (0.8 + (Random.Shared.NextDouble() * 0.4));
            if (backoff > _options.MaxRetryDelay)
            {
                if (failure.RetryAfter is not null)
                {
                    throw failure; // The provider asks for a longer pause than we hold a turn open for.
                }

                backoff = _options.MaxRetryDelay;
            }

            await Task.Delay(backoff, _time, ct).ConfigureAwait(false);
        }
    }

    private HttpRequestMessage CreateRequest(NativeWireTarget target, NoeModelCredential credential, ReadOnlyMemory<byte> body)
    {
        var message = new HttpRequestMessage(HttpMethod.Post, target.Uri)
        {
            Version = HttpVersion.Version20,
            VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
            Content = new ReadOnlyMemoryContent(body),
        };
        message.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
        message.Headers.Accept.Add(s_eventStream);
        var key = credential?.Value;
        if (target.Api == WireApi.AnthropicMessages)
        {
            message.Headers.TryAddWithoutValidation("anthropic-version", _options.AnthropicVersion);
            if (!string.IsNullOrEmpty(key))
            {
                message.Headers.TryAddWithoutValidation("x-api-key", key);
            }
        }
        else if (!string.IsNullOrEmpty(key))
        {
            message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
        }

        return message;
    }

    private async Task<NoeModelException> ReadFailureAsync(HttpResponseMessage response, CancellationToken ct)
    {
        var status = (int)response.StatusCode;
        var retryAfter = response.Headers.RetryAfter is { } ra
            ? ra.Delta ?? (ra.Date is { } d ? d - _time.GetUtcNow() : null)
            : null;
        string type = "", message = response.ReasonPhrase ?? "";
        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            var buffer = new byte[_options.MaxErrorBodyBytes];
            var read = 0;
            int n;
            while (read < buffer.Length && (n = await stream.ReadAsync(buffer.AsMemory(read), ct).ConfigureAwait(false)) > 0)
            {
                read += n;
            }

            (type, message) = ErrorDetail(buffer.AsSpan(0, read), message);
        }
        catch (Exception ex) when (ex is IOException or HttpRequestException)
        {
            // The status alone classifies the failure.
        }

        return NativeProviderErrors.Create(status, type, message, retryAfter);
    }

    /// <summary>Extracts <c>error.type</c>/<c>code</c> and <c>error.message</c> from an OpenAI- or Anthropic-shaped error body.</summary>
    private static (string Type, string Message) ErrorDetail(ReadOnlySpan<byte> body, string fallback)
    {
        try
        {
            var reader = new Utf8JsonReader(body);
            using var doc = JsonDocument.ParseValue(ref reader);
            var root = doc.RootElement;
            var error = root.ValueKind == JsonValueKind.Object && root.TryGetProperty("error", out var e) ? e : root;
            if (error.ValueKind == JsonValueKind.String)
            {
                return ("", error.GetString() ?? fallback);
            }

            if (error.ValueKind != JsonValueKind.Object)
            {
                return ("", fallback);
            }

            var type = error.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
            var code = error.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : null;
            var message = error.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() : null;
            return ($"{type} {code}".Trim(), message ?? fallback);
        }
        catch (JsonException)
        {
            return ("", body.Length > 0 ? Encoding.UTF8.GetString(body[..Math.Min(body.Length, 400)]) : fallback);
        }
    }

    private Exception MapStreamFailure(Exception ex, CancellationToken ct) => ex switch
    {
        OperationCanceledException when ct.IsCancellationRequested => new OperationCanceledException(ct),
        OperationCanceledException => new NoeModelException(NoeModelErrorKind.Transient,
            $"The model stream was idle for more than {_options.IdleTimeout.TotalSeconds:0.#}s.", inner: ex),
        JsonException => new NoeModelException(NoeModelErrorKind.Other, "The model stream sent a malformed event.", inner: ex),
        _ => new NoeModelException(NoeModelErrorKind.Transient, "The model stream was interrupted.", inner: ex),
    };

    /// <summary>Counts streamed bytes and fails closed past the cap.</summary>
    private sealed class BoundedReadStream(Stream inner, long maxBytes) : Stream
    {
        private long _read;

        public override bool CanRead => true;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => _read; set => throw new NotSupportedException(); }

        public override async ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
            Count(await inner.ReadAsync(buffer, cancellationToken).ConfigureAwait(false));

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
            ReadAsync(buffer.AsMemory(offset, count), cancellationToken).AsTask();

        public override int Read(byte[] buffer, int offset, int count) => Count(inner.Read(buffer, offset, count));

        public override void Flush()
        {
        }

        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                inner.Dispose();
            }

            base.Dispose(disposing);
        }

        public override async ValueTask DisposeAsync()
        {
            await inner.DisposeAsync().ConfigureAwait(false);
            await base.DisposeAsync().ConfigureAwait(false);
        }

        private int Count(int n)
        {
            _read += n;
            return _read > maxBytes
                ? throw new NoeModelException(NoeModelErrorKind.Other, $"The model stream exceeded {maxBytes / (1024 * 1024)} MB.")
                : n;
        }
    }
}

public static class NoeModelClientServiceCollectionExtensions
{
    /// <summary>
    /// Registers the singleton <see cref="INoeModelClient"/>: a <see cref="NoeCompositeModelClient"/> over
    /// <see cref="NativeHttpModelProvider"/> (OpenAI Chat/Responses, Anthropic, xAI, Mistral),
    /// <see cref="GeminiModelClient"/> (Google Gemini API key) and, when the native agent store is registered, the
    /// workspace-scoped <see cref="CodexCliModelClient"/> and <see cref="ClaudeCodeCliModelClient"/>. CLI
    /// executables default to <c>codex</c> and <c>claude</c> on the host <c>PATH</c>; <c>NOE_CODEX_EXECUTABLE</c> and
    /// <c>NOE_CLAUDE_EXECUTABLE</c> or a registered <see cref="NativeCliOptions"/> override them.
    /// <c>NOE_CLI_MAX_PROCESSES</c> sets how many processes of each CLI may run at once.
    /// </summary>
    public static IServiceCollection AddNoeModelClients(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(_ => new NativeCliOptions
        {
            OpenCodeExecutable = Environment.GetEnvironmentVariable("NOE_OPENCODE_EXECUTABLE") is { Length: > 0 } opencode ? opencode : "opencode",
            AntigravityExecutable = Environment.GetEnvironmentVariable("NOE_ANTIGRAVITY_EXECUTABLE") is { Length: > 0 } agy ? agy : "agy",
            CodexExecutable = Environment.GetEnvironmentVariable("NOE_CODEX_EXECUTABLE") is { Length: > 0 } codex ? codex : "codex",
            ClaudeExecutable = Environment.GetEnvironmentVariable("NOE_CLAUDE_EXECUTABLE") is { Length: > 0 } claude ? claude : "claude",
            MaxConcurrentProcesses = int.TryParse(Environment.GetEnvironmentVariable("NOE_CLI_MAX_PROCESSES"),
                System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var processes) && processes > 0
                ? processes : NativeCliOptions.DefaultMaxConcurrentProcesses,
        });
        services.TryAddSingleton<INoeModelClient>(sp =>
        {
            List<INoeModelClient> clients = [new NativeHttpModelProvider(), new GeminiModelClient()];
            // CLI accounts live beside the workspace's agent journals. Without that store there is no workspace
            // home, so the CLI clients are left out and their subscriptions stay unsupported.
            var homes = sp.GetService<NativeCliAccountHomes>()
                ?? (sp.GetService<NoeAgentSessionStore>() is { } store ? new NativeCliAccountHomes(store) : null);
            if (homes is not null)
            {
                var options = sp.GetRequiredService<NativeCliOptions>();
                clients.Add(new CodexCliModelClient(homes, options));
                clients.Add(new ClaudeCodeCliModelClient(homes, options, sp.GetService<ClaudeWorkspaceRateLimits>()));
                clients.Add(new AntigravityCliModelClient(homes, options));
                clients.Add(new OpenCodeCliModelClient(homes, options));
            }

            return new NoeCompositeModelClient(clients);
        });
        return services;
    }
}
