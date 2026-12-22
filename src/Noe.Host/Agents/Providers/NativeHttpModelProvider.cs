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
        _invoker = new HttpMessageInvoker(handler ?? NativeProviderHttpPool.Shared, disposeHandler: false);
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
        var files = await NativeProviderHttp.ReadAttachmentFilesAsync(request, ct).ConfigureAwait(false);
        var body = NativeWireWriter.Write(request, target, files, _options.DefaultAnthropicMaxTokens);

        var (response, timeout) = await NativeProviderHttp.SendWithRetryAsync(
            _invoker,
            _options,
            _time,
            () => CreateRequest(target, request.Credential, body),
            ReadFailureAsync,
            ct,
            request.FailFastOnRateLimit).ConfigureAwait(false);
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
            throw NativeProviderHttp.MapStreamFailure(ex, _options.IdleTimeout, ct);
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
                throw NativeProviderHttp.MapStreamFailure(ex, _options.IdleTimeout, ct);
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

    private static JsonDocument? ParseItem(string eventType, ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty || data.SequenceEqual("[DONE]"u8))
        {
            return null;
        }

        var reader = new Utf8JsonReader(data);
        return JsonDocument.ParseValue(ref reader);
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
        message.Headers.Accept.Add(NativeProviderHttp.EventStreamMediaType);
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
        var retryAfter = NativeProviderHttp.GetRetryAfter(response, _time);
        var fallback = response.ReasonPhrase ?? "";
        var (type, message) = await NativeProviderHttp.ReadFailureAsync(
            response,
            _options.MaxErrorBodyBytes,
            body => ErrorDetail(body.Span, fallback),
            ("", fallback),
            ct).ConfigureAwait(false);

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

            var type = ProviderJson.Str(error, "type");
            var code = ProviderJson.Str(error, "code");
            var message = ProviderJson.Str(error, "message");
            return ($"{type} {code}".Trim(), message ?? fallback);
        }
        catch (JsonException)
        {
            return ("", body.Length > 0 ? Encoding.UTF8.GetString(body[..Math.Min(body.Length, 400)]) : fallback);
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
    /// </summary>
    public static IServiceCollection AddNoeModelClients(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(_ => NativeCliOptions.FromEnvironment());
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
