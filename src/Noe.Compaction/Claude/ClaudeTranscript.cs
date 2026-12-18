using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

public enum FallbackReason
{
    None,
    UnverifiedCliVersion,
    InvalidTranscript,
    NoCut,
    CutNotOnActiveChain,
    ForeignSessionInTail,
    UnplaceableOffChainEntry,
    UnansweredToolUseInTail,
    ToolResultWithoutCall,
    SettledCursorNotFound,
    NotAnUnusedCompaction,
    WriterNotExited,
    FileChanged,
    UnsafePath,
    AdoptionConflict,
    StorageFailure
}

public sealed record ClaudeResult<T>(T? Value, FallbackReason Reason)
{
    public bool IsSuccess => Reason == FallbackReason.None;
}

internal sealed class TranscriptFailure(FallbackReason reason) : Exception
{
    public FallbackReason Reason { get; } = reason;

    public static void Require(bool condition, FallbackReason reason = FallbackReason.InvalidTranscript)
    {
        if (!condition)
            throw new TranscriptFailure(reason);
    }
}

// The supported schema is intentionally narrow. Metadata has no uuid or version in F05.
// Only a written-back system task notification may omit the uuid of a message.
internal sealed class ClaudeRow
{
    public required JsonObject Data { get; init; }
    public required int Index { get; init; }
    public required string Type { get; init; }
    public Guid Id { get; private set; }
    public Guid? Parent { get; private set; }
    public bool Sidechain { get; private set; }
    public string? MessageId { get; private set; }
    public List<string> Calls { get; } = [];
    public List<string> Results { get; } = [];
    public bool Completed { get; private set; }
    public bool IsChain => Id != Guid.Empty && !Sidechain;
    public bool IsBoundary => Type == "system";
    public bool IsSummary => Data["isCompactSummary"]?.GetValue<bool>() == true;
    public bool IsNotification => Type == "user" && Data["queueTranscriptOnly"]?.GetValue<bool>() == true
        && Text(Data, "promptSource") == "system" && Text(Data["origin"], "kind") == "task-notification"
        && Content?.StartsWith("<task-notification>", StringComparison.Ordinal) == true;
    public string? Content => Text(Data["message"], "content");
    public string? Timestamp => Text(Data, "timestamp");

    public static string? Text(JsonNode? node, string key) =>
        node?[key] is JsonValue value && value.TryGetValue<string>(out var s) ? s : null;

    private static string Required(JsonNode? node, string key) =>
        Text(node, key) is { } text && !string.IsNullOrWhiteSpace(text) ? text : throw new JsonException();

    public static Guid Uuid(JsonNode? node)
    {
        if (node is not JsonValue value || !value.TryGetValue<string>(out var id) ||
            !Guid.TryParseExact(id, "D", out var result) || result == Guid.Empty)
            throw new JsonException();
        return result;
    }

    public static ClaudeRow Parse(JsonObject data, int index, Guid session, IReadOnlySet<string> versions)
    {
        var row = new ClaudeRow { Data = data, Index = index, Type = Required(data, "type") };
        Require(Uuid(data["sessionId"]) == session, FallbackReason.ForeignSessionInTail);
        if (data.ContainsKey("version") || row.Type is "user" or "assistant" or "system")
            Require(versions.Contains(Required(data, "version")), FallbackReason.UnverifiedCliVersion);

        if (row.Type is "custom-title" or "queue-operation" or "last-prompt")
        {
            Require(!data.ContainsKey("uuid") && !data.ContainsKey("parentUuid") && !data.ContainsKey("message")
                && !data.ContainsKey("forkedFrom") && !data.ContainsKey("attachment"));
            switch (row.Type)
            {
                case "custom-title":
                    Required(data, "customTitle");
                    break;
                case "last-prompt":
                    Uuid(data["leafUuid"]);
                    Require(!data.ContainsKey("lastPrompt") || Text(data, "lastPrompt") != null);
                    break;
                default:
                    Require(Required(data, "operation") is "enqueue" or "dequeue");
                    Require(!data.ContainsKey("content") || Text(data, "content") != null);
                    row.CheckTimestamp();
                    break;
            }
            return row;
        }

        Require(row.Type is "user" or "assistant" or "system" or "attachment");
        row.CheckTimestamp();
        row.Sidechain = data["isSidechain"]?.GetValue<bool>() ?? throw new JsonException();
        Require(data.ContainsKey("parentUuid"));
        row.Parent = data["parentUuid"] is null ? null : Uuid(data["parentUuid"]);
        if (data.ContainsKey("uuid") || !row.IsNotification)
            row.Id = Uuid(data["uuid"]);
        if (data.ContainsKey("forkedFrom"))
        {
            Uuid(data["forkedFrom"]?["messageUuid"]);
            Uuid(data["forkedFrom"]?["sessionId"]);
        }
        if (data.ContainsKey("logicalParentUuid"))
            Uuid(data["logicalParentUuid"]);
        if (data.ContainsKey("sourceToolAssistantUUID"))
            Uuid(data["sourceToolAssistantUUID"]);
        Require(!data.ContainsKey("isCompactSummary") || row.Type == "user" && data["isCompactSummary"]?.GetValue<bool>() != null);
        Require(!data.ContainsKey("attachment") || row.Type == "attachment");
        Require(!data.ContainsKey("message") || row.Type is "user" or "assistant");
        switch (row.Type)
        {
            case "system":
                Require(Required(data, "subtype") == "compact_boundary" && row.Parent == null);
                Require(Required(data["compactMetadata"], "trigger") is "manual" or "auto");
                Require(data["compactMetadata"]?["preTokens"]?.GetValue<long>() >= 0);
                break;
            case "attachment":
                Require(Required(data["attachment"], "type") == "queued_command");
                Required(data["attachment"], "prompt");
                break;
            default:
                row.ReadMessage();
                break;
        }
        return row;
    }

    private void CheckTimestamp() =>
        Require(DateTimeOffset.TryParse(Timestamp, CultureInfo.InvariantCulture, DateTimeStyles.None, out _));

    private void ReadMessage()
    {
        var message = Data["message"] as JsonObject ?? throw new JsonException();
        Require(Required(message, "role") == Type);
        if (Type == "assistant")
        {
            MessageId = Required(message, "id");
            Required(message, "model");
            Require(Required(message, "type") == "message" && message.ContainsKey("stop_reason"));
            var stop = Text(message, "stop_reason");
            Require(message["stop_reason"] == null || stop is "end_turn" or "stop_sequence" or "tool_use" or "max_tokens" or "refusal");
            Completed = stop is not null and not "tool_use";
        }

        if (message["content"] is JsonArray { Count: > 0 } blocks)
        {
            foreach (var block in blocks)
            {
                switch (Required(block, "type"))
                {
                    case "tool_use" when Type == "assistant":
                        Calls.Add(Required(block, "id"));
                        Required(block, "name");
                        Require(block!["input"] is JsonObject);
                        break;
                    case "tool_result" when Type == "user":
                        Results.Add(Required(block, "tool_use_id"));
                        Require(Text(block, "content") != null || block!["content"] is JsonArray nested &&
                            nested.All(item => Required(item, "type") == "text" && Text(item, "text") != null));
                        Completed = true;
                        break;
                    case "text":
                        Require(Text(block, "text") != null);
                        break;
                    case "thinking" when Type == "assistant":
                        Required(block, "thinking");
                        Required(block, "signature");
                        break;
                    default:
                        throw new JsonException();
                }
            }
        }
        else
            Require(Type == "user" && Content != null);

        Require(!IsSummary || !string.IsNullOrWhiteSpace(Content));
        if (Data.ContainsKey("toolUseResult"))
        {
            Require(Results.Count != 0 && Data["toolUseResult"] is JsonObject);
            if (Data["toolUseResult"]!.AsObject().ContainsKey("backgroundTaskId"))
                Required(Data["toolUseResult"], "backgroundTaskId");
        }
    }
}

internal sealed partial class ClaudeTranscript
{
    public List<ClaudeRow> Rows { get; } = [];
    public List<ClaudeRow> Chain { get; } = [];

    public ClaudeTranscript(string jsonl, Guid sessionId, IReadOnlySet<string> versions, bool live = false)
    {
        var byId = new Dictionary<Guid, ClaudeRow>();
        var options = new JsonDocumentOptions { AllowDuplicateProperties = false };
        var lines = jsonl.Split('\n');
        for (int i = 0; i < lines.Length; i++)
        {
            if (i == lines.Length - 1 && lines[i].Length == 0)
                break;
            JsonNode? node;
            try { node = JsonNode.Parse(lines[i], documentOptions: options); }
            catch (JsonException) when (live && i == lines.Length - 1 && lines[i].TrimStart().StartsWith('{'))
            {
                // Only a read-only preview may run ahead of the final newline.
                break;
            }

            var row = ClaudeRow.Parse(node as JsonObject ?? throw new JsonException(), i, sessionId, versions);
            if (row.Parent is { } parent)
                Require(byId.TryGetValue(parent, out var previous) && (row.Sidechain || !previous.Sidechain));
            if (row.Id != Guid.Empty)
                Require(byId.TryAdd(row.Id, row));
            Rows.Add(row);
        }

        // Parents must precede their children, so the walk cannot cycle.
        for (var row = Rows.LastOrDefault(r => r.IsChain); row != null;
             row = row.Parent is { } id ? byId[id] : null)
            Chain.Add(row);
        Require(Chain.Count > 0);
        Chain.Reverse();
    }

    public ClaudeRow CutPoint()
    {
        var messages = Chain.Select(r => r.MessageId).OfType<string>().ToHashSet();
        var parallel = Rows.Where(r => !r.Sidechain && r.MessageId != null)
            .GroupBy(r => r.MessageId).Select(g => g.SelectMany(r => r.Calls).ToHashSet())
            .Where(ids => ids.Count > 1).SelectMany(ids => ids).ToHashSet();
        var active = Chain.ToHashSet();
        var pending = new HashSet<string>();
        var seen = new HashSet<string>();
        ClaudeRow? cut = null;
        foreach (var row in Rows)
        {
            if (row.IsBoundary || row.IsSummary)
                cut = null;
            if (!row.IsChain)
                continue;
            if (row.MessageId != null && messages.Contains(row.MessageId))
                foreach (var id in row.Calls)
                {
                    Require(seen.Add(id));
                    pending.Add(id);
                }
            pending.ExceptWith(row.Results);
            if (active.Contains(row) && pending.Count == 0 && row.Completed && !parallel.Overlaps(row.Results))
                cut = row;
        }
        return cut ?? throw new TranscriptFailure(FallbackReason.NoCut);
    }
}
