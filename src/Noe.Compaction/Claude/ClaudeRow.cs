using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using static Noe.Compaction.Claude.TranscriptFailure;

namespace Noe.Compaction.Claude;

// The supported schema is intentionally narrow. Metadata has no uuid or version in F05.
// Only a written-back system task notification may omit the uuid of a message.
internal sealed partial class ClaudeRow
{
    private const string CompactCommandPrefix = "<command-name>/compact</command-name>";
    private const string TaskNotificationPrefix = "<task-notification>";
    private const string LocalCommandCaveatPrefix = "<local-command-caveat>";
    private const string LocalCommandStdoutPrefix = "<local-command-stdout>";

    private List<string>? _calls;
    private List<string>? _results;
    private string? _timestamp;

    public required int Index { get; init; }
    public required int RawStart { get; init; }
    public required int RawLength { get; init; }
    public required string Type { get; init; }
    public Guid Id { get; private set; }
    public Guid? Parent { get; private set; }
    public bool Sidechain { get; private set; }
    public bool IsActive { get; set; }
    public string? MessageId { get; private set; }
    public IReadOnlyList<string> Calls => _calls is null ? Array.Empty<string>() : _calls;
    public IReadOnlyList<string> Results => _results is null ? Array.Empty<string>() : _results;
    public int CallCount => _calls?.Count ?? 0;
    public int ResultCount => _results?.Count ?? 0;
    public bool Completed { get; private set; }
    public bool IsChain => Id != Guid.Empty && !Sidechain;
    public bool IsBoundary => Type == "system";
    public bool IsSummary { get; private set; }
    public bool IsNotification { get; private set; }
    public string? NotificationContent { get; private set; }
    public Guid? ForkedFromSessionId { get; private set; }
    public Guid? ForkedFromMessageUuid { get; private set; }
    public Guid? LogicalParentUuid { get; private set; }
    public bool IsManualCompactTrigger { get; private set; }
    public bool IsSyntheticCompactReply { get; private set; }
    public bool HasBackgroundTaskId { get; private set; }
    public UserContentKind UserContentKind { get; private set; }
    public string? CustomTitle { get; private set; }
    public Guid LeafUuid { get; private set; }
    public string? LastPrompt { get; private set; }
    public bool IsDequeue { get; private set; }
    public bool HasQueueContent { get; private set; }
    public string? QueueContent { get; private set; }

    internal string? CachedTimestamp => _timestamp;
    internal int TimestampSliceStart { get; private set; }
    internal int TimestampSliceLength { get; private set; } = -1;

    internal void SetCachedTimestamp(string timestamp) => _timestamp = timestamp;

    public static string? Text(JsonNode? node, string key) =>
        node?[key] is JsonValue value && value.TryGetValue<string>(out var s) ? s : null;

    public static Guid Uuid(JsonNode? node)
    {
        if (node is not JsonValue value || !value.TryGetValue<string>(out var id) ||
            !Guid.TryParseExact(id, "D", out var result) || result == Guid.Empty)
            throw new JsonException();
        return result;
    }

    internal static Guid Uuid(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.String || !element.TryGetGuid(out var result) || result == Guid.Empty)
            throw new JsonException();
        return result;
    }

    private static bool IsNonWhitespaceString(JsonElement element)
    {
        if (element.ValueKind != JsonValueKind.String)
            return false;
        var raw = JsonMarshal.GetRawUtf8Value(element);
        if (raw.Length <= 2)
            return false;
        var inner = raw.Slice(1, raw.Length - 2);
        for (int i = 0; i < inner.Length; i++)
        {
            byte b = inner[i];
            if (b == (byte)'\\' || b >= 0x80)
                return !string.IsNullOrWhiteSpace(element.GetString());
            if (b > (byte)' ')
                return true;
        }
        return false;
    }

    private static void RequireNonWhitespace(JsonElement obj, ReadOnlySpan<byte> propertyName)
    {
        if (!obj.TryGetProperty(propertyName, out var prop) || !IsNonWhitespaceString(prop))
            throw new JsonException();
    }

    private static string RequiredString(JsonElement obj, ReadOnlySpan<byte> propertyName)
    {
        if (!obj.TryGetProperty(propertyName, out var prop) || prop.ValueKind != JsonValueKind.String)
            throw new JsonException();
        var s = prop.GetString()!;
        if (string.IsNullOrWhiteSpace(s))
            throw new JsonException();
        return s;
    }

    private static bool StartsWithAscii(JsonElement element, ReadOnlySpan<byte> prefixUtf8, string prefixStr)
    {
        if (element.ValueKind != JsonValueKind.String)
            return false;
        var raw = JsonMarshal.GetRawUtf8Value(element);
        if (raw.Length < 2)
            return false;
        var inner = raw.Slice(1, raw.Length - 2);
        if (inner.StartsWith(prefixUtf8))
            return true;
        int checkLen = Math.Min(inner.Length, prefixUtf8.Length);
        if (inner.Slice(0, checkLen).IndexOf((byte)'\\') < 0)
            return false;
        return element.GetString()!.StartsWith(prefixStr, StringComparison.Ordinal);
    }

    private static string? MatchKnownType(JsonElement typeProp)
    {
        if (typeProp.ValueEquals("user"u8)) return "user";
        if (typeProp.ValueEquals("assistant"u8)) return "assistant";
        if (typeProp.ValueEquals("system"u8)) return "system";
        if (typeProp.ValueEquals("attachment"u8)) return "attachment";
        if (typeProp.ValueEquals("custom-title"u8)) return "custom-title";
        if (typeProp.ValueEquals("queue-operation"u8)) return "queue-operation";
        if (typeProp.ValueEquals("last-prompt"u8)) return "last-prompt";
        return null;
    }

    public static ClaudeRow Parse(
        JsonElement root,
        int index,
        int rawStart,
        int rawLength,
        Guid session,
        IReadOnlySet<string> versions,
        ref string? cachedVersion)
    {
        if (root.ValueKind != JsonValueKind.Object)
            throw new JsonException();

        if (!root.TryGetProperty("type"u8, out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
            throw new JsonException();

        string? knownType = MatchKnownType(typeProp);
        if (knownType is null && !IsNonWhitespaceString(typeProp))
            throw new JsonException();

        if (!root.TryGetProperty("sessionId"u8, out var sessionProp))
            throw new JsonException();
        Require(Uuid(sessionProp) == session, FallbackReason.ForeignSessionInTail);

        bool hasVersion = root.TryGetProperty("version"u8, out var versionProp);
        if (hasVersion || knownType is "user" or "assistant" or "system")
        {
            if (!hasVersion || versionProp.ValueKind != JsonValueKind.String)
                throw new JsonException();
            if (cachedVersion is null || !versionProp.ValueEquals(cachedVersion))
            {
                var ver = versionProp.GetString()!;
                if (string.IsNullOrWhiteSpace(ver))
                    throw new JsonException();
                Require(versions.Contains(ver), FallbackReason.UnverifiedCliVersion);
                cachedVersion = ver;
            }
        }

        Require(knownType is not null);
        var row = new ClaudeRow
        {
            Index = index,
            RawStart = rawStart,
            RawLength = rawLength,
            Type = knownType!
        };

        if (knownType is "custom-title" or "queue-operation" or "last-prompt")
        {
            Require(!root.TryGetProperty("uuid"u8, out _)
                && !root.TryGetProperty("parentUuid"u8, out _)
                && !root.TryGetProperty("message"u8, out _)
                && !root.TryGetProperty("forkedFrom"u8, out _)
                && !root.TryGetProperty("attachment"u8, out _));
            switch (knownType)
            {
                case "custom-title":
                    row.CustomTitle = RequiredString(root, "customTitle"u8);
                    if (root.TryGetProperty("timestamp"u8, out var ctTs) && ctTs.ValueKind == JsonValueKind.String)
                        row._timestamp = ctTs.GetString();
                    break;
                case "last-prompt":
                    if (!root.TryGetProperty("leafUuid"u8, out var leafProp))
                        throw new JsonException();
                    row.LeafUuid = Uuid(leafProp);
                    if (root.TryGetProperty("lastPrompt"u8, out var lpProp))
                    {
                        Require(lpProp.ValueKind == JsonValueKind.String);
                        row.LastPrompt = lpProp.GetString();
                    }
                    if (root.TryGetProperty("timestamp"u8, out var lpTs) && lpTs.ValueKind == JsonValueKind.String)
                        row._timestamp = lpTs.GetString();
                    break;
                default:
                    if (!root.TryGetProperty("operation"u8, out var opProp) || opProp.ValueKind != JsonValueKind.String)
                        throw new JsonException();
                    bool isDequeue = opProp.ValueEquals("dequeue"u8);
                    Require(isDequeue || opProp.ValueEquals("enqueue"u8));
                    row.IsDequeue = isDequeue;
                    if (root.TryGetProperty("content"u8, out var qContentProp))
                    {
                        Require(qContentProp.ValueKind == JsonValueKind.String);
                        row.HasQueueContent = true;
                        row.QueueContent = qContentProp.GetString();
                    }
                    row._timestamp = CheckTimestamp(root);
                    break;
            }
            return row;
        }

        row._timestamp = CheckTimestamp(root);
        if (!root.TryGetProperty("isSidechain"u8, out var sidechainProp) ||
            sidechainProp.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new JsonException();
        row.Sidechain = sidechainProp.ValueKind == JsonValueKind.True;

        Require(root.TryGetProperty("parentUuid"u8, out var parentProp));
        row.Parent = parentProp.ValueKind == JsonValueKind.Null ? null : Uuid(parentProp);

        // Evaluate IsNotification before checking uuid (task notifications may omit uuid).
        bool hasUuid = root.TryGetProperty("uuid"u8, out var uuidProp);
        if (knownType == "user" &&
            root.TryGetProperty("queueTranscriptOnly"u8, out var qtoProp) &&
            qtoProp.ValueKind != JsonValueKind.Null)
        {
            if (qtoProp.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw new JsonException();
            if (qtoProp.ValueKind == JsonValueKind.True &&
                root.TryGetProperty("promptSource"u8, out var psProp) &&
                psProp.ValueKind == JsonValueKind.String &&
                psProp.ValueEquals("system"u8) &&
                root.TryGetProperty("origin"u8, out var originProp) &&
                originProp.ValueKind != JsonValueKind.Null)
            {
                if (originProp.ValueKind != JsonValueKind.Object)
                    throw new JsonException();
                if (originProp.TryGetProperty("kind"u8, out var kindProp) &&
                    kindProp.ValueKind == JsonValueKind.String &&
                    kindProp.ValueEquals("task-notification"u8) &&
                    root.TryGetProperty("message"u8, out var nMsgProp) &&
                    nMsgProp.ValueKind == JsonValueKind.Object &&
                    nMsgProp.TryGetProperty("content"u8, out var nContentProp) &&
                    StartsWithAscii(nContentProp, "<task-notification>"u8, TaskNotificationPrefix))
                {
                    row.IsNotification = true;
                    row.NotificationContent = nContentProp.GetString();
                }
            }
        }

        if (hasUuid || !row.IsNotification)
        {
            if (!hasUuid)
                throw new JsonException();
            row.Id = Uuid(uuidProp);
        }

        if (root.TryGetProperty("forkedFrom"u8, out var forkedFromProp))
        {
            if (forkedFromProp.ValueKind != JsonValueKind.Object)
                throw new JsonException();
            if (!forkedFromProp.TryGetProperty("messageUuid"u8, out var fmProp))
                throw new JsonException();
            row.ForkedFromMessageUuid = Uuid(fmProp);
            if (!forkedFromProp.TryGetProperty("sessionId"u8, out var fsProp))
                throw new JsonException();
            row.ForkedFromSessionId = Uuid(fsProp);
        }
        if (root.TryGetProperty("logicalParentUuid"u8, out var lpUuidProp))
            row.LogicalParentUuid = Uuid(lpUuidProp);
        if (root.TryGetProperty("sourceToolAssistantUUID"u8, out var srcToolProp))
            Uuid(srcToolProp);

        if (root.TryGetProperty("isCompactSummary"u8, out var summaryProp))
        {
            Require(knownType == "user" && summaryProp.ValueKind is JsonValueKind.True or JsonValueKind.False);
            row.IsSummary = summaryProp.ValueKind == JsonValueKind.True;
        }
        Require(!root.TryGetProperty("attachment"u8, out var attachProp) || knownType == "attachment");
        Require(!root.TryGetProperty("message"u8, out var msgProp) || knownType is "user" or "assistant");

        switch (knownType)
        {
            case "system":
                Require(root.TryGetProperty("subtype"u8, out var subtypeProp) &&
                    subtypeProp.ValueKind == JsonValueKind.String &&
                    subtypeProp.ValueEquals("compact_boundary"u8) &&
                    row.Parent == null);
                Require(root.TryGetProperty("compactMetadata"u8, out var metaProp) &&
                    metaProp.ValueKind == JsonValueKind.Object);
                Require(metaProp.TryGetProperty("trigger"u8, out var triggerProp) &&
                    triggerProp.ValueKind == JsonValueKind.String &&
                    (triggerProp.ValueEquals("manual"u8) || triggerProp.ValueEquals("auto"u8)));
                row.IsManualCompactTrigger = triggerProp.ValueEquals("manual"u8);
                Require(metaProp.TryGetProperty("preTokens"u8, out var preTokensProp) &&
                    preTokensProp.ValueKind == JsonValueKind.Number &&
                    preTokensProp.TryGetInt64(out var preTokens) && preTokens >= 0);
                break;
            case "attachment":
                Require(attachProp.ValueKind == JsonValueKind.Object);
                Require(attachProp.TryGetProperty("type"u8, out var attachTypeProp) &&
                    attachTypeProp.ValueKind == JsonValueKind.String &&
                    attachTypeProp.ValueEquals("queued_command"u8));
                RequireNonWhitespace(attachProp, "prompt"u8);
                break;
            default:
                row.ReadMessage(root, msgProp);
                break;
        }
        return row;
    }

    private static string CheckTimestamp(JsonElement root)
    {
        Require(root.TryGetProperty("timestamp"u8, out var prop) && prop.ValueKind == JsonValueKind.String);
        var text = prop.GetString()!;
        if (prop.TryGetDateTimeOffset(out _))
            return text;
        Require(DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out _));
        return text;
    }

    private void ReadMessage(JsonElement root, JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object)
            throw new JsonException();
        bool isAssistant = Type == "assistant";
        if (!message.TryGetProperty("role"u8, out var roleProp) || roleProp.ValueKind != JsonValueKind.String)
            throw new JsonException();
        Require(roleProp.ValueEquals(isAssistant ? "assistant"u8 : "user"u8));

        bool syntheticCandidate = false;
        if (isAssistant)
        {
            MessageId = RequiredString(message, "id"u8);
            if (!message.TryGetProperty("model"u8, out var modelProp) || !IsNonWhitespaceString(modelProp))
                throw new JsonException();
            if (!message.TryGetProperty("type"u8, out var msgTypeProp) || msgTypeProp.ValueKind != JsonValueKind.String)
                throw new JsonException();
            Require(msgTypeProp.ValueEquals("message"u8));
            Require(message.TryGetProperty("stop_reason"u8, out var stopProp));

            if (stopProp.ValueKind == JsonValueKind.Null)
            {
                Completed = false;
            }
            else if (stopProp.ValueKind == JsonValueKind.String)
            {
                if (stopProp.ValueEquals("end_turn"u8) || stopProp.ValueEquals("max_tokens"u8) || stopProp.ValueEquals("refusal"u8))
                {
                    Completed = true;
                }
                else if (stopProp.ValueEquals("stop_sequence"u8))
                {
                    Completed = true;
                    syntheticCandidate = modelProp.ValueEquals("<synthetic>"u8);
                }
                else if (stopProp.ValueEquals("tool_use"u8))
                {
                    Completed = false;
                }
                else
                {
                    Require(false);
                }
            }
            else
            {
                Require(false);
            }
        }

        bool hasContent = message.TryGetProperty("content"u8, out var contentProp);
        if (hasContent && contentProp.ValueKind == JsonValueKind.Array && contentProp.GetArrayLength() > 0)
        {
            int blockCount = 0;
            bool singleSyntheticText = false;
            foreach (var block in contentProp.EnumerateArray())
            {
                blockCount++;
                if (block.ValueKind != JsonValueKind.Object)
                    throw new JsonException();
                if (!block.TryGetProperty("type"u8, out var blockTypeProp) || blockTypeProp.ValueKind != JsonValueKind.String)
                    throw new JsonException();

                if (isAssistant && blockTypeProp.ValueEquals("tool_use"u8))
                {
                    (_calls ??= new List<string>(2)).Add(RequiredString(block, "id"u8));
                    RequireNonWhitespace(block, "name"u8);
                    Require(block.TryGetProperty("input"u8, out var inputProp) && inputProp.ValueKind == JsonValueKind.Object);
                }
                else if (!isAssistant && blockTypeProp.ValueEquals("tool_result"u8))
                {
                    (_results ??= new List<string>(2)).Add(RequiredString(block, "tool_use_id"u8));
                    Require(block.TryGetProperty("content"u8, out var rcProp));
                    if (rcProp.ValueKind != JsonValueKind.String)
                    {
                        Require(rcProp.ValueKind == JsonValueKind.Array);
                        foreach (var nestedItem in rcProp.EnumerateArray())
                        {
                            if (nestedItem.ValueKind != JsonValueKind.Object ||
                                !nestedItem.TryGetProperty("type"u8, out var ntProp) ||
                                ntProp.ValueKind != JsonValueKind.String ||
                                !ntProp.ValueEquals("text"u8) ||
                                !nestedItem.TryGetProperty("text"u8, out var nTextProp) ||
                                nTextProp.ValueKind != JsonValueKind.String)
                                Require(false);
                        }
                    }
                    Completed = true;
                }
                else if (blockTypeProp.ValueEquals("text"u8))
                {
                    Require(block.TryGetProperty("text"u8, out var textProp) && textProp.ValueKind == JsonValueKind.String);
                    if (syntheticCandidate && blockCount == 1 && textProp.ValueEquals("No response requested."u8))
                        singleSyntheticText = true;
                }
                else if (isAssistant && blockTypeProp.ValueEquals("thinking"u8))
                {
                    RequireNonWhitespace(block, "thinking"u8);
                    RequireNonWhitespace(block, "signature"u8);
                }
                else
                {
                    throw new JsonException();
                }

                if (syntheticCandidate && blockCount == 1 && !singleSyntheticText &&
                    block.TryGetProperty("text"u8, out var extraTextProp) &&
                    extraTextProp.ValueKind == JsonValueKind.String &&
                    extraTextProp.ValueEquals("No response requested."u8))
                {
                    singleSyntheticText = true;
                }
            }

            if (syntheticCandidate && blockCount == 1 && singleSyntheticText)
                IsSyntheticCompactReply = true;

            Require(!IsSummary);
        }
        else
        {
            Require(!isAssistant && hasContent && contentProp.ValueKind == JsonValueKind.String);
            Require(!IsSummary || IsNonWhitespaceString(contentProp));

            if (StartsWithAscii(contentProp, "<command-name>/compact</command-name>"u8, CompactCommandPrefix))
            {
                bool isLocal = root.TryGetProperty("rowSource"u8, out var rsProp) &&
                    rsProp.ValueKind == JsonValueKind.String &&
                    rsProp.ValueEquals("local"u8);
                UserContentKind = isLocal ? UserContentKind.CompactCommandLocal : UserContentKind.CompactCommandNonLocal;
            }
            else if (StartsWithAscii(contentProp, "<local-command-caveat>"u8, LocalCommandCaveatPrefix))
            {
                UserContentKind = UserContentKind.LocalCommandCaveat;
            }
            else if (StartsWithAscii(contentProp, "<local-command-stdout>"u8, LocalCommandStdoutPrefix))
            {
                UserContentKind = UserContentKind.LocalCommandStdout;
            }
        }

        if (root.TryGetProperty("toolUseResult"u8, out var turProp))
        {
            Require(ResultCount != 0 && turProp.ValueKind == JsonValueKind.Object);
            if (turProp.TryGetProperty("backgroundTaskId"u8, out var bgProp))
            {
                if (!IsNonWhitespaceString(bgProp))
                    throw new JsonException();
                HasBackgroundTaskId = true;
            }
        }
    }
}
