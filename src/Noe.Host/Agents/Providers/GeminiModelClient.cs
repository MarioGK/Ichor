using System.Buffers;
using System.Net;
using System.Net.Http.Headers;
using System.Net.ServerSentEvents;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;

namespace Noe.Host.Agents.Providers;

/// <summary>
/// Google Gemini (<c>generativelanguage.googleapis.com</c>, <c>streamGenerateContent?alt=sse</c>) for a workspace's
/// <c>google-genai</c> API-key subscription. The key is the workspace's own credential and is sent only as
/// <c>x-goog-api-key</c>; no environment key or Google login is ever used, so a missing credential fails closed.
/// Function calling, reasoning summaries, usage and image, audio, PDF and text attachments are supported.
/// </summary>
public sealed class GeminiModelClient : INoeModelClient, IDisposable
{
    internal const string DefaultBase = "https://generativelanguage.googleapis.com/v1beta/";

    // Gemini 3 requires a thought signature on replayed function calls; the contract does not carry one, and this
    // documented placeholder tells the API to skip the check for history it did not sign.
    public const string SkipThoughtSignature = "skip_thought_signature_validator";

    private static readonly Lazy<SocketsHttpHandler> s_sharedHandler = new(() => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        EnableMultipleHttp2Connections = true,
        PooledConnectionLifetime = TimeSpan.FromMinutes(10),
        PooledConnectionIdleTimeout = TimeSpan.FromMinutes(2),
        ConnectTimeout = TimeSpan.FromSeconds(15),
        AutomaticDecompression = DecompressionMethods.All,
    });

    private readonly HttpMessageInvoker _invoker;
    private readonly NativeProviderOptions _options;
    private readonly TimeProvider _time;

    public GeminiModelClient()
        : this(null)
    {
    }

    public GeminiModelClient(NativeProviderOptions? options, HttpMessageHandler? handler = null, TimeProvider? timeProvider = null)
    {
        _options = options ?? new NativeProviderOptions();
        _invoker = new HttpMessageInvoker(handler ?? s_sharedHandler.Value, disposeHandler: false);
        _time = timeProvider ?? TimeProvider.System;
    }

    public void Dispose() => _invoker.Dispose();

    public bool Supports(NoeModelEndpoint endpoint) => endpoint is not null && Resolve(endpoint) is not null;

    /// <summary>The streaming URL for this endpoint, or <see langword="null"/> when it is not a Gemini API-key endpoint.</summary>
    internal static Uri? Resolve(NoeModelEndpoint endpoint)
    {
        if (endpoint.Kind != TeamSubscriptionKind.ApiKey || endpoint.ProviderType is not ("google-genai" or "gemini") ||
            !NativeCliModelClient.IsModelId(endpoint.ModelId))
        {
            return null;
        }

        var baseText = string.IsNullOrWhiteSpace(endpoint.ApiBaseUrl) ? DefaultBase : endpoint.ApiBaseUrl.Trim();
        if (!Uri.TryCreate(baseText, UriKind.Absolute, out var baseUri) || baseUri.Scheme is not ("https" or "http") ||
            baseUri.UserInfo.Length > 0 || baseUri.Query.Length > 0)
        {
            return null;
        }

        var path = baseUri.AbsolutePath.TrimEnd('/');
        if (!path.EndsWith("/v1beta", StringComparison.OrdinalIgnoreCase) && !path.EndsWith("/v1", StringComparison.OrdinalIgnoreCase))
        {
            path += "/v1beta";
        }

        var model = endpoint.ModelId.StartsWith("models/", StringComparison.Ordinal) ? endpoint.ModelId : "models/" + endpoint.ModelId;
        return new UriBuilder(baseUri)
        {
            Path = $"{path}/{model}:streamGenerateContent",
            Query = "alt=sse",
        }.Uri;
    }

    public async IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var uri = Resolve(request.Endpoint) ?? throw new NoeModelException(NoeModelErrorKind.ModelUnavailable,
            $"Provider type '{request.Endpoint.ProviderType}' is not supported by the Gemini client.");
        var key = request.Credential?.Value;
        if (string.IsNullOrWhiteSpace(key))
        {
            throw new NoeModelException(NoeModelErrorKind.Auth, "No Gemini API key is configured for this workspace.");
        }

        var body = await GeminiWire.WriteAsync(request, ct).ConfigureAwait(false);
        var (response, timeout) = await SendWithRetryAsync(uri, key.Trim(), body, request.FailFastOnRateLimit, ct).ConfigureAwait(false);
        using var responseScope = response;
        using var timeoutScope = timeout;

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

        var decoder = new GeminiDecoder();
        await using var stream = raw;
        await using var items = SseParser.Create(stream, Parse).EnumerateAsync(timeout.Token).GetAsyncEnumerator(timeout.Token);
        var pending = new List<NoeModelEvent>(4);
        long bytes = 0;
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
            using (var data = items.Current.Data)
            {
                if (data is null)
                {
                    continue;
                }

                bytes += data.RootElement.GetRawText().Length;
                if (bytes > _options.MaxResponseBytes)
                {
                    throw new NoeModelException(NoeModelErrorKind.Other,
                        $"The model stream exceeded {_options.MaxResponseBytes / (1024 * 1024)} MB.");
                }

                decoder.Decode(data.RootElement, pending);
            }

            foreach (var evt in pending)
            {
                yield return evt;
            }

            pending.Clear();
        }

        decoder.Finish(pending);
        foreach (var evt in pending)
        {
            yield return evt;
        }
    }

    private static JsonDocument? Parse(string eventType, ReadOnlySpan<byte> data)
    {
        if (data.IsEmpty)
        {
            return null;
        }

        var reader = new Utf8JsonReader(data);
        return JsonDocument.ParseValue(ref reader);
    }

    private async Task<(HttpResponseMessage, CancellationTokenSource)> SendWithRetryAsync(Uri uri, string key,
        ReadOnlyMemory<byte> body, bool failFastOnRateLimit, CancellationToken ct)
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
                using var message = new HttpRequestMessage(HttpMethod.Post, uri)
                {
                    Version = HttpVersion.Version20,
                    VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
                    Content = new ReadOnlyMemoryContent(body),
                };
                message.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
                message.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
                message.Headers.TryAddWithoutValidation("x-goog-api-key", key);
                var response = await _invoker.SendAsync(message, timeout.Token).ConfigureAwait(false);
                if (response.IsSuccessStatusCode)
                {
                    keep = true;
                    return (response, timeout);
                }

                using (response)
                {
                    failure = await ReadFailureAsync(response, key, timeout.Token).ConfigureAwait(false);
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

            if ((failFastOnRateLimit && failure.Kind == NoeModelErrorKind.RateLimited) ||
                failure.Kind is not (NoeModelErrorKind.Transient or NoeModelErrorKind.RateLimited) || attempt >= attempts)
            {
                throw failure;
            }

            var backoff = failure.RetryAfter is { } wait && wait > TimeSpan.Zero
                ? wait
                : _options.BaseRetryDelay * Math.Pow(2, attempt - 1);
            if (backoff > _options.MaxRetryDelay)
            {
                if (failure.RetryAfter is not null)
                {
                    throw failure;
                }

                backoff = _options.MaxRetryDelay;
            }

            await Task.Delay(backoff, _time, ct).ConfigureAwait(false);
        }
    }

    private async Task<NoeModelException> ReadFailureAsync(HttpResponseMessage response, string key, CancellationToken ct)
    {
        var retryAfter = response.Headers.RetryAfter is { } ra
            ? ra.Delta ?? (ra.Date is { } d ? d - _time.GetUtcNow() : null)
            : null;
        string status = "", message = response.ReasonPhrase ?? "";
        try
        {
            await using var stream = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
            var buffer = new byte[_options.MaxErrorBodyBytes];
            int read = 0, n;
            while (read < buffer.Length && (n = await stream.ReadAsync(buffer.AsMemory(read), ct).ConfigureAwait(false)) > 0)
            {
                read += n;
            }

            using var doc = JsonDocument.Parse(buffer.AsMemory(0, read));
            var root = doc.RootElement.ValueKind == JsonValueKind.Array && doc.RootElement.GetArrayLength() > 0
                ? doc.RootElement[0] : doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("error", out var error) &&
                error.ValueKind == JsonValueKind.Object)
            {
                status = error.TryGetProperty("status", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString() ?? "" : "";
                message = error.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String
                    ? m.GetString() ?? message : message;
            }
        }
        catch (Exception ex) when (ex is IOException or HttpRequestException or JsonException)
        {
            // The status alone classifies the failure.
        }

        var type = status switch
        {
            "RESOURCE_EXHAUSTED" when message.Contains("quota", StringComparison.OrdinalIgnoreCase) => "insufficient_quota",
            "RESOURCE_EXHAUSTED" => "rate_limit",
            "UNAUTHENTICATED" or "PERMISSION_DENIED" => "authentication_error",
            "UNAVAILABLE" or "INTERNAL" or "DEADLINE_EXCEEDED" => "server_error",
            _ => status,
        };
        return NativeProviderErrors.Create((int)response.StatusCode, type, NativeCliErrors.Redact(message, key), retryAfter);
    }

    private NoeModelException MapStreamFailure(Exception ex, CancellationToken ct) => ex switch
    {
        OperationCanceledException when ct.IsCancellationRequested => throw new OperationCanceledException(ct),
        OperationCanceledException => new NoeModelException(NoeModelErrorKind.Transient,
            $"The model stream was idle for more than {_options.IdleTimeout.TotalSeconds:0.#}s.", inner: ex),
        JsonException => new NoeModelException(NoeModelErrorKind.Other, "The model stream sent a malformed event.", inner: ex),
        _ => new NoeModelException(NoeModelErrorKind.Transient, "The model stream was interrupted.", inner: ex),
    };
}

/// <summary>Serializes a <see cref="NoeModelRequest"/> as a Gemini <c>GenerateContentRequest</c>.</summary>
internal static class GeminiWire
{
    public static async Task<ReadOnlyMemory<byte>> WriteAsync(NoeModelRequest request, CancellationToken ct)
    {
        var names = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var message in request.Messages)
        {
            foreach (var part in message.Parts)
            {
                if (part is NoeContentPart.ToolCall call)
                {
                    names[call.Id] = call.Name;
                }
            }
        }

        var buffer = new ArrayBufferWriter<byte>(4096);
        await using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            if (!string.IsNullOrWhiteSpace(request.SystemPrompt))
            {
                w.WriteStartObject("systemInstruction");
                w.WriteStartArray("parts");
                w.WriteStartObject();
                w.WriteString("text", request.SystemPrompt);
                w.WriteEndObject();
                w.WriteEndArray();
                w.WriteEndObject();
            }

            w.WriteStartArray("contents");
            foreach (var message in request.Messages)
            {
                if (message.Parts.Count == 0)
                {
                    continue;
                }

                w.WriteStartObject();
                w.WriteString("role", message.Role == NoeChatRole.Assistant ? "model" : "user");
                w.WriteStartArray("parts");
                foreach (var part in message.Parts)
                {
                    await WritePartAsync(w, part, names, ct).ConfigureAwait(false);
                }

                w.WriteEndArray();
                w.WriteEndObject();
            }

            w.WriteEndArray();

            if (request.Tools.Count > 0)
            {
                w.WriteStartArray("tools");
                w.WriteStartObject();
                w.WriteStartArray("functionDeclarations");
                foreach (var tool in request.Tools)
                {
                    w.WriteStartObject();
                    w.WriteString("name", tool.Name);
                    w.WriteString("description", tool.Description);
                    w.WritePropertyName("parametersJsonSchema");
                    tool.ParametersSchema.WriteTo(w);
                    w.WriteEndObject();
                }

                w.WriteEndArray();
                w.WriteEndObject();
                w.WriteEndArray();
            }

            w.WriteStartObject("generationConfig");
            if (request.MaxOutputTokens is { } max and > 0)
            {
                w.WriteNumber("maxOutputTokens", max);
            }

            w.WriteStartObject("thinkingConfig");
            w.WriteBoolean("includeThoughts", true);
            var model = request.Endpoint.ModelId[(request.Endpoint.ModelId.LastIndexOf('/') + 1)..];
            if (request.ReasoningEffort is { } effort && model.StartsWith("gemini-3", StringComparison.OrdinalIgnoreCase))
            {
                w.WriteString("thinkingLevel", effort == "low" ? "low" : "high");
            }

            w.WriteEndObject();
            w.WriteEndObject();
            w.WriteEndObject();
        }

        return buffer.WrittenMemory;
    }

    private static async Task WritePartAsync(Utf8JsonWriter w, NoeContentPart part, Dictionary<string, string> names, CancellationToken ct)
    {
        switch (part)
        {
            case NoeContentPart.Text text:
                w.WriteStartObject();
                w.WriteString("text", text.Value);
                w.WriteEndObject();
                break;
            case NoeContentPart.ToolCall call:
                w.WriteStartObject();
                w.WriteStartObject("functionCall");
                w.WriteString("id", call.Id);
                w.WriteString("name", call.Name);
                w.WritePropertyName("args");
                w.WriteRawValue(NativeWireWriter.NormalizeArguments(call.ArgumentsJson));
                w.WriteEndObject();
                w.WriteString("thoughtSignature", GeminiModelClient.SkipThoughtSignature);
                w.WriteEndObject();
                break;
            case NoeContentPart.ToolResult result:
                w.WriteStartObject();
                w.WriteStartObject("functionResponse");
                w.WriteString("id", result.CallId);
                w.WriteString("name", names.GetValueOrDefault(result.CallId, "tool"));
                w.WriteStartObject("response");
                w.WriteString(result.IsError ? "error" : "output", result.Content);
                w.WriteEndObject();
                w.WriteEndObject();
                w.WriteEndObject();
                break;
            case NoeContentPart.File file:
                var bytes = await ReadAsync(file, ct).ConfigureAwait(false);
                w.WriteStartObject();
                if (NativeMedia.IsText(file))
                {
                    w.WriteString("text", $"<file name=\"{file.Name}\">\n{Encoding.UTF8.GetString(bytes)}\n</file>");
                }
                else if (NativeMedia.IsImage(file) || NativeMedia.IsPdf(file) ||
                         file.MediaType.StartsWith("audio/", StringComparison.Ordinal) ||
                         file.MediaType.StartsWith("video/", StringComparison.Ordinal))
                {
                    w.WriteStartObject("inlineData");
                    w.WriteString("mimeType", file.MediaType);
                    w.WriteBase64String("data", bytes);
                    w.WriteEndObject();
                }
                else
                {
                    throw NativeMedia.Unsupported(file);
                }

                w.WriteEndObject();
                break;
        }
    }

    private static async Task<byte[]> ReadAsync(NoeContentPart.File file, CancellationToken ct)
    {
        try
        {
            if (new FileInfo(file.Path).Length > NativeMedia.MaxFileBytes)
            {
                throw new NoeModelException(NoeModelErrorKind.InvalidRequest,
                    $"'{file.Name}' is larger than {NativeMedia.MaxFileBytes / (1024 * 1024)} MB.");
            }

            return await File.ReadAllBytesAsync(file.Path, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new NoeModelException(NoeModelErrorKind.InvalidRequest, $"'{file.Name}' could not be read.", inner: ex);
        }
    }
}

/// <summary>Decodes <c>GenerateContentResponse</c> chunks.</summary>
internal sealed class GeminiDecoder
{
    private NoeModelEvent.Usage? _usage;
    private string? _finish;
    private bool _toolCalls;
    private bool _any;
    private int _nextCall;

    public void Decode(JsonElement root, List<NoeModelEvent> output)
    {
        if (root.ValueKind != JsonValueKind.Object)
        {
            return;
        }

        if (root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.Object)
        {
            var message = error.TryGetProperty("message", out var m) && m.ValueKind == JsonValueKind.String ? m.GetString() ?? "" : "";
            var code = error.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.Number ? c.GetInt32() : (int?)null;
            throw NativeProviderErrors.Create(code, "", message, null);
        }

        _any = true;
        if (root.TryGetProperty("promptFeedback", out var feedback) && feedback.ValueKind == JsonValueKind.Object &&
            feedback.TryGetProperty("blockReason", out var block) && block.ValueKind == JsonValueKind.String)
        {
            _finish = "SAFETY";
        }

        if (root.TryGetProperty("usageMetadata", out var usage) && usage.ValueKind == JsonValueKind.Object)
        {
            var cached = Num(usage, "cachedContentTokenCount");
            _usage = new NoeModelEvent.Usage(Num(usage, "promptTokenCount") + Num(usage, "toolUsePromptTokenCount"),
                Num(usage, "candidatesTokenCount") + Num(usage, "thoughtsTokenCount"), cached, 0);
        }

        if (!root.TryGetProperty("candidates", out var candidates) || candidates.ValueKind != JsonValueKind.Array ||
            candidates.GetArrayLength() == 0)
        {
            return;
        }

        var candidate = candidates[0];
        if (candidate.TryGetProperty("finishReason", out var finish) && finish.ValueKind == JsonValueKind.String)
        {
            _finish = finish.GetString();
        }

        if (!candidate.TryGetProperty("content", out var content) || !content.TryGetProperty("parts", out var parts) ||
            parts.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        foreach (var part in parts.EnumerateArray())
        {
            if (part.TryGetProperty("functionCall", out var call) && call.ValueKind == JsonValueKind.Object)
            {
                var name = call.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String ? n.GetString() ?? "" : "";
                var id = call.TryGetProperty("id", out var i) && i.ValueKind == JsonValueKind.String && i.GetString() is { Length: > 0 } given
                    ? given : $"call_{_nextCall++}_{Guid.NewGuid():N}";
                var args = call.TryGetProperty("args", out var a) && a.ValueKind == JsonValueKind.Object ? a.GetRawText() : "{}";
                _toolCalls = true;
                output.Add(new NoeModelEvent.ToolCall(id, name, args));
            }
            else if (part.TryGetProperty("text", out var text) && text.ValueKind == JsonValueKind.String &&
                     text.GetString() is { Length: > 0 } value)
            {
                var thought = part.TryGetProperty("thought", out var t) && t.ValueKind == JsonValueKind.True;
                output.Add(thought ? new NoeModelEvent.ReasoningDelta(value) : new NoeModelEvent.TextDelta(value));
            }
        }
    }

    public void Finish(List<NoeModelEvent> output)
    {
        if (!_any || _finish is null)
        {
            throw new NoeModelException(NoeModelErrorKind.Transient, "The model stream ended before the response completed.");
        }

        if (_usage is { } usage)
        {
            output.Add(usage);
        }

        output.Add(new NoeModelEvent.Completed(_finish switch
        {
            _ when _toolCalls => NoeStopReason.ToolUse,
            "STOP" => NoeStopReason.EndTurn,
            "MAX_TOKENS" => NoeStopReason.MaxTokens,
            "SAFETY" or "RECITATION" or "BLOCKLIST" or "PROHIBITED_CONTENT" or "SPII" or "IMAGE_SAFETY" => NoeStopReason.ContentFilter,
            _ => NoeStopReason.Other,
        }));
    }

    private static long Num(JsonElement e, string name) =>
        e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetInt64(out var v) ? v : 0;
}
