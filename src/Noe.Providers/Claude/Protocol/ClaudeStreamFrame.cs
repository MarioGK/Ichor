using System.Globalization;
using System.Text.Json;
using Noe.Providers.Claude.Transport;

namespace Noe.Providers.Claude.Protocol;

public enum ClaudeFrameKind
{
    /// <summary>A JSON object with a string <c>type</c>.</summary>
    Json,

    /// <summary>Not JSON, not an object, truncated, or missing <c>type</c>.</summary>
    Malformed,

    /// <summary>Longer than the per-line ceiling; its bytes were discarded unread.</summary>
    Oversized,
}

/// <summary>
/// One parsed stdout frame of the Claude Code <c>stream-json</c> protocol. Parsing uses <see cref="JsonDocument"/>
/// (no reflection); the root is cloned so the frame owns no pooled buffers.
/// </summary>
public sealed class ClaudeStreamFrame
{
    private static readonly JsonDocumentOptions DocumentOptions = new()
    {
        AllowTrailingCommas = false,
        CommentHandling = JsonCommentHandling.Disallow,
        MaxDepth = 128,
    };

    private ClaudeStreamFrame(ClaudeFrameKind kind, string type, JsonElement root, long byteLength, string? error, string preview)
    {
        Kind = kind;
        Type = type;
        Root = root;
        ByteLength = byteLength;
        Error = error;
        Preview = preview;
        if (kind == ClaudeFrameKind.Json)
        {
            Subtype = ClaudeJson.GetString(root, "subtype");
            SessionId = ClaudeJson.GetString(root, "session_id");
            Uuid = ClaudeJson.GetString(root, "uuid");
            ParentToolUseId = ClaudeJson.GetString(root, "parent_tool_use_id");
        }
    }

    public ClaudeFrameKind Kind { get; }

    /// <summary>The frame's <c>type</c>, or an empty string for non-JSON frames.</summary>
    public string Type { get; }

    public string? Subtype { get; }
    public string? SessionId { get; }
    public string? Uuid { get; }

    /// <summary>Set on frames produced inside a sub-agent (Task tool) sidechain.</summary>
    public string? ParentToolUseId { get; }

    public JsonElement Root { get; }
    public long ByteLength { get; }

    /// <summary>When the stdout pump read this frame (not when a consumer processed it); default when unknown.</summary>
    public DateTimeOffset ReceivedAt { get; private init; }
    public string? Error { get; }

    /// <summary>A short, credential-scrubbed excerpt for diagnostics.</summary>
    public string Preview { get; }

    public bool IsMainChain => ParentToolUseId is null;

    public static ClaudeStreamFrame Parse(ClaudeStreamLine line, int maxLineBytes, DateTimeOffset receivedAt = default)
    {
        var frame = ParseCore(line, maxLineBytes);
        return receivedAt == default ? frame : new ClaudeStreamFrame(frame, receivedAt);
    }

    private ClaudeStreamFrame(ClaudeStreamFrame frame, DateTimeOffset receivedAt)
        : this(frame.Kind, frame.Type, frame.Root, frame.ByteLength, frame.Error, frame.Preview)
    {
        ReceivedAt = receivedAt;
    }

    private static ClaudeStreamFrame ParseCore(ClaudeStreamLine line, int maxLineBytes)
    {
        if (line.Oversized || line.ByteLength > maxLineBytes)
            return new(ClaudeFrameKind.Oversized, string.Empty, default, line.ByteLength,
                string.Create(CultureInfo.InvariantCulture, $"Frame of {line.ByteLength} bytes exceeds the {maxLineBytes}-byte ceiling."),
                string.Empty);

        string preview = ClaudeSecretRedactor.Scrub(line.Text, 256);
        JsonElement root;
        try
        {
            using var document = JsonDocument.Parse(line.Text, DocumentOptions);
            root = document.RootElement.Clone();
        }
        catch (JsonException ex)
        {
            return new(ClaudeFrameKind.Malformed, string.Empty, default, line.ByteLength,
                string.Create(CultureInfo.InvariantCulture, $"Invalid JSON at byte {ex.BytePositionInLine ?? 0}."), preview);
        }

        if (root.ValueKind != JsonValueKind.Object)
            return new(ClaudeFrameKind.Malformed, string.Empty, default, line.ByteLength, "Frame is not a JSON object.", preview);
        if (ClaudeJson.GetString(root, "type") is not { Length: > 0 } type)
            return new(ClaudeFrameKind.Malformed, string.Empty, default, line.ByteLength, "Frame has no string 'type'.", preview);
        return new(ClaudeFrameKind.Json, type, root, line.ByteLength, null, preview);
    }
}

/// <summary>Tolerant accessors: a wrong-typed field reads as absent instead of throwing.</summary>
public static class ClaudeJson
{
    public static bool TryGetObject(JsonElement element, string name, out JsonElement value)
    {
        if (element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out value) && value.ValueKind == JsonValueKind.Object)
            return true;
        value = default;
        return false;
    }

    public static bool TryGetArray(JsonElement element, string name, out JsonElement value)
    {
        if (element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out value) && value.ValueKind == JsonValueKind.Array)
            return true;
        value = default;
        return false;
    }

    public static string? GetString(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString()
            : null;

    public static long? GetInt64(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) &&
        value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out long result) && result >= 0
            ? result
            : null;

    public static decimal? GetDecimal(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value) &&
        value.ValueKind == JsonValueKind.Number && value.TryGetDecimal(out decimal result) && result >= 0
            ? result
            : null;

    public static bool? GetBool(JsonElement element, string name) =>
        element.ValueKind == JsonValueKind.Object && element.TryGetProperty(name, out var value)
            ? value.ValueKind switch
            {
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                _ => null,
            }
            : null;
}
