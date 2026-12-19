using System.Buffers;
using System.Text;
using System.Text.Json;
using Noe.Providers.Profiles;

namespace Noe.Host.Agents.Providers;

/// <summary>Where and how one <see cref="NoeModelEndpoint"/> is spoken to.</summary>
internal sealed record NativeWireTarget(WireApi Api, Uri Uri, bool SendStreamOptions, bool SendPromptCacheKey, bool SendReasoningEffort);

/// <summary>Serializes a <see cref="NoeModelRequest"/> into the body of its wire API. Files are passed in pre-read.</summary>
internal static class NativeWireWriter
{
    public static ReadOnlyMemory<byte> Write(
        NoeModelRequest request, NativeWireTarget target, IReadOnlyDictionary<NoeContentPart.File, byte[]> files, int defaultMaxTokens)
    {
        var buffer = new ArrayBufferWriter<byte>(4096);
        using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            w.WriteString("model", request.Endpoint.ModelId);
            w.WriteBoolean("stream", true);
            if (target.SendPromptCacheKey && request.CacheKey is { Length: > 0 } cacheKey)
            {
                w.WriteString("prompt_cache_key", cacheKey);
            }

            if (target.SendReasoningEffort && request.ReasoningEffort is { Length: > 0 } effort)
            {
                if (target.Api == WireApi.Responses)
                {
                    w.WriteStartObject("reasoning");
                    w.WriteString("effort", effort);
                    w.WriteString("summary", "auto");
                    w.WriteEndObject();
                }
                else
                {
                    w.WriteString("reasoning_effort", effort);
                }
            }

            switch (target.Api)
            {
                case WireApi.ChatCompletions: WriteChat(w, request, target, files); break;
                case WireApi.Responses: WriteResponses(w, request, files); break;
                default: WriteAnthropic(w, request, files, defaultMaxTokens); break;
            }

            w.WriteEndObject();
        }

        return buffer.WrittenMemory;
    }

    private static void WriteChat(Utf8JsonWriter w, NoeModelRequest request, NativeWireTarget target, IReadOnlyDictionary<NoeContentPart.File, byte[]> files)
    {
        if (target.SendStreamOptions)
        {
            w.WriteStartObject("stream_options");
            w.WriteBoolean("include_usage", true);
            w.WriteEndObject();
        }

        if (request.MaxOutputTokens is { } max)
        {
            w.WriteNumber("max_tokens", max);
        }

        w.WriteStartArray("messages");
        if (request.SystemPrompt.Length > 0)
        {
            w.WriteStartObject();
            w.WriteString("role", "system");
            w.WriteString("content", request.SystemPrompt);
            w.WriteEndObject();
        }

        foreach (var m in request.Messages)
        {
            switch (m.Role)
            {
                case NoeChatRole.User:
                    w.WriteStartObject();
                    w.WriteString("role", "user");
                    if (m.Parts.All(p => p is NoeContentPart.Text))
                    {
                        w.WriteString("content", JoinText(m));
                    }
                    else
                    {
                        w.WriteStartArray("content");
                        foreach (var part in m.Parts)
                        {
                            WriteChatUserPart(w, part, files);
                        }

                        w.WriteEndArray();
                    }

                    w.WriteEndObject();
                    break;
                case NoeChatRole.Assistant:
                    var text = JoinText(m);
                    var hasCalls = m.Parts.Any(p => p is NoeContentPart.ToolCall);
                    w.WriteStartObject();
                    w.WriteString("role", "assistant");
                    if (text.Length > 0 || !hasCalls)
                    {
                        w.WriteString("content", text);
                    }
                    else
                    {
                        w.WriteNull("content");
                    }

                    if (hasCalls)
                    {
                        w.WriteStartArray("tool_calls");
                        foreach (var call in m.Parts.OfType<NoeContentPart.ToolCall>())
                        {
                            w.WriteStartObject();
                            w.WriteString("id", call.Id);
                            w.WriteString("type", "function");
                            w.WriteStartObject("function");
                            w.WriteString("name", call.Name);
                            w.WriteString("arguments", NormalizeArguments(call.ArgumentsJson));
                            w.WriteEndObject();
                            w.WriteEndObject();
                        }

                        w.WriteEndArray();
                    }

                    w.WriteEndObject();
                    break;
                case NoeChatRole.Tool:
                    foreach (var result in m.Parts.OfType<NoeContentPart.ToolResult>())
                    {
                        w.WriteStartObject();
                        w.WriteString("role", "tool");
                        w.WriteString("tool_call_id", result.CallId);
                        w.WriteString("content", result.Content);
                        w.WriteEndObject();
                    }

                    break;
            }
        }

        w.WriteEndArray();
        if (request.Tools.Count > 0)
        {
            w.WriteStartArray("tools");
            foreach (var tool in request.Tools)
            {
                w.WriteStartObject();
                w.WriteString("type", "function");
                w.WriteStartObject("function");
                w.WriteString("name", tool.Name);
                w.WriteString("description", tool.Description);
                w.WritePropertyName("parameters");
                WriteSchema(w, tool.ParametersSchema);
                w.WriteEndObject();
                w.WriteEndObject();
            }

            w.WriteEndArray();
        }
    }

    private static void WriteChatUserPart(Utf8JsonWriter w, NoeContentPart part, IReadOnlyDictionary<NoeContentPart.File, byte[]> files)
    {
        w.WriteStartObject();
        switch (part)
        {
            case NoeContentPart.Text t:
                w.WriteString("type", "text");
                w.WriteString("text", t.Value);
                break;
            case NoeContentPart.File f when NativeMedia.TextOf(f, files) is { } inline:
                w.WriteString("type", "text");
                w.WriteString("text", inline);
                break;
            case NoeContentPart.File f when NativeMedia.IsImage(f):
                w.WriteString("type", "image_url");
                w.WriteStartObject("image_url");
                w.WriteString("url", NativeMedia.DataUrl(f, files));
                w.WriteEndObject();
                break;
            case NoeContentPart.File f when NativeMedia.AudioFormat(f) is { } format:
                w.WriteString("type", "input_audio");
                w.WriteStartObject("input_audio");
                w.WriteBase64String("data", files[f]);
                w.WriteString("format", format);
                w.WriteEndObject();
                break;
            case NoeContentPart.File f when NativeMedia.IsPdf(f):
                w.WriteString("type", "file");
                w.WriteStartObject("file");
                w.WriteString("filename", f.Name);
                w.WriteString("file_data", NativeMedia.DataUrl(f, files));
                w.WriteEndObject();
                break;
            case NoeContentPart.File f:
                throw NativeMedia.Unsupported(f);
        }

        w.WriteEndObject();
    }

    private static void WriteResponses(Utf8JsonWriter w, NoeModelRequest request, IReadOnlyDictionary<NoeContentPart.File, byte[]> files)
    {
        w.WriteBoolean("store", false);
        if (request.SystemPrompt.Length > 0)
        {
            w.WriteString("instructions", request.SystemPrompt);
        }

        if (request.MaxOutputTokens is { } max)
        {
            w.WriteNumber("max_output_tokens", max);
        }

        w.WriteStartArray("input");
        foreach (var m in request.Messages)
        {
            switch (m.Role)
            {
                case NoeChatRole.User:
                    w.WriteStartObject();
                    w.WriteString("type", "message");
                    w.WriteString("role", "user");
                    w.WriteStartArray("content");
                    foreach (var part in m.Parts)
                    {
                        WriteResponsesUserPart(w, part, files);
                    }

                    w.WriteEndArray();
                    w.WriteEndObject();
                    break;
                case NoeChatRole.Assistant:
                    // Text and calls keep their original order.
                    foreach (var part in m.Parts)
                    {
                        if (part is NoeContentPart.Text { Value.Length: > 0 } t)
                        {
                            w.WriteStartObject();
                            w.WriteString("type", "message");
                            w.WriteString("role", "assistant");
                            w.WriteStartArray("content");
                            w.WriteStartObject();
                            w.WriteString("type", "output_text");
                            w.WriteString("text", t.Value);
                            w.WriteEndObject();
                            w.WriteEndArray();
                            w.WriteEndObject();
                        }
                        else if (part is NoeContentPart.ToolCall call)
                        {
                            w.WriteStartObject();
                            w.WriteString("type", "function_call");
                            w.WriteString("call_id", call.Id);
                            w.WriteString("name", call.Name);
                            w.WriteString("arguments", NormalizeArguments(call.ArgumentsJson));
                            w.WriteEndObject();
                        }
                    }

                    break;
                case NoeChatRole.Tool:
                    foreach (var result in m.Parts.OfType<NoeContentPart.ToolResult>())
                    {
                        w.WriteStartObject();
                        w.WriteString("type", "function_call_output");
                        w.WriteString("call_id", result.CallId);
                        w.WriteString("output", result.Content);
                        w.WriteEndObject();
                    }

                    break;
            }
        }

        w.WriteEndArray();
        if (request.Tools.Count > 0)
        {
            w.WriteStartArray("tools");
            foreach (var tool in request.Tools)
            {
                w.WriteStartObject();
                w.WriteString("type", "function");
                w.WriteString("name", tool.Name);
                w.WriteString("description", tool.Description);
                w.WriteBoolean("strict", false);
                w.WritePropertyName("parameters");
                WriteSchema(w, tool.ParametersSchema);
                w.WriteEndObject();
            }

            w.WriteEndArray();
        }
    }

    private static void WriteResponsesUserPart(Utf8JsonWriter w, NoeContentPart part, IReadOnlyDictionary<NoeContentPart.File, byte[]> files)
    {
        w.WriteStartObject();
        switch (part)
        {
            case NoeContentPart.Text t:
                w.WriteString("type", "input_text");
                w.WriteString("text", t.Value);
                break;
            case NoeContentPart.File f when NativeMedia.TextOf(f, files) is { } inline:
                w.WriteString("type", "input_text");
                w.WriteString("text", inline);
                break;
            case NoeContentPart.File f when NativeMedia.IsImage(f):
                w.WriteString("type", "input_image");
                w.WriteString("image_url", NativeMedia.DataUrl(f, files));
                break;
            case NoeContentPart.File f when NativeMedia.IsPdf(f):
                w.WriteString("type", "input_file");
                w.WriteString("filename", f.Name);
                w.WriteString("file_data", NativeMedia.DataUrl(f, files));
                break;
            case NoeContentPart.File f:
                throw NativeMedia.Unsupported(f);
        }

        w.WriteEndObject();
    }

    private static void WriteAnthropic(Utf8JsonWriter w, NoeModelRequest request, IReadOnlyDictionary<NoeContentPart.File, byte[]> files, int defaultMaxTokens)
    {
        w.WriteNumber("max_tokens", request.MaxOutputTokens ?? defaultMaxTokens);

        // Prompt-cache breakpoints: system prompt, last tool, last block of the history (the stable prefix grows by appending).
        if (request.SystemPrompt.Length > 0)
        {
            w.WriteStartArray("system");
            w.WriteStartObject();
            w.WriteString("type", "text");
            w.WriteString("text", request.SystemPrompt);
            WriteCacheControl(w);
            w.WriteEndObject();
            w.WriteEndArray();
        }

        // Anthropic needs alternating roles; tool results travel in user turns, so adjacent same-role entries merge.
        var groups = new List<(string Role, List<NoeContentPart> Blocks)>();
        foreach (var m in request.Messages)
        {
            var role = m.Role == NoeChatRole.Assistant ? "assistant" : "user";
            var blocks = m.Parts.Where(p => p is not NoeContentPart.Text { Value.Length: 0 }).ToList();
            if (blocks.Count == 0)
            {
                continue;
            }

            if (groups.Count > 0 && groups[^1].Role == role)
            {
                groups[^1].Blocks.AddRange(blocks);
            }
            else
            {
                groups.Add((role, blocks));
            }
        }

        w.WriteStartArray("messages");
        for (var g = 0; g < groups.Count; g++)
        {
            var (role, blocks) = groups[g];
            w.WriteStartObject();
            w.WriteString("role", role);
            w.WriteStartArray("content");
            for (var b = 0; b < blocks.Count; b++)
            {
                WriteAnthropicBlock(w, blocks[b], files, cache: g == groups.Count - 1 && b == blocks.Count - 1);
            }

            w.WriteEndArray();
            w.WriteEndObject();
        }

        w.WriteEndArray();
        if (request.Tools.Count > 0)
        {
            w.WriteStartArray("tools");
            for (var i = 0; i < request.Tools.Count; i++)
            {
                var tool = request.Tools[i];
                w.WriteStartObject();
                w.WriteString("name", tool.Name);
                w.WriteString("description", tool.Description);
                w.WritePropertyName("input_schema");
                WriteSchema(w, tool.ParametersSchema);
                if (i == request.Tools.Count - 1)
                {
                    WriteCacheControl(w);
                }

                w.WriteEndObject();
            }

            w.WriteEndArray();
        }
    }

    private static void WriteAnthropicBlock(Utf8JsonWriter w, NoeContentPart part, IReadOnlyDictionary<NoeContentPart.File, byte[]> files, bool cache)
    {
        w.WriteStartObject();
        switch (part)
        {
            case NoeContentPart.Text t:
                w.WriteString("type", "text");
                w.WriteString("text", t.Value);
                break;
            case NoeContentPart.ToolCall call:
                w.WriteString("type", "tool_use");
                w.WriteString("id", call.Id);
                w.WriteString("name", call.Name);
                w.WritePropertyName("input");
                w.WriteRawValue(NormalizeArguments(call.ArgumentsJson), skipInputValidation: true);
                break;
            case NoeContentPart.ToolResult result:
                w.WriteString("type", "tool_result");
                w.WriteString("tool_use_id", result.CallId);
                w.WriteString("content", result.Content);
                if (result.IsError)
                {
                    w.WriteBoolean("is_error", true);
                }

                break;
            case NoeContentPart.File f when NativeMedia.TextOf(f, files) is { } inline:
                w.WriteString("type", "text");
                w.WriteString("text", inline);
                break;
            case NoeContentPart.File f when NativeMedia.IsImage(f) || NativeMedia.IsPdf(f):
                w.WriteString("type", NativeMedia.IsPdf(f) ? "document" : "image");
                w.WriteStartObject("source");
                w.WriteString("type", "base64");
                w.WriteString("media_type", f.MediaType);
                w.WriteBase64String("data", files[f]);
                w.WriteEndObject();
                break;
            case NoeContentPart.File f:
                throw NativeMedia.Unsupported(f);
        }

        if (cache)
        {
            WriteCacheControl(w);
        }

        w.WriteEndObject();
    }

    private static void WriteCacheControl(Utf8JsonWriter w)
    {
        w.WriteStartObject("cache_control");
        w.WriteString("type", "ephemeral");
        w.WriteEndObject();
    }

    private static string JoinText(NoeChatMessage m)
    {
        var texts = m.Parts.OfType<NoeContentPart.Text>().Select(t => t.Value).Where(v => v.Length > 0).ToList();
        return texts.Count == 1 ? texts[0] : string.Join("\n\n", texts);
    }

    private static void WriteSchema(Utf8JsonWriter w, JsonElement schema)
    {
        if (schema.ValueKind == JsonValueKind.Object)
        {
            schema.WriteTo(w);
            return;
        }

        w.WriteStartObject();
        w.WriteString("type", "object");
        w.WriteStartObject("properties");
        w.WriteEndObject();
        w.WriteEndObject();
    }

    /// <summary>Tool arguments as JSON object text; empty, partial or non-object input becomes <c>{}</c>.</summary>
    internal static string NormalizeArguments(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return "{}";
        }

        var reader = new Utf8JsonReader(Encoding.UTF8.GetBytes(json));
        try
        {
            return reader.Read() && reader.TokenType == JsonTokenType.StartObject && reader.TrySkip() && !reader.Read() ? json : "{}";
        }
        catch (JsonException)
        {
            return "{}";
        }
    }
}

/// <summary>Media-type rules for user file parts.</summary>
internal static class NativeMedia
{
    public const long MaxFileBytes = 20L * 1024 * 1024;

    public static bool IsImage(NoeContentPart.File f) =>
        f.MediaType is "image/png" or "image/jpeg" or "image/gif" or "image/webp";

    public static bool IsPdf(NoeContentPart.File f) => f.MediaType == "application/pdf";

    public static bool IsText(NoeContentPart.File f) =>
        f.MediaType.StartsWith("text/", StringComparison.Ordinal) || f.MediaType is "application/json" or "application/xml";

    /// <summary>The Chat Completions <c>input_audio</c> format, or <see langword="null"/> when not wav/mp3.</summary>
    public static string? AudioFormat(NoeContentPart.File f) => f.MediaType switch
    {
        "audio/wav" or "audio/x-wav" or "audio/wave" => "wav",
        "audio/mpeg" or "audio/mp3" => "mp3",
        _ => null,
    };

    public static string? TextOf(NoeContentPart.File f, IReadOnlyDictionary<NoeContentPart.File, byte[]> files) =>
        IsText(f) ? $"<file name=\"{f.Name}\">\n{Encoding.UTF8.GetString(files[f])}\n</file>" : null;

    public static string DataUrl(NoeContentPart.File f, IReadOnlyDictionary<NoeContentPart.File, byte[]> files) =>
        $"data:{f.MediaType};base64,{Convert.ToBase64String(files[f])}";

    public static NoeModelException Unsupported(NoeContentPart.File f) => new(NoeModelErrorKind.InvalidRequest,
        f.MediaType.StartsWith("audio/", StringComparison.Ordinal)
            ? "Audio input is not supported by this model."
            : $"'{f.MediaType}' input is not supported by this model.");
}

/// <summary>Turns one wire's parsed SSE data into contract events.</summary>
internal abstract class NativeStreamDecoder
{
    /// <summary>The wire signalled the end of the call; remaining bytes are not read.</summary>
    public bool IsComplete { get; protected set; }

    /// <param name="data">The event's JSON, or <see langword="null"/> for an empty frame or <c>[DONE]</c>.</param>
    public abstract void Decode(JsonElement? data, List<NoeModelEvent> output);

    /// <summary>Called once the stream ends; emits the pending calls, usage and completion, or fails when cut short.</summary>
    public abstract void Finish(List<NoeModelEvent> output);

    protected static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.String ? p.GetString() : null;

    protected static long Num(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetInt64(out var v) ? v : 0;

    protected static bool Has(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Number;

    protected static JsonElement Obj(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var p) && p.ValueKind == JsonValueKind.Object ? p : default;

    protected static NoeModelException StreamError(JsonElement error)
    {
        var type = Str(error, "type") ?? Str(error, "code") ?? "";
        var message = Str(error, "message") ?? "The provider reported an error.";
        return NativeProviderErrors.Create(null, type, message, null);
    }

    protected static NoeModelException Truncated() =>
        new(NoeModelErrorKind.Transient, "The model stream ended before the response completed.");
}

/// <summary>OpenAI-compatible <c>/chat/completions</c> chunks.</summary>
internal sealed class ChatCompletionsDecoder : NativeStreamDecoder
{
    private readonly List<(string? Id, StringBuilder Name, StringBuilder Args)> _calls = [];
    private string? _finish;
    private NoeModelEvent.Usage? _usage;

    public override void Decode(JsonElement? data, List<NoeModelEvent> output)
    {
        if (data is not { } root)
        {
            IsComplete = true; // [DONE]
            return;
        }

        if (root.ValueKind != JsonValueKind.Object)
        {
            return;
        }

        if (root.TryGetProperty("error", out var error))
        {
            throw StreamError(error);
        }

        if (Obj(root, "usage") is { ValueKind: JsonValueKind.Object } usage)
        {
            _usage = new NoeModelEvent.Usage(Num(usage, "prompt_tokens"), Num(usage, "completion_tokens"),
                Math.Max(Num(Obj(usage, "prompt_tokens_details"), "cached_tokens"), Num(usage, "prompt_cache_hit_tokens")), 0);
        }

        if (!root.TryGetProperty("choices", out var choices) || choices.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        foreach (var choice in choices.EnumerateArray())
        {
            var delta = Obj(choice, "delta");
            if ((Str(delta, "reasoning_content") ?? Str(delta, "reasoning")) is { Length: > 0 } thinking)
            {
                output.Add(new NoeModelEvent.ReasoningDelta(thinking));
            }

            if (Str(delta, "content") is { Length: > 0 } text)
            {
                output.Add(new NoeModelEvent.TextDelta(text));
            }

            if (delta.ValueKind == JsonValueKind.Object
                && delta.TryGetProperty("tool_calls", out var toolCalls) && toolCalls.ValueKind == JsonValueKind.Array)
            {
                foreach (var tc in toolCalls.EnumerateArray())
                {
                    AppendCall(tc);
                }
            }

            if (Str(choice, "finish_reason") is { Length: > 0 } finish)
            {
                _finish = finish;
            }
        }
    }

    private void AppendCall(JsonElement tc)
    {
        var id = Str(tc, "id");
        int slot;
        if (tc.TryGetProperty("index", out var idx) && idx.ValueKind == JsonValueKind.Number && idx.TryGetInt32(out var i) && i is >= 0 and < 128)
        {
            slot = i;
        }
        else
        {
            // No index (some compatible servers): a new id opens a new call, otherwise continue the last one.
            slot = id is not null && (_calls.Count == 0 || _calls[^1].Id != id) ? _calls.Count : Math.Max(0, _calls.Count - 1);
        }

        while (_calls.Count <= slot)
        {
            _calls.Add((null, new StringBuilder(), new StringBuilder()));
        }

        var call = _calls[slot];
        if (id is { Length: > 0 } && call.Id is null)
        {
            _calls[slot] = call = (id, call.Name, call.Args);
        }

        var fn = Obj(tc, "function");
        call.Name.Append(Str(fn, "name"));
        call.Args.Append(Str(fn, "arguments"));
    }

    public override void Finish(List<NoeModelEvent> output)
    {
        if (_finish is null && !IsComplete)
        {
            throw Truncated();
        }

        var emitted = 0;
        for (var i = 0; i < _calls.Count; i++)
        {
            var (id, name, args) = _calls[i];
            if (name.Length > 0)
            {
                output.Add(new NoeModelEvent.ToolCall(id ?? $"call_{i}", name.ToString(), NativeWireWriter.NormalizeArguments(args.ToString())));
                emitted++;
            }
        }

        if (_usage is not null)
        {
            output.Add(_usage);
        }

        output.Add(new NoeModelEvent.Completed(_finish switch
        {
            "length" or "max_tokens" => NoeStopReason.MaxTokens,
            "content_filter" => NoeStopReason.ContentFilter,
            _ when emitted > 0 => NoeStopReason.ToolUse,
            null or "stop" or "end_turn" or "tool_calls" or "function_call" => NoeStopReason.EndTurn,
            _ => NoeStopReason.Other,
        }));
    }
}

/// <summary>OpenAI <c>/responses</c> typed events.</summary>
internal sealed class ResponsesDecoder : NativeStreamDecoder
{
    private NoeStopReason? _stop;
    private bool _sawCall;
    private NoeModelEvent.Usage? _usage;

    public override void Decode(JsonElement? data, List<NoeModelEvent> output)
    {
        if (data is not { ValueKind: JsonValueKind.Object } root)
        {
            return;
        }

        switch (Str(root, "type"))
        {
            case "response.output_text.delta" when Str(root, "delta") is { Length: > 0 } text:
                output.Add(new NoeModelEvent.TextDelta(text));
                break;
            case "response.reasoning_summary_text.delta" or "response.reasoning_text.delta" when Str(root, "delta") is { Length: > 0 } thinking:
                output.Add(new NoeModelEvent.ReasoningDelta(thinking));
                break;
            case "response.output_item.done":
                var item = Obj(root, "item");
                if (Str(item, "type") == "function_call")
                {
                    _sawCall = true;
                    output.Add(new NoeModelEvent.ToolCall(
                        Str(item, "call_id") ?? Str(item, "id") ?? "call_0",
                        Str(item, "name") ?? "",
                        NativeWireWriter.NormalizeArguments(Str(item, "arguments"))));
                }

                break;
            case "response.completed" or "response.incomplete":
                var response = Obj(root, "response");
                var usage = Obj(response, "usage");
                if (usage.ValueKind == JsonValueKind.Object)
                {
                    _usage = new NoeModelEvent.Usage(Num(usage, "input_tokens"), Num(usage, "output_tokens"),
                        Num(Obj(usage, "input_tokens_details"), "cached_tokens"), 0);
                }

                _stop = Str(Obj(response, "incomplete_details"), "reason") switch
                {
                    null => _sawCall ? NoeStopReason.ToolUse : NoeStopReason.EndTurn,
                    "max_output_tokens" => NoeStopReason.MaxTokens,
                    "content_filter" => NoeStopReason.ContentFilter,
                    _ => NoeStopReason.Other,
                };
                IsComplete = true;
                break;
            case "response.failed":
                throw StreamError(Obj(Obj(root, "response"), "error"));
            case "error":
                throw StreamError(Obj(root, "error") is { ValueKind: JsonValueKind.Object } err ? err : root);
        }
    }

    public override void Finish(List<NoeModelEvent> output)
    {
        var stop = _stop ?? throw Truncated();
        if (_usage is not null)
        {
            output.Add(_usage);
        }

        output.Add(new NoeModelEvent.Completed(stop));
    }
}

/// <summary>Anthropic <c>/messages</c> events.</summary>
internal sealed class AnthropicDecoder : NativeStreamDecoder
{
    private readonly Dictionary<long, (string Id, string Name, StringBuilder Args)> _tools = [];
    private string? _stop;
    private long _input, _cacheRead, _cacheWrite, _output;

    public override void Decode(JsonElement? data, List<NoeModelEvent> output)
    {
        if (data is not { ValueKind: JsonValueKind.Object } root)
        {
            return;
        }

        switch (Str(root, "type"))
        {
            case "message_start":
                ReadUsage(Obj(Obj(root, "message"), "usage"));
                break;
            case "content_block_start":
                var block = Obj(root, "content_block");
                var index = Num(root, "index");
                switch (Str(block, "type"))
                {
                    case "tool_use":
                        _tools[index] = (Str(block, "id") ?? $"toolu_{index}", Str(block, "name") ?? "", new StringBuilder());
                        break;
                    case "text" when Str(block, "text") is { Length: > 0 } text:
                        output.Add(new NoeModelEvent.TextDelta(text));
                        break;
                }

                break;
            case "content_block_delta":
                var delta = Obj(root, "delta");
                switch (Str(delta, "type"))
                {
                    case "text_delta" when Str(delta, "text") is { Length: > 0 } text:
                        output.Add(new NoeModelEvent.TextDelta(text));
                        break;
                    case "thinking_delta" when Str(delta, "thinking") is { Length: > 0 } thinking:
                        output.Add(new NoeModelEvent.ReasoningDelta(thinking));
                        break;
                    case "input_json_delta" when _tools.TryGetValue(Num(root, "index"), out var tool):
                        tool.Args.Append(Str(delta, "partial_json"));
                        break;
                }

                break;
            case "content_block_stop":
                if (_tools.Remove(Num(root, "index"), out var done))
                {
                    output.Add(new NoeModelEvent.ToolCall(done.Id, done.Name, NativeWireWriter.NormalizeArguments(done.Args.ToString())));
                }

                break;
            case "message_delta":
                _stop = Str(Obj(root, "delta"), "stop_reason") ?? _stop;
                ReadUsage(Obj(root, "usage"));
                break;
            case "message_stop":
                IsComplete = true;
                break;
            case "error":
                throw StreamError(Obj(root, "error"));
        }
    }

    public override void Finish(List<NoeModelEvent> output)
    {
        if (!IsComplete)
        {
            throw Truncated();
        }

        output.Add(new NoeModelEvent.Usage(_input + _cacheRead + _cacheWrite, _output, _cacheRead, _cacheWrite));
        output.Add(new NoeModelEvent.Completed(_stop switch
        {
            null or "end_turn" or "stop_sequence" or "pause_turn" => NoeStopReason.EndTurn,
            "tool_use" => NoeStopReason.ToolUse,
            "max_tokens" or "model_context_window_exceeded" => NoeStopReason.MaxTokens,
            "refusal" => NoeStopReason.ContentFilter,
            _ => NoeStopReason.Other,
        }));
    }

    /// <summary>Anthropic counts are cumulative; a later event's value replaces an earlier one.</summary>
    private void ReadUsage(JsonElement usage)
    {
        _input = Has(usage, "input_tokens") ? Num(usage, "input_tokens") : _input;
        _cacheRead = Has(usage, "cache_read_input_tokens") ? Num(usage, "cache_read_input_tokens") : _cacheRead;
        _cacheWrite = Has(usage, "cache_creation_input_tokens") ? Num(usage, "cache_creation_input_tokens") : _cacheWrite;
        _output = Has(usage, "output_tokens") ? Num(usage, "output_tokens") : _output;
    }
}

/// <summary>Classifies provider failures into <see cref="NoeModelErrorKind"/>.</summary>
internal static class NativeProviderErrors
{
    private static readonly string[] s_contextMarkers =
    [
        "context_length_exceeded", "prompt is too long", "maximum context length", "context window",
        "context length", "too many tokens", "input is too long", "reduce the length", "request_too_large",
    ];

    private static readonly string[] s_quotaMarkers =
        ["insufficient_quota", "quota", "billing", "credit balance", "payment required"];

    private static readonly string[] s_modelMarkers = ["model_not_found", "does not exist", "unknown model", "not_found_error"];

    /// <param name="status">HTTP status, or <see langword="null"/> for an in-stream error event.</param>
    /// <param name="type">Provider error type or code (may be empty).</param>
    /// <param name="message">Provider message; truncated, never request content.</param>
    public static NoeModelException Create(int? status, string type, string message, TimeSpan? retryAfter)
    {
        var text = $"{type} {message}";
        var kind = status switch
        {
            _ when Contains(text, s_contextMarkers) || status == 413 => NoeModelErrorKind.ContextOverflow,
            _ when status is 402 || Contains(text, s_quotaMarkers) => NoeModelErrorKind.QuotaExhausted,
            401 or 403 => NoeModelErrorKind.Auth,
            _ when type is "authentication_error" or "permission_error" or "invalid_api_key" => NoeModelErrorKind.Auth,
            429 => NoeModelErrorKind.RateLimited,
            _ when type.Contains("rate_limit", StringComparison.OrdinalIgnoreCase) => NoeModelErrorKind.RateLimited,
            404 => NoeModelErrorKind.ModelUnavailable,
            _ when Contains(text, s_modelMarkers) => NoeModelErrorKind.ModelUnavailable,
            408 or 409 or >= 500 => NoeModelErrorKind.Transient,
            _ when type is "overloaded_error" or "api_error" or "server_error" or "timeout" => NoeModelErrorKind.Transient,
            >= 400 => NoeModelErrorKind.InvalidRequest,
            _ when type.Contains("invalid_request", StringComparison.OrdinalIgnoreCase) => NoeModelErrorKind.InvalidRequest,
            _ => NoeModelErrorKind.Other,
        };

        message = message.Trim();
        if (message.Length > 400)
        {
            message = message[..400] + "…";
        }

        var prefix = status is { } s ? $"Model provider returned HTTP {s}" : "Model provider stream error";
        return new NoeModelException(kind, message.Length > 0 ? $"{prefix}: {message}" : prefix + ".", retryAfter);
    }

    private static bool Contains(string text, string[] markers)
    {
        foreach (var marker in markers)
        {
            if (text.Contains(marker, StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }
}
