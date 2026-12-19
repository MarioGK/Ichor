using System.Buffers;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Text;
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

internal enum UserContentKind : byte
{
    Other,
    CompactCommandLocal,
    CompactCommandNonLocal,
    LocalCommandCaveat,
    LocalCommandStdout
}

// The supported schema is intentionally narrow. Metadata has no uuid or version in F05.
// Only a written-back system task notification may omit the uuid of a message.
internal sealed class ClaudeRow
{
    private const string CompactCommandPrefix = "<command-name>/compact</command-name>";
    private const string TaskNotificationPrefix = "<task-notification>";
    private const string LocalCommandCaveatPrefix = "<local-command-caveat>";
    private const string LocalCommandStdoutPrefix = "<local-command-stdout>";

    private List<string>? _calls;
    private List<string>? _results;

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

    [InlineArray(64)]
    private struct KeySliceStorage
    {
        private long _element0;
    }

    private ref struct DuplicateKeyStack
    {
        private KeySliceStorage _storage;
        public int Count;

        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        public bool TryAdd(int frameStart, ref Utf8JsonReader reader, ReadOnlySpan<byte> lineUtf8)
        {
            if (reader.ValueIsEscaped || Count >= 64)
                return false;
            int offset = (int)reader.TokenStartIndex + 1;
            int length = reader.ValueSpan.Length;
            var name = reader.ValueSpan;
            for (int i = frameStart; i < Count; i++)
            {
                long packed = _storage[i];
                int existingLen = (int)(packed & 0xFFFFFFFF);
                if (existingLen != length)
                    continue;
                int existingOff = (int)((ulong)packed >> 32);
                if (lineUtf8.Slice(existingOff, existingLen).SequenceEqual(name))
                    return false;
            }
            _storage[Count++] = ((long)offset << 32) | (uint)length;
            return true;
        }
    }

    private static bool SkipValueCheckingDuplicates(ref Utf8JsonReader reader, ReadOnlySpan<byte> lineUtf8, ref DuplicateKeyStack keys)
    {
        switch (reader.TokenType)
        {
            case JsonTokenType.StartObject:
            {
                int frameStart = keys.Count;
                while (reader.Read())
                {
                    if (reader.TokenType == JsonTokenType.EndObject)
                    {
                        keys.Count = frameStart;
                        return true;
                    }
                    if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(frameStart, ref reader, lineUtf8))
                        return false;
                    if (!reader.Read() || !SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                        return false;
                }
                return false;
            }
            case JsonTokenType.StartArray:
            {
                while (reader.Read())
                {
                    if (reader.TokenType == JsonTokenType.EndArray)
                        return true;
                    if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                        return false;
                }
                return false;
            }
            default:
                return true;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool IsNonWhitespaceUtf8(ref Utf8JsonReader reader)
    {
        if (reader.TokenType != JsonTokenType.String)
            return false;
        if (reader.ValueIsEscaped)
            return !string.IsNullOrWhiteSpace(reader.GetString());
        var span = reader.ValueSpan;
        for (int i = 0; i < span.Length; i++)
        {
            byte b = span[i];
            if (b >= 0x80)
                return !string.IsNullOrWhiteSpace(reader.GetString());
            if (b > (byte)' ')
                return true;
        }
        return false;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private static bool StartsWithUtf8(ref Utf8JsonReader reader, ReadOnlySpan<byte> prefixUtf8, string prefixStr)
    {
        if (reader.TokenType != JsonTokenType.String)
            return false;
        if (!reader.ValueIsEscaped)
            return reader.ValueSpan.StartsWith(prefixUtf8);
        return reader.GetString()!.StartsWith(prefixStr, StringComparison.Ordinal);
    }

    /// <summary>
    /// Single-pass Utf8JsonReader fast path for standard valid "user" and "assistant" rows.
    /// Returns null for metadata/special rows, notifications, non-standard key orders, escaped keys,
    /// or any invalid input so the JsonDocument fallback produces exact canonical validation and errors.
    /// </summary>
    public static ClaudeRow? TryParseFast(
        ReadOnlySpan<byte> lineUtf8,
        int index,
        int rawStart,
        int rawLength,
        Guid session,
        IReadOnlySet<string> versions,
        ref string? cachedVersion)
    {
        try
        {
            var reader = new Utf8JsonReader(lineUtf8, isFinalBlock: true, state: default);
            if (!reader.Read() || reader.TokenType != JsonTokenType.StartObject)
                return null;

            var keys = default(DuplicateKeyStack);
            int rootFrame = 0;
            bool closedRoot = false;

            string? rowType = null;
            bool hasSession = false;
            bool hasVersion = false;
            bool hasTimestamp = false;
            bool hasSidechain = false;
            bool sidechain = false;
            bool hasParent = false;
            Guid? parent = null;
            bool hasUuid = false;
            Guid id = Guid.Empty;
            Guid? forkedFromSessionId = null;
            Guid? forkedFromMessageUuid = null;
            Guid? logicalParentUuid = null;
            bool hasCompactSummary = false;
            bool isSummary = false;
            bool hasMessage = false;
            bool hasToolUseResult = false;
            bool hasBackgroundTaskId = false;
            bool rowSourceIsLocal = false;

            // Message state
            string? messageId = null;
            bool completed = false;
            bool isSyntheticCompactReply = false;
            bool contentWasString = false;
            bool contentWasNonWhitespace = false;
            bool contentIsCompactCmd = false;
            UserContentKind userContentKind = UserContentKind.Other;
            List<string>? calls = null;
            List<string>? results = null;

            while (reader.Read())
            {
                if (reader.TokenType == JsonTokenType.EndObject)
                {
                    closedRoot = true;
                    break;
                }
                if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(rootFrame, ref reader, lineUtf8))
                    return null;

                var propName = reader.ValueSpan;
                if (!reader.Read())
                    return null;

                switch (propName.Length)
                {
                    case 4 when propName.SequenceEqual("type"u8):
                        if (reader.TokenType != JsonTokenType.String)
                            return null;
                        if (reader.ValueTextEquals("user"u8))
                            rowType = "user";
                        else if (reader.ValueTextEquals("assistant"u8))
                            rowType = "assistant";
                        else
                            return null;
                        break;

                    case 4 when propName.SequenceEqual("uuid"u8):
                        if (reader.TokenType != JsonTokenType.String || !reader.TryGetGuid(out id) || id == Guid.Empty)
                            return null;
                        hasUuid = true;
                        break;

                    case 7 when propName.SequenceEqual("version"u8):
                        if (reader.TokenType != JsonTokenType.String)
                            return null;
                        if (cachedVersion is null || !reader.ValueTextEquals(cachedVersion))
                        {
                            var ver = reader.GetString();
                            if (string.IsNullOrWhiteSpace(ver) || !versions.Contains(ver))
                                return null;
                            cachedVersion = ver;
                        }
                        hasVersion = true;
                        break;

                    case 7 when propName.SequenceEqual("message"u8):
                        if (rowType is null || reader.TokenType != JsonTokenType.StartObject)
                            return null;
                        if (!TryReadMessageFast(
                            ref reader, lineUtf8, ref keys, rowType == "assistant",
                            out messageId, out completed, out isSyntheticCompactReply,
                            out contentWasString, out contentWasNonWhitespace,
                            out contentIsCompactCmd, out userContentKind,
                            out calls, out results))
                            return null;
                        hasMessage = true;
                        break;

                    case 9 when propName.SequenceEqual("sessionId"u8):
                        if (reader.TokenType != JsonTokenType.String || !reader.TryGetGuid(out var sid) || sid != session || sid == Guid.Empty)
                            return null;
                        hasSession = true;
                        break;

                    case 9 when propName.SequenceEqual("timestamp"u8):
                        if (reader.TokenType != JsonTokenType.String || !reader.TryGetDateTimeOffset(out _))
                            return null;
                        hasTimestamp = true;
                        break;

                    case 9 when propName.SequenceEqual("rowSource"u8):
                        if (reader.TokenType == JsonTokenType.String && reader.ValueTextEquals("local"u8))
                            rowSourceIsLocal = true;
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return null;
                        break;

                    case 10 when propName.SequenceEqual("parentUuid"u8):
                        if (reader.TokenType == JsonTokenType.Null)
                            parent = null;
                        else if (reader.TokenType == JsonTokenType.String && reader.TryGetGuid(out var pid) && pid != Guid.Empty)
                            parent = pid;
                        else
                            return null;
                        hasParent = true;
                        break;

                    case 10 when propName.SequenceEqual("forkedFrom"u8):
                        if (!TryReadForkedFromFast(ref reader, lineUtf8, ref keys, out var ffSession, out var ffMsg))
                            return null;
                        forkedFromSessionId = ffSession;
                        forkedFromMessageUuid = ffMsg;
                        break;

                    case 10 when propName.SequenceEqual("attachment"u8):
                        return null;

                    case 11 when propName.SequenceEqual("isSidechain"u8):
                        if (reader.TokenType == JsonTokenType.True)
                            sidechain = true;
                        else if (reader.TokenType == JsonTokenType.False)
                            sidechain = false;
                        else
                            return null;
                        hasSidechain = true;
                        break;

                    case 13 when propName.SequenceEqual("toolUseResult"u8):
                        if (!TryReadToolUseResultFast(ref reader, lineUtf8, ref keys, out hasBackgroundTaskId))
                            return null;
                        hasToolUseResult = true;
                        break;

                    case 16 when propName.SequenceEqual("isCompactSummary"u8):
                        if (reader.TokenType == JsonTokenType.True)
                            isSummary = true;
                        else if (reader.TokenType == JsonTokenType.False)
                            isSummary = false;
                        else
                            return null;
                        hasCompactSummary = true;
                        break;

                    case 17 when propName.SequenceEqual("logicalParentUuid"u8):
                        if (reader.TokenType != JsonTokenType.String || !reader.TryGetGuid(out var lpid) || lpid == Guid.Empty)
                            return null;
                        logicalParentUuid = lpid;
                        break;

                    case 19 when propName.SequenceEqual("queueTranscriptOnly"u8):
                        return null;

                    case 23 when propName.SequenceEqual("sourceToolAssistantUUID"u8):
                        if (reader.TokenType != JsonTokenType.String || !reader.TryGetGuid(out var stid) || stid == Guid.Empty)
                            return null;
                        break;

                    default:
                        if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return null;
                        break;
                }
            }

            // Must have closed the root object and reached end of input with no trailing tokens.
            if (!closedRoot || reader.Read())
                return null;

            if (rowType is null || !hasSession || !hasVersion || !hasTimestamp || !hasSidechain || !hasParent || !hasUuid || !hasMessage)
                return null;

            if (hasCompactSummary && rowType != "user")
                return null;
            if (isSummary && (!contentWasString || !contentWasNonWhitespace))
                return null;
            if (hasToolUseResult && (results is null || results.Count == 0))
                return null;

            if (contentIsCompactCmd)
                userContentKind = rowSourceIsLocal ? UserContentKind.CompactCommandLocal : UserContentKind.CompactCommandNonLocal;

            return new ClaudeRow
            {
                Index = index,
                RawStart = rawStart,
                RawLength = rawLength,
                Type = rowType,
                Id = id,
                Parent = parent,
                Sidechain = sidechain,
                MessageId = messageId,
                _calls = calls,
                _results = results,
                Completed = completed,
                IsSummary = isSummary,
                ForkedFromSessionId = forkedFromSessionId,
                ForkedFromMessageUuid = forkedFromMessageUuid,
                LogicalParentUuid = logicalParentUuid,
                IsSyntheticCompactReply = isSyntheticCompactReply,
                HasBackgroundTaskId = hasBackgroundTaskId,
                UserContentKind = userContentKind
            };
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static bool TryReadForkedFromFast(
        ref Utf8JsonReader reader,
        ReadOnlySpan<byte> lineUtf8,
        ref DuplicateKeyStack keys,
        out Guid sessionId,
        out Guid messageUuid)
    {
        sessionId = Guid.Empty;
        messageUuid = Guid.Empty;
        if (reader.TokenType != JsonTokenType.StartObject)
            return false;

        int frameStart = keys.Count;
        bool hasSession = false, hasMsg = false;
        while (reader.Read())
        {
            if (reader.TokenType == JsonTokenType.EndObject)
            {
                keys.Count = frameStart;
                return hasSession && hasMsg;
            }
            if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(frameStart, ref reader, lineUtf8))
                return false;
            var name = reader.ValueSpan;
            if (!reader.Read())
                return false;
            if (name.SequenceEqual("messageUuid"u8))
            {
                if (reader.TokenType != JsonTokenType.String || !reader.TryGetGuid(out messageUuid) || messageUuid == Guid.Empty)
                    return false;
                hasMsg = true;
            }
            else if (name.SequenceEqual("sessionId"u8))
            {
                if (reader.TokenType != JsonTokenType.String || !reader.TryGetGuid(out sessionId) || sessionId == Guid.Empty)
                    return false;
                hasSession = true;
            }
            else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
            {
                return false;
            }
        }
        return false;
    }

    private static bool TryReadToolUseResultFast(
        ref Utf8JsonReader reader,
        ReadOnlySpan<byte> lineUtf8,
        ref DuplicateKeyStack keys,
        out bool hasBackgroundTaskId)
    {
        hasBackgroundTaskId = false;
        if (reader.TokenType != JsonTokenType.StartObject)
            return false;

        int frameStart = keys.Count;
        while (reader.Read())
        {
            if (reader.TokenType == JsonTokenType.EndObject)
            {
                keys.Count = frameStart;
                return true;
            }
            if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(frameStart, ref reader, lineUtf8))
                return false;
            var name = reader.ValueSpan;
            if (!reader.Read())
                return false;
            if (name.SequenceEqual("backgroundTaskId"u8))
            {
                if (!IsNonWhitespaceUtf8(ref reader))
                    return false;
                hasBackgroundTaskId = true;
            }
            else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
            {
                return false;
            }
        }
        return false;
    }

    private static bool TryReadMessageFast(
        ref Utf8JsonReader reader,
        ReadOnlySpan<byte> lineUtf8,
        ref DuplicateKeyStack keys,
        bool isAssistant,
        out string? messageId,
        out bool completed,
        out bool isSyntheticCompactReply,
        out bool contentWasString,
        out bool contentWasNonWhitespace,
        out bool contentIsCompactCmd,
        out UserContentKind userContentKind,
        out List<string>? calls,
        out List<string>? results)
    {
        messageId = null;
        completed = false;
        isSyntheticCompactReply = false;
        contentWasString = false;
        contentWasNonWhitespace = false;
        contentIsCompactCmd = false;
        userContentKind = UserContentKind.Other;
        calls = null;
        results = null;

        int frameStart = keys.Count;
        bool hasRole = false;
        bool hasModel = false;
        bool modelIsSynthetic = false;
        bool hasMsgType = false;
        bool hasStopReason = false;
        bool stopIsSequence = false;
        bool hasContent = false;
        int blockCount = 0;
        bool firstBlockNoResponse = false;

        while (reader.Read())
        {
            if (reader.TokenType == JsonTokenType.EndObject)
            {
                keys.Count = frameStart;
                if (!hasRole || !hasContent)
                    return false;
                if (isAssistant)
                {
                    if (messageId is null || !hasModel || !hasMsgType || !hasStopReason || blockCount == 0)
                        return false;
                    if (modelIsSynthetic && stopIsSequence && blockCount == 1 && firstBlockNoResponse)
                        isSyntheticCompactReply = true;
                }
                else
                {
                    if (blockCount == 0 && !contentWasString)
                        return false;
                }
                return true;
            }
            if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(frameStart, ref reader, lineUtf8))
                return false;

            var name = reader.ValueSpan;
            if (!reader.Read())
                return false;

            switch (name.Length)
            {
                case 2 when isAssistant && name.SequenceEqual("id"u8):
                    if (!IsNonWhitespaceUtf8(ref reader))
                        return false;
                    messageId = reader.GetString()!;
                    break;

                case 4 when name.SequenceEqual("role"u8):
                    if (reader.TokenType != JsonTokenType.String ||
                        !reader.ValueTextEquals(isAssistant ? "assistant"u8 : "user"u8))
                        return false;
                    hasRole = true;
                    break;

                case 4 when isAssistant && name.SequenceEqual("type"u8):
                    if (reader.TokenType != JsonTokenType.String || !reader.ValueTextEquals("message"u8))
                        return false;
                    hasMsgType = true;
                    break;

                case 5 when isAssistant && name.SequenceEqual("model"u8):
                    if (!IsNonWhitespaceUtf8(ref reader))
                        return false;
                    modelIsSynthetic = reader.ValueTextEquals("<synthetic>"u8);
                    hasModel = true;
                    break;

                case 7 when name.SequenceEqual("content"u8):
                    if (reader.TokenType == JsonTokenType.StartArray)
                    {
                        if (!TryReadContentBlocksFast(
                            ref reader, lineUtf8, ref keys, isAssistant,
                            ref calls, ref results, ref completed,
                            out blockCount, out firstBlockNoResponse))
                            return false;
                        if (blockCount == 0)
                            return false;
                    }
                    else if (!isAssistant && reader.TokenType == JsonTokenType.String)
                    {
                        contentWasString = true;
                        contentWasNonWhitespace = IsNonWhitespaceUtf8(ref reader);
                        if (StartsWithUtf8(ref reader, "<command-name>/compact</command-name>"u8, CompactCommandPrefix))
                            contentIsCompactCmd = true;
                        else if (StartsWithUtf8(ref reader, "<local-command-caveat>"u8, LocalCommandCaveatPrefix))
                            userContentKind = UserContentKind.LocalCommandCaveat;
                        else if (StartsWithUtf8(ref reader, "<local-command-stdout>"u8, LocalCommandStdoutPrefix))
                            userContentKind = UserContentKind.LocalCommandStdout;
                    }
                    else
                    {
                        return false;
                    }
                    hasContent = true;
                    break;

                case 11 when isAssistant && name.SequenceEqual("stop_reason"u8):
                    if (reader.TokenType == JsonTokenType.Null)
                    {
                        completed = false;
                    }
                    else if (reader.TokenType == JsonTokenType.String)
                    {
                        if (reader.ValueTextEquals("end_turn"u8) || reader.ValueTextEquals("max_tokens"u8) || reader.ValueTextEquals("refusal"u8))
                            completed = true;
                        else if (reader.ValueTextEquals("stop_sequence"u8))
                        {
                            completed = true;
                            stopIsSequence = true;
                        }
                        else if (reader.ValueTextEquals("tool_use"u8))
                            completed = false;
                        else
                            return false;
                    }
                    else
                    {
                        return false;
                    }
                    hasStopReason = true;
                    break;

                default:
                    if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                        return false;
                    break;
            }
        }
        return false;
    }

    private enum ContentBlockKind : byte
    {
        Unknown,
        ToolUse,
        ToolResult,
        Text,
        Thinking
    }

    private static bool TryReadContentBlocksFast(
        ref Utf8JsonReader reader,
        ReadOnlySpan<byte> lineUtf8,
        ref DuplicateKeyStack keys,
        bool isAssistant,
        ref List<string>? calls,
        ref List<string>? results,
        ref bool completed,
        out int blockCount,
        out bool firstBlockNoResponse)
    {
        blockCount = 0;
        firstBlockNoResponse = false;

        while (reader.Read())
        {
            if (reader.TokenType == JsonTokenType.EndArray)
                return true;
            if (reader.TokenType != JsonTokenType.StartObject)
                return false;

            blockCount++;
            int blockFrame = keys.Count;
            var kind = ContentBlockKind.Unknown;
            string? callId = null;
            string? toolUseId = null;
            bool nameValid = false;
            bool inputIsObject = false;
            bool resultContentValid = false;
            bool textIsString = false;
            bool textNoResponse = false;
            bool thinkingValid = false;
            bool signatureValid = false;

            while (reader.Read())
            {
                if (reader.TokenType == JsonTokenType.EndObject)
                {
                    keys.Count = blockFrame;
                    break;
                }
                if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(blockFrame, ref reader, lineUtf8))
                    return false;
                var bProp = reader.ValueSpan;
                if (!reader.Read())
                    return false;

                switch (bProp.Length)
                {
                    case 2 when bProp.SequenceEqual("id"u8):
                        if (IsNonWhitespaceUtf8(ref reader))
                            callId = reader.GetString()!;
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 4 when bProp.SequenceEqual("type"u8):
                        if (reader.TokenType != JsonTokenType.String)
                            return false;
                        if (reader.ValueTextEquals("text"u8))
                            kind = ContentBlockKind.Text;
                        else if (isAssistant && reader.ValueTextEquals("tool_use"u8))
                            kind = ContentBlockKind.ToolUse;
                        else if (!isAssistant && reader.ValueTextEquals("tool_result"u8))
                            kind = ContentBlockKind.ToolResult;
                        else if (isAssistant && reader.ValueTextEquals("thinking"u8))
                            kind = ContentBlockKind.Thinking;
                        else
                            return false;
                        break;

                    case 4 when bProp.SequenceEqual("name"u8):
                        if (IsNonWhitespaceUtf8(ref reader))
                            nameValid = true;
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 4 when bProp.SequenceEqual("text"u8):
                        if (reader.TokenType == JsonTokenType.String)
                        {
                            textIsString = true;
                            if (blockCount == 1 && reader.ValueTextEquals("No response requested."u8))
                                textNoResponse = true;
                        }
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 5 when bProp.SequenceEqual("input"u8):
                        if (reader.TokenType == JsonTokenType.StartObject)
                        {
                            if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                                return false;
                            inputIsObject = true;
                        }
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 7 when bProp.SequenceEqual("content"u8):
                        if (reader.TokenType == JsonTokenType.String)
                        {
                            resultContentValid = true;
                        }
                        else if (reader.TokenType == JsonTokenType.StartArray)
                        {
                            if (!TryReadNestedToolResultContentFast(ref reader, lineUtf8, ref keys))
                                return false;
                            resultContentValid = true;
                        }
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 8 when bProp.SequenceEqual("thinking"u8):
                        if (IsNonWhitespaceUtf8(ref reader))
                            thinkingValid = true;
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 9 when bProp.SequenceEqual("signature"u8):
                        if (IsNonWhitespaceUtf8(ref reader))
                            signatureValid = true;
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    case 11 when bProp.SequenceEqual("tool_use_id"u8):
                        if (IsNonWhitespaceUtf8(ref reader))
                            toolUseId = reader.GetString()!;
                        else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;

                    default:
                        if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                            return false;
                        break;
                }
            }

            if (blockCount == 1 && textNoResponse)
                firstBlockNoResponse = true;

            switch (kind)
            {
                case ContentBlockKind.ToolUse:
                    if (callId is null || !nameValid || !inputIsObject)
                        return false;
                    (calls ??= new List<string>(2)).Add(callId);
                    break;
                case ContentBlockKind.ToolResult:
                    if (toolUseId is null || !resultContentValid)
                        return false;
                    (results ??= new List<string>(2)).Add(toolUseId);
                    completed = true;
                    break;
                case ContentBlockKind.Text:
                    if (!textIsString)
                        return false;
                    break;
                case ContentBlockKind.Thinking:
                    if (!thinkingValid || !signatureValid)
                        return false;
                    break;
                default:
                    return false;
            }
        }
        return false;
    }

    private static bool TryReadNestedToolResultContentFast(
        ref Utf8JsonReader reader,
        ReadOnlySpan<byte> lineUtf8,
        ref DuplicateKeyStack keys)
    {
        while (reader.Read())
        {
            if (reader.TokenType == JsonTokenType.EndArray)
                return true;
            if (reader.TokenType != JsonTokenType.StartObject)
                return false;

            int frameStart = keys.Count;
            bool hasTextType = false, hasText = false;
            while (reader.Read())
            {
                if (reader.TokenType == JsonTokenType.EndObject)
                {
                    keys.Count = frameStart;
                    break;
                }
                if (reader.TokenType != JsonTokenType.PropertyName || !keys.TryAdd(frameStart, ref reader, lineUtf8))
                    return false;
                var name = reader.ValueSpan;
                if (!reader.Read())
                    return false;
                if (name.SequenceEqual("type"u8))
                {
                    if (reader.TokenType != JsonTokenType.String || !reader.ValueTextEquals("text"u8))
                        return false;
                    hasTextType = true;
                }
                else if (name.SequenceEqual("text"u8))
                {
                    if (reader.TokenType != JsonTokenType.String)
                        return false;
                    hasText = true;
                }
                else if (!SkipValueCheckingDuplicates(ref reader, lineUtf8, ref keys))
                {
                    return false;
                }
            }
            if (!hasTextType || !hasText)
                return false;
        }
        return false;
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
                    CheckTimestamp(root);
                    break;
            }
            return row;
        }

        CheckTimestamp(root);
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

    private static void CheckTimestamp(JsonElement root)
    {
        Require(root.TryGetProperty("timestamp"u8, out var prop) && prop.ValueKind == JsonValueKind.String);
        if (prop.TryGetDateTimeOffset(out _))
            return;
        Require(DateTimeOffset.TryParse(prop.GetString(), CultureInfo.InvariantCulture, DateTimeStyles.None, out _));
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

internal sealed partial class ClaudeTranscript
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private static readonly JsonDocumentOptions ParseOptions = new() { AllowDuplicateProperties = false };

    private readonly string? _rawText;
    private readonly ReadOnlyMemory<byte> _rawUtf8;

    public List<ClaudeRow> Rows { get; }
    public List<ClaudeRow> Chain { get; }

    public ClaudeTranscript(string jsonl, Guid sessionId, IReadOnlySet<string> versions, bool live = false)
    {
        _rawText = jsonl;
        int initialCap = Math.Clamp(jsonl.Length / 512, 16, 4096);
        Rows = new List<ClaudeRow>(initialCap);
        var byId = new Dictionary<Guid, ClaudeRow>(initialCap);
        string? cachedVersion = null;
        ClaudeRow? lastChain = null;

        byte[] rented = ArrayPool<byte>.Shared.Rent(4096);
        try
        {
            int pos = 0;
            int lineIndex = 0;
            int totalLen = jsonl.Length;
            while (true)
            {
                int nl = jsonl.IndexOf('\n', pos);
                bool isLast = nl < 0;
                int lineLen = isLast ? totalLen - pos : nl - pos;
                if (isLast && lineLen == 0)
                    break;

                var lineSpan = jsonl.AsSpan(pos, lineLen);
                int maxBytes = StrictUtf8.GetMaxByteCount(lineLen);
                if (maxBytes > rented.Length)
                {
                    ArrayPool<byte>.Shared.Return(rented);
                    rented = ArrayPool<byte>.Shared.Rent(maxBytes);
                }
                int byteCount = StrictUtf8.GetBytes(lineSpan, rented);

                var row = ClaudeRow.TryParseFast(rented.AsSpan(0, byteCount), lineIndex, pos, lineLen,
                    sessionId, versions, ref cachedVersion);
                if (row is null)
                {
                    JsonDocument doc;
                    try
                    {
                        doc = JsonDocument.Parse(rented.AsMemory(0, byteCount), ParseOptions);
                    }
                    catch (JsonException) when (live && isLast && StartsWithBrace(lineSpan))
                    {
                        // Only a read-only preview may run ahead of the final newline.
                        break;
                    }

                    using (doc)
                    {
                        row = ClaudeRow.Parse(doc.RootElement, lineIndex, pos, lineLen, sessionId, versions, ref cachedVersion);
                    }
                }

                AddRow(row, byId, ref lastChain);

                if (isLast)
                    break;
                pos = nl + 1;
                lineIndex++;
            }
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }

        Chain = BuildChain(byId, lastChain);
    }

    public ClaudeTranscript(ReadOnlyMemory<byte> utf8Jsonl, Guid sessionId, IReadOnlySet<string> versions, bool live = false)
    {
        _rawUtf8 = utf8Jsonl;
        var span = utf8Jsonl.Span;
        var validatedSpan = live ? span[..(span.LastIndexOf((byte)'\n') + 1)] : span;
        Require(System.Text.Unicode.Utf8.IsValid(validatedSpan), FallbackReason.InvalidTranscript);
        int initialCap = Math.Clamp(span.Length / 512, 16, 4096);
        Rows = new List<ClaudeRow>(initialCap);
        var byId = new Dictionary<Guid, ClaudeRow>(initialCap);
        string? cachedVersion = null;
        ClaudeRow? lastChain = null;

        int pos = 0;
        int lineIndex = 0;
        int totalLen = span.Length;
        while (true)
        {
            int relNl = span.Slice(pos).IndexOf((byte)'\n');
            bool isLast = relNl < 0;
            int lineLen = isLast ? totalLen - pos : relNl;
            if (isLast && lineLen == 0)
                break;

            var lineMemory = utf8Jsonl.Slice(pos, lineLen);
            if (live && isLast && !System.Text.Unicode.Utf8.IsValid(lineMemory.Span))
            {
                // Match partial-JSON tolerance below: skip an unfinished live trailing object cut mid-character.
                Require(StartsWithBrace(lineMemory.Span), FallbackReason.InvalidTranscript);
                break;
            }
            var row = ClaudeRow.TryParseFast(lineMemory.Span, lineIndex, pos, lineLen,
                sessionId, versions, ref cachedVersion);
            if (row is null)
            {
                JsonDocument doc;
                try
                {
                    doc = JsonDocument.Parse(lineMemory, ParseOptions);
                }
                catch (JsonException) when (live && isLast && StartsWithBrace(lineMemory.Span))
                {
                    // Only a read-only preview may run ahead of the final newline.
                    break;
                }

                using (doc)
                {
                    row = ClaudeRow.Parse(doc.RootElement, lineIndex, pos, lineLen, sessionId, versions, ref cachedVersion);
                }
            }

            AddRow(row, byId, ref lastChain);

            if (isLast)
                break;
            pos += lineLen + 1;
            lineIndex++;
        }

        Chain = BuildChain(byId, lastChain);
    }

    private void AddRow(ClaudeRow row, Dictionary<Guid, ClaudeRow> byId, ref ClaudeRow? lastChain)
    {
        if (row.Parent is { } parent)
            Require(byId.TryGetValue(parent, out var previous) && (row.Sidechain || !previous.Sidechain));
        if (row.Id != Guid.Empty)
            Require(byId.TryAdd(row.Id, row));
        Rows.Add(row);
        if (row.IsChain)
            lastChain = row;
    }

    private static List<ClaudeRow> BuildChain(Dictionary<Guid, ClaudeRow> byId, ClaudeRow? lastChain)
    {
        var chain = new List<ClaudeRow>();
        // Parents must precede their children, so the walk cannot cycle.
        for (var row = lastChain; row != null;
             row = row.Parent is { } id ? byId[id] : null)
        {
            row.IsActive = true;
            chain.Add(row);
        }
        Require(chain.Count > 0);
        chain.Reverse();
        return chain;
    }

    private static bool StartsWithBrace(ReadOnlySpan<char> line)
    {
        var trimmed = line.TrimStart();
        return trimmed.Length > 0 && trimmed[0] == '{';
    }

    private static bool StartsWithBrace(ReadOnlySpan<byte> line)
    {
        int i = 0;
        while (i < line.Length)
        {
            byte b = line[i];
            if (b == (byte)'{')
                return true;
            if (b <= 0x20 && char.IsWhiteSpace((char)b))
            {
                i++;
                continue;
            }
            if (b >= 0x80 && Rune.DecodeFromUtf8(line.Slice(i), out var rune, out int consumed) == OperationStatus.Done &&
                Rune.IsWhiteSpace(rune))
            {
                i += consumed;
                continue;
            }
            return false;
        }
        return false;
    }

    internal JsonObject ParseRowObject(ClaudeRow row)
    {
        if (_rawText is not null)
            return JsonNode.Parse(_rawText.Substring(row.RawStart, row.RawLength), documentOptions: ParseOptions)!.AsObject();
        return JsonNode.Parse(_rawUtf8.Span.Slice(row.RawStart, row.RawLength), documentOptions: ParseOptions)!.AsObject();
    }

    internal string? GetTimestamp(ClaudeRow row)
    {
        if (_rawText is not null)
        {
            var slice = _rawText.AsSpan(row.RawStart, row.RawLength);
            int maxBytes = StrictUtf8.GetMaxByteCount(slice.Length);
            byte[] rented = ArrayPool<byte>.Shared.Rent(maxBytes);
            try
            {
                int byteCount = StrictUtf8.GetBytes(slice, rented);
                using var doc = JsonDocument.Parse(rented.AsMemory(0, byteCount), ParseOptions);
                return doc.RootElement.TryGetProperty("timestamp"u8, out var ts) && ts.ValueKind == JsonValueKind.String
                    ? ts.GetString()
                    : null;
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }
        else
        {
            using var doc = JsonDocument.Parse(_rawUtf8.Slice(row.RawStart, row.RawLength), ParseOptions);
            return doc.RootElement.TryGetProperty("timestamp"u8, out var ts) && ts.ValueKind == JsonValueKind.String
                ? ts.GetString()
                : null;
        }
    }

    public ClaudeRow CutPoint()
    {
        Dictionary<string, string?>? firstCallByMessage = null;
        HashSet<string>? parallel = null;
        bool hasOffChainCall = false;

        foreach (var row in Rows)
        {
            if (row.Sidechain || row.MessageId is null || row.CallCount == 0)
                continue;
            if (!row.IsActive && row.IsChain)
                hasOffChainCall = true;

            firstCallByMessage ??= new Dictionary<string, string?>(StringComparer.Ordinal);
            var calls = row.Calls;
            for (int i = 0; i < calls.Count; i++)
            {
                var callId = calls[i];
                if (!firstCallByMessage.TryGetValue(row.MessageId, out var first))
                {
                    firstCallByMessage.Add(row.MessageId, callId);
                }
                else if (first is null)
                {
                    parallel!.Add(callId);
                }
                else if (!string.Equals(first, callId, StringComparison.Ordinal))
                {
                    parallel ??= new HashSet<string>(StringComparer.Ordinal);
                    parallel.Add(first);
                    parallel.Add(callId);
                    firstCallByMessage[row.MessageId] = null;
                }
            }
        }

        HashSet<string>? messages = null;
        if (hasOffChainCall)
        {
            messages = new HashSet<string>(StringComparer.Ordinal);
            foreach (var r in Chain)
            {
                if (r.MessageId is not null)
                    messages.Add(r.MessageId);
            }
        }

        HashSet<string>? pending = null;
        HashSet<string>? seen = null;
        ClaudeRow? cut = null;
        foreach (var row in Rows)
        {
            if (row.IsBoundary || row.IsSummary)
                cut = null;
            if (!row.IsChain)
                continue;

            if (row.CallCount > 0 && row.MessageId is not null &&
                (row.IsActive || (messages is not null && messages.Contains(row.MessageId))))
            {
                pending ??= new HashSet<string>(StringComparer.Ordinal);
                seen ??= new HashSet<string>(StringComparer.Ordinal);
                var calls = row.Calls;
                for (int i = 0; i < calls.Count; i++)
                {
                    var id = calls[i];
                    Require(seen.Add(id));
                    pending.Add(id);
                }
            }

            if (row.ResultCount > 0 && pending is { Count: > 0 })
            {
                var results = row.Results;
                for (int i = 0; i < results.Count; i++)
                    pending.Remove(results[i]);
            }

            if (row.IsActive && (pending is null || pending.Count == 0) && row.Completed &&
                !OverlapsParallel(parallel, row))
            {
                cut = row;
            }
        }

        return cut ?? throw new TranscriptFailure(FallbackReason.NoCut);
    }

    private static bool OverlapsParallel(HashSet<string>? parallel, ClaudeRow row)
    {
        if (parallel is null || row.ResultCount == 0)
            return false;
        var results = row.Results;
        for (int i = 0; i < results.Count; i++)
        {
            if (parallel.Contains(results[i]))
                return true;
        }
        return false;
    }
}
