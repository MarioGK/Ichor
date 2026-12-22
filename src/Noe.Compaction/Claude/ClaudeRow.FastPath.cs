using System.Runtime.CompilerServices;
using System.Text.Json;

namespace Noe.Compaction.Claude;

internal sealed partial class ClaudeRow
{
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
            string? cachedTimestamp = null;
            int tsSliceStart = 0;
            int tsSliceLength = -1;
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
                        if (reader.ValueIsEscaped)
                        {
                            cachedTimestamp = reader.GetString();
                        }
                        else
                        {
                            tsSliceStart = (int)reader.TokenStartIndex + 1;
                            tsSliceLength = reader.ValueSpan.Length;
                        }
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
                _timestamp = cachedTimestamp,
                TimestampSliceStart = tsSliceStart,
                TimestampSliceLength = tsSliceLength,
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
}
