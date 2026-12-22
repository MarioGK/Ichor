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

        var maxBytes = Encoding.UTF8.GetMaxByteCount(json.Length);
        if (maxBytes <= 1024)
        {
            Span<byte> stackBuf = stackalloc byte[maxBytes];
            var written = Encoding.UTF8.GetBytes(json, stackBuf);
            return IsSingleJsonObject(stackBuf[..written]) ? json : "{}";
        }

        var rented = ArrayPool<byte>.Shared.Rent(maxBytes);
        try
        {
            var written = Encoding.UTF8.GetBytes(json, rented);
            return IsSingleJsonObject(rented.AsSpan(0, written)) ? json : "{}";
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    private static bool IsSingleJsonObject(ReadOnlySpan<byte> utf8)
    {
        var reader = new Utf8JsonReader(utf8);
        try
        {
            return reader.Read() && reader.TokenType == JsonTokenType.StartObject && reader.TrySkip() && !reader.Read();
        }
        catch (JsonException)
        {
            return false;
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
