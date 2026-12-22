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
        _invoker = new HttpMessageInvoker(handler ?? NativeProviderHttpPool.Shared, disposeHandler: false);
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

        var trimmedKey = key.Trim();
        var files = await NativeProviderHttp.ReadAttachmentFilesAsync(request, ct).ConfigureAwait(false);
        var body = GeminiWire.Write(request, files);
        var (response, timeout) = await NativeProviderHttp.SendWithRetryAsync(
            _invoker,
            _options,
            _time,
            () => CreateRequest(uri, trimmedKey, body),
            (resp, token) => ReadFailureAsync(resp, trimmedKey, token),
            ct,
            request.FailFastOnRateLimit).ConfigureAwait(false);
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
            throw NativeProviderHttp.MapStreamFailure(ex, _options.IdleTimeout, ct);
        }

        var decoder = new GeminiDecoder();
        await using var bounded = new BoundedReadStream(raw, _options.MaxResponseBytes);
        await using var items = SseParser.Create(bounded, Parse).EnumerateAsync(timeout.Token).GetAsyncEnumerator(timeout.Token);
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
            using (var data = items.Current.Data)
            {
                if (data is null)
                {
                    continue;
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

    private static HttpRequestMessage CreateRequest(Uri uri, string key, ReadOnlyMemory<byte> body)
    {
        var message = new HttpRequestMessage(HttpMethod.Post, uri)
        {
            Version = HttpVersion.Version20,
            VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
            Content = new ReadOnlyMemoryContent(body),
        };
        message.Content.Headers.ContentType = new MediaTypeHeaderValue("application/json") { CharSet = "utf-8" };
        message.Headers.Accept.Add(NativeProviderHttp.EventStreamMediaType);
        message.Headers.TryAddWithoutValidation("x-goog-api-key", key);
        return message;
    }

    private async Task<NoeModelException> ReadFailureAsync(HttpResponseMessage response, string key, CancellationToken ct)
    {
        var retryAfter = NativeProviderHttp.GetRetryAfter(response, _time);
        var fallback = response.ReasonPhrase ?? "";
        var (status, message) = await NativeProviderHttp.ReadFailureAsync(
            response,
            _options.MaxErrorBodyBytes,
            body => ParseGeminiError(body, fallback),
            ("", fallback),
            ct).ConfigureAwait(false);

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

    private static (string Status, string Message) ParseGeminiError(ReadOnlyMemory<byte> body, string fallback)
    {
        using var doc = JsonDocument.Parse(body);
        var root = doc.RootElement.ValueKind == JsonValueKind.Array && doc.RootElement.GetArrayLength() > 0
            ? doc.RootElement[0] : doc.RootElement;
        var error = ProviderJson.Obj(root, "error");
        if (error.ValueKind != JsonValueKind.Object)
        {
            return ("", fallback);
        }

        return (ProviderJson.Str(error, "status") ?? "", ProviderJson.Str(error, "message") ?? fallback);
    }
}

/// <summary>Serializes a <see cref="NoeModelRequest"/> as a Gemini <c>GenerateContentRequest</c>.</summary>
internal static class GeminiWire
{
    public static ReadOnlyMemory<byte> Write(NoeModelRequest request, IReadOnlyDictionary<NoeContentPart.File, byte[]> files)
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
        using (var w = new Utf8JsonWriter(buffer))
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
                    WritePart(w, part, names, files);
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

    private static void WritePart(Utf8JsonWriter w, NoeContentPart part, Dictionary<string, string> names,
        IReadOnlyDictionary<NoeContentPart.File, byte[]> files)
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
                var bytes = files[file];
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

        if (ProviderJson.Obj(root, "error") is { ValueKind: JsonValueKind.Object } error)
        {
            var message = ProviderJson.Str(error, "message") ?? "";
            var code = error.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.Number ? c.GetInt32() : (int?)null;
            throw NativeProviderErrors.Create(code, "", message, null);
        }

        _any = true;
        if (ProviderJson.Str(ProviderJson.Obj(root, "promptFeedback"), "blockReason") is not null)
        {
            _finish = "SAFETY";
        }

        if (ProviderJson.Obj(root, "usageMetadata") is { ValueKind: JsonValueKind.Object } usage)
        {
            var cached = ProviderJson.Num(usage, "cachedContentTokenCount");
            _usage = new NoeModelEvent.Usage(
                ProviderJson.Num(usage, "promptTokenCount") + ProviderJson.Num(usage, "toolUsePromptTokenCount"),
                ProviderJson.Num(usage, "candidatesTokenCount") + ProviderJson.Num(usage, "thoughtsTokenCount"),
                cached,
                0);
        }

        if (!root.TryGetProperty("candidates", out var candidates) || candidates.ValueKind != JsonValueKind.Array ||
            candidates.GetArrayLength() == 0)
        {
            return;
        }

        var candidate = candidates[0];
        if (ProviderJson.Str(candidate, "finishReason") is { } finish)
        {
            _finish = finish;
        }

        if (!candidate.TryGetProperty("content", out var content) || !content.TryGetProperty("parts", out var parts) ||
            parts.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        foreach (var part in parts.EnumerateArray())
        {
            if (ProviderJson.Obj(part, "functionCall") is { ValueKind: JsonValueKind.Object } call)
            {
                var name = ProviderJson.Str(call, "name") ?? "";
                var id = ProviderJson.Str(call, "id") is { Length: > 0 } given
                    ? given : $"call_{_nextCall++}_{Guid.NewGuid():N}";
                var args = call.TryGetProperty("args", out var a) && a.ValueKind == JsonValueKind.Object ? a.GetRawText() : "{}";
                _toolCalls = true;
                output.Add(new NoeModelEvent.ToolCall(id, name, args));
            }
            else if (ProviderJson.Str(part, "text") is { Length: > 0 } value)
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
}
