using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Providers;

namespace Noe.Provider.Pi.Protocol;

/// <summary>Raised when Pi emits malformed JSON or violates the LF-delimited JSON-RPC contract (fail-closed).</summary>
public sealed class PiProtocolException : Exception
{
    public PiProtocolException(string message) : base(message) { }
    public PiProtocolException(string message, Exception innerException) : base(message, innerException) { }
}

/// <summary>Raised when a Pi RPC command returns <c>success: false</c>.</summary>
public sealed class PiRpcCommandException : Exception
{
    public PiRpcCommandException(string command, string errorMessage, bool isCompactionInProgress = false)
        : base($"Pi RPC command '{command}' failed: {errorMessage}")
    {
        Command = command;
        ErrorMessage = errorMessage;
        IsCompactionInProgress = isCompactionInProgress;
    }

    public string Command { get; }
    public string ErrorMessage { get; }
    public bool IsCompactionInProgress { get; }
}

/// <summary>Parsed inbound Pi JSONL RPC frame with cloned JSON payload.</summary>
public sealed record PiRpcFrame(
    string Type,
    string? Id,
    string? Command,
    bool? Success,
    string? Error,
    JsonElement Root);

/// <summary>Model metadata reported by Pi <c>get_state</c>.</summary>
public sealed record PiModelInfo(
    string? Provider,
    string? Id,
    long? ContextWindow,
    long? MaxTokens)
{
    public string? QualifiedId =>
        !string.IsNullOrWhiteSpace(Provider) && !string.IsNullOrWhiteSpace(Id)
            ? $"{Provider}/{Id}"
            : Id;
}

/// <summary>Snapshot of Pi session state returned by <c>get_state</c>.</summary>
public sealed record PiSessionState(
    PiModelInfo? Model,
    string? ThinkingLevel,
    bool IsStreaming,
    bool IsCompacting,
    string? SteeringMode,
    string? FollowUpMode,
    string? SessionFile,
    string? SessionId,
    bool AutoCompactionEnabled,
    int MessageCount,
    int PendingMessageCount);

/// <summary>Entry returned by Pi <c>get_entries</c>.</summary>
public sealed record PiSessionEntry(
    string Type,
    string Id,
    string? ParentId,
    string? Timestamp,
    string RawJson);

/// <summary>Result of Pi <c>get_entries</c>.</summary>
public sealed record PiSessionEntries(
    IReadOnlyList<PiSessionEntry> Entries,
    string? LeafId);

/// <summary>Parsed result from a Pi <c>compaction_end</c> event.</summary>
public sealed record PiCompactionEndEvent(
    string? Reason,
    bool Aborted,
    bool WillRetry,
    string? Summary,
    string? FirstKeptEntryId,
    long TokensBefore,
    long EstimatedTokensAfter,
    TokenUsage Usage,
    IReadOnlyList<string> ReadFiles,
    IReadOnlyList<string> ModifiedFiles);

/// <summary>Live compaction-point status reported by the Pi extension via <c>extension_ui_request</c>.</summary>
public sealed record PiCompactionPointStatus(
    string? Model,
    long Tokens,
    DateTimeOffset ObservedAt);

/// <summary>
/// Serialized payload delivered via <c>/t3-prepared-compaction &lt;base64&gt;</c> to the Pi live extension.
/// Property order matches the T06 <c>live_extension_compaction_ack.jsonl</c> wire contract.
/// </summary>
public sealed record PiPreparedCompactionPayload(
    [property: JsonPropertyName("sessionFile")] string SessionFile,
    [property: JsonPropertyName("model")] string Model,
    [property: JsonPropertyName("leafId")] string LeafId,
    [property: JsonPropertyName("summary")] string Summary,
    [property: JsonPropertyName("firstKeptEntryId")] string FirstKeptEntryId,
    [property: JsonPropertyName("tokensBefore")] long TokensBefore,
    [property: JsonPropertyName("estimatedTokensAfter")] long EstimatedTokensAfter)
{
    public string ToJson() => JsonSerializer.Serialize(this, PiRpcJson.CompactOptions);

    public string ToBase64() => Convert.ToBase64String(Encoding.UTF8.GetBytes(ToJson()));

    public static PiPreparedCompactionPayload FromBase64(string base64)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(base64);
        var json = Encoding.UTF8.GetString(Convert.FromBase64String(base64));
        return JsonSerializer.Deserialize<PiPreparedCompactionPayload>(json, PiRpcJson.CompactOptions)
            ?? throw new PiProtocolException("Decoded prepared compaction payload was null.");
    }
}

/// <summary>JSON serialization and parsing helpers for the Pi LF-delimited JSONL RPC protocol.</summary>
public static class PiRpcJson
{
    public static JsonSerializerOptions CompactOptions { get; } = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = false,
        AllowDuplicateProperties = false,
    };

    public static string SerializeGetState(string id) =>
        JsonSerializer.Serialize(new GetStateCommand("get_state", id), CompactOptions);

    public static string SerializeGetEntries(string id) =>
        JsonSerializer.Serialize(new GetEntriesCommand("get_entries", id), CompactOptions);

    public static string SerializePrompt(string id, string message, string? streamingBehavior) =>
        JsonSerializer.Serialize(new PromptCommand("prompt", id, message, streamingBehavior), CompactOptions);

    public static string SerializeAbort(string id) =>
        JsonSerializer.Serialize(new AbortCommand("abort", id), CompactOptions);

    public static string SerializeCompact(string id) =>
        JsonSerializer.Serialize(new CompactCommand("compact", id), CompactOptions);

    public static string SerializeFork(string id, string? entryId) =>
        JsonSerializer.Serialize(new ForkCommand("fork", id, entryId), CompactOptions);

    /// <summary>
    /// Parses a single JSONL line from Pi stdout. Fails closed (<see cref="PiProtocolException"/>)
    /// on malformed JSON, non-object roots, duplicate keys, or missing string <c>type</c>.
    /// </summary>
    public static PiRpcFrame ParseInboundLine(string line)
    {
        if (string.IsNullOrWhiteSpace(line))
        {
            throw new PiProtocolException("Received empty JSON-RPC line from Pi.");
        }

        try
        {
            using var doc = JsonDocument.Parse(line, new JsonDocumentOptions { AllowDuplicateProperties = false });
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                throw new PiProtocolException($"Pi RPC frame must be a JSON object, found {root.ValueKind}.");
            }

            if (!root.TryGetProperty("type", out var typeProp)
                || typeProp.ValueKind != JsonValueKind.String
                || string.IsNullOrWhiteSpace(typeProp.GetString()))
            {
                throw new PiProtocolException("Pi RPC frame is missing a required non-empty string 'type' field.");
            }

            var type = typeProp.GetString()!;
            var id = TryGetString(root, "id");
            var command = TryGetString(root, "command");
            bool? success = root.TryGetProperty("success", out var successProp) && successProp.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? successProp.GetBoolean()
                : null;
            var error = TryGetString(root, "error");

            return new PiRpcFrame(type, id, command, success, error, root.Clone());
        }
        catch (JsonException ex)
        {
            throw new PiProtocolException($"Malformed JSON-RPC frame from Pi: {ex.Message}", ex);
        }
    }

    public static PiSessionState ParseSessionState(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object)
        {
            throw new PiProtocolException("Pi get_state response 'data' must be a JSON object.");
        }

        PiModelInfo? model = null;
        if (data.TryGetProperty("model", out var modelEl) && modelEl.ValueKind == JsonValueKind.Object)
        {
            model = new PiModelInfo(
                Provider: TryGetString(modelEl, "provider"),
                Id: TryGetString(modelEl, "id"),
                ContextWindow: TryGetInt64(modelEl, "contextWindow"),
                MaxTokens: TryGetInt64(modelEl, "maxTokens"));
        }

        return new PiSessionState(
            Model: model,
            ThinkingLevel: TryGetString(data, "thinkingLevel"),
            IsStreaming: TryGetBool(data, "isStreaming") ?? false,
            IsCompacting: TryGetBool(data, "isCompacting") ?? false,
            SteeringMode: TryGetString(data, "steeringMode"),
            FollowUpMode: TryGetString(data, "followUpMode"),
            SessionFile: TryGetString(data, "sessionFile"),
            SessionId: TryGetString(data, "sessionId"),
            AutoCompactionEnabled: TryGetBool(data, "autoCompactionEnabled") ?? false,
            MessageCount: (int)(TryGetInt64(data, "messageCount") ?? 0),
            PendingMessageCount: (int)(TryGetInt64(data, "pendingMessageCount") ?? 0));
    }

    public static PiSessionEntries ParseSessionEntries(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object)
        {
            throw new PiProtocolException("Pi get_entries response 'data' must be a JSON object.");
        }

        var entries = new List<PiSessionEntry>();
        if (data.TryGetProperty("entries", out var entriesEl))
        {
            if (entriesEl.ValueKind != JsonValueKind.Array)
            {
                throw new PiProtocolException("Pi get_entries 'entries' field must be an array.");
            }

            foreach (var item in entriesEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.Object)
                {
                    throw new PiProtocolException("Pi get_entries element must be an object.");
                }

                var entryId = TryGetString(item, "id")
                    ?? throw new PiProtocolException("Pi session entry is missing 'id'.");
                var entryType = TryGetString(item, "type") ?? "unknown";
                entries.Add(new PiSessionEntry(
                    Type: entryType,
                    Id: entryId,
                    ParentId: TryGetString(item, "parentId"),
                    Timestamp: TryGetString(item, "timestamp"),
                    RawJson: item.GetRawText()));
            }
        }

        return new PiSessionEntries(entries, TryGetString(data, "leafId"));
    }

    public static PiCompactionEndEvent ParseCompactionEnd(JsonElement root)
    {
        var reason = TryGetString(root, "reason");
        var aborted = TryGetBool(root, "aborted") ?? false;
        var willRetry = TryGetBool(root, "willRetry") ?? false;

        string? summary = null;
        string? firstKeptEntryId = null;
        long tokensBefore = 0;
        long estimatedTokensAfter = 0;
        var usage = TokenUsage.Zero;
        var readFiles = new List<string>();
        var modifiedFiles = new List<string>();

        if (root.TryGetProperty("result", out var resultEl) && resultEl.ValueKind == JsonValueKind.Object)
        {
            summary = TryGetString(resultEl, "summary");
            firstKeptEntryId = TryGetString(resultEl, "firstKeptEntryId");
            tokensBefore = TryGetInt64(resultEl, "tokensBefore") ?? 0;
            estimatedTokensAfter = TryGetInt64(resultEl, "estimatedTokensAfter") ?? 0;

            if (resultEl.TryGetProperty("usage", out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
            {
                usage = ParseUsage(usageEl);
            }

            if (resultEl.TryGetProperty("details", out var detailsEl) && detailsEl.ValueKind == JsonValueKind.Object)
            {
                ExtractStringList(detailsEl, "readFiles", readFiles);
                ExtractStringList(detailsEl, "modifiedFiles", modifiedFiles);
            }
        }

        return new PiCompactionEndEvent(
            Reason: reason,
            Aborted: aborted,
            WillRetry: willRetry,
            Summary: summary,
            FirstKeptEntryId: firstKeptEntryId,
            TokensBefore: tokensBefore,
            EstimatedTokensAfter: estimatedTokensAfter,
            Usage: usage,
            ReadFiles: readFiles,
            ModifiedFiles: modifiedFiles);
    }

    public static TokenUsage ParseUsage(JsonElement usageEl)
    {
        var input = TryGetInt64(usageEl, "input") ?? 0;
        var output = TryGetInt64(usageEl, "output") ?? 0;
        var cacheRead = TryGetInt64(usageEl, "cacheRead") ?? 0;
        var cacheWrite = TryGetInt64(usageEl, "cacheWrite") ?? 0;
        var reasoning = TryGetInt64(usageEl, "reasoning") ?? 0;
        return new TokenUsage(input, output, cacheRead, cacheWrite, reasoning, 0m);
    }

    public static string? ExtractContentTextSummary(JsonElement container)
    {
        if (container.ValueKind != JsonValueKind.Object)
        {
            return container.ValueKind == JsonValueKind.String ? container.GetString() : container.GetRawText();
        }

        if (container.TryGetProperty("content", out var contentEl) && contentEl.ValueKind == JsonValueKind.Array)
        {
            var sb = new StringBuilder();
            foreach (var item in contentEl.EnumerateArray())
            {
                if (item.ValueKind == JsonValueKind.Object && TryGetString(item, "text") is { } text)
                {
                    if (sb.Length > 0)
                    {
                        sb.Append('\n');
                    }

                    sb.Append(text);
                }
            }

            if (sb.Length > 0)
            {
                return sb.ToString();
            }
        }

        return container.GetRawText();
    }

    public static PiCompactionPointStatus? TryParseCompactionPointStatus(JsonElement root, DateTimeOffset observedAt)
    {
        var method = TryGetString(root, "method");
        var statusKey = TryGetString(root, "statusKey");
        if (!string.Equals(method, "setStatus", StringComparison.Ordinal)
            || !string.Equals(statusKey, "t3-compaction-point", StringComparison.Ordinal))
        {
            return null;
        }

        var statusText = TryGetString(root, "statusText");
        if (string.IsNullOrWhiteSpace(statusText))
        {
            return null;
        }

        try
        {
            using var statusDoc = JsonDocument.Parse(statusText, new JsonDocumentOptions { AllowDuplicateProperties = false });
            if (statusDoc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return null;
            }

            var model = TryGetString(statusDoc.RootElement, "model");
            var tokens = TryGetInt64(statusDoc.RootElement, "tokens") ?? 0;
            return new PiCompactionPointStatus(model, tokens, observedAt);
        }
        catch (JsonException)
        {
            throw new PiProtocolException("Malformed JSON inside extension_ui_request t3-compaction-point statusText.");
        }
    }

    public static string? TryGetString(JsonElement obj, string propertyName) =>
        obj.TryGetProperty(propertyName, out var prop) && prop.ValueKind == JsonValueKind.String
            ? prop.GetString()
            : null;

    public static long? TryGetInt64(JsonElement obj, string propertyName) =>
        obj.TryGetProperty(propertyName, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out var val)
            ? val
            : null;

    public static bool? TryGetBool(JsonElement obj, string propertyName) =>
        obj.TryGetProperty(propertyName, out var prop) && prop.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? prop.GetBoolean()
            : null;

    private static void ExtractStringList(JsonElement obj, string propertyName, List<string> target)
    {
        if (!obj.TryGetProperty(propertyName, out var arr) || arr.ValueKind != JsonValueKind.Array)
        {
            return;
        }

        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.String && item.GetString() is { } text)
            {
                target.Add(text);
            }
        }
    }

    private sealed record GetStateCommand(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("id")] string Id);

    private sealed record GetEntriesCommand(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("id")] string Id);

    private sealed record PromptCommand(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("id")] string Id,
        [property: JsonPropertyName("message")] string Message,
        [property: JsonPropertyName("streamingBehavior")] string? StreamingBehavior);

    private sealed record AbortCommand(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("id")] string Id);

    private sealed record CompactCommand(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("id")] string Id);

    private sealed record ForkCommand(
        [property: JsonPropertyName("type")] string Type,
        [property: JsonPropertyName("id")] string Id,
        [property: JsonPropertyName("entryId")] string? EntryId);
}
