using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;
using ContractsTokenUsage = Noe.Contracts.Providers.TokenUsage;

namespace Noe.Providers.DirectApi;

internal static class DirectApiAnthropicParser
{
    public static async IAsyncEnumerable<ProviderEvent> ParseAsync(
        Stream stream,
        ModelRef model,
        DirectApiEventStamp stamp,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider,
        int maxSseLineChars,
        int maxSseFrameChars,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var state = new AnthropicStreamState();
        var events = new List<ProviderEvent>(4);

        using var reader = new Utf8SseFrameReader(stream, maxSseLineChars, maxSseFrameChars);
        while (true)
        {
            var (hasFrame, sizeError) = await reader.ReadNextFrameOrSizeErrorAsync(ct).ConfigureAwait(false);
            if (sizeError is not null)
            {
                transcript.Failed = true;
                yield return stamp.TurnFailed(ProviderFailureKind.Protocol, sizeError, retryable: false);
                yield break;
            }

            if (!hasFrame)
            {
                break;
            }

            var data = reader.CurrentData;
            var fast = TryFastParseContentBlockDelta(
                data.Span,
                reader.EventName,
                transcript,
                stamp,
                state.Blocks,
                out var fastEvent);

            if (fast == SseFastPathOutcome.EmptyOrWhitespace)
            {
                continue;
            }

            if (fast == SseFastPathOutcome.Handled)
            {
                if (fastEvent is not null)
                {
                    yield return fastEvent;
                }

                continue;
            }

            if (fast == SseFastPathOutcome.Malformed)
            {
                transcript.Failed = true;
                yield return stamp.TurnFailed(
                    ProviderFailureKind.Protocol,
                    "Malformed JSON in Anthropic Messages SSE frame.",
                    retryable: false);
                yield break;
            }

            events.Clear();
            var shouldStop = ProcessFallbackFrame(
                data,
                reader.EventName,
                model,
                stamp,
                transcript,
                contextWindowTokens,
                pricing,
                timeProvider,
                state,
                events);

            for (var i = 0; i < events.Count; i++)
            {
                yield return events[i];
            }

            if (shouldStop)
            {
                yield break;
            }
        }

        if (!state.Completed && !transcript.Failed)
        {
            transcript.Failed = true;
            yield return stamp.TurnFailed(
                ProviderFailureKind.Transport,
                "Stream ended prematurely.",
                retryable: true);
        }
    }

    private static SseFastPathOutcome TryFastParseContentBlockDelta(
        ReadOnlySpan<byte> utf8,
        string? sseEventName,
        DirectApiTurnTranscript transcript,
        DirectApiEventStamp stamp,
        Dictionary<int, DirectApiToolCallAccumulator> blocks,
        out ProviderEvent? emitted)
    {
        emitted = null;

        if (utf8.IsEmpty)
        {
            return SseFastPathOutcome.EmptyOrWhitespace;
        }

        var isKnownDeltaEvent = false;
        if (!string.IsNullOrEmpty(sseEventName))
        {
            if (!string.Equals(sseEventName, "content_block_delta", StringComparison.Ordinal))
            {
                return SseFastPathOutcome.Fallback;
            }

            isKnownDeltaEvent = true;
        }

        try
        {
            var reader = new Utf8JsonReader(utf8, isFinalBlock: true, state: default);
            if (!reader.Read())
            {
                return SseFastPathOutcome.EmptyOrWhitespace;
            }

            if (reader.TokenType != JsonTokenType.StartObject)
            {
                return SseFastPathOutcome.Fallback;
            }

            var blockIndex = 0;
            var deltaKind = 0; // 1 = text_delta, 2 = thinking_delta, 3 = input_json_delta
            string? text = null;
            string? thinking = null;
            string? partialJson = null;

            while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
            {
                if (reader.TokenType != JsonTokenType.PropertyName)
                {
                    return SseFastPathOutcome.Malformed;
                }

                if (reader.ValueTextEquals("type"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (!isKnownDeltaEvent)
                    {
                        if (reader.TokenType != JsonTokenType.String || !reader.ValueTextEquals("content_block_delta"u8))
                        {
                            return SseFastPathOutcome.Fallback;
                        }

                        isKnownDeltaEvent = true;
                    }
                    else if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
                else if (reader.ValueTextEquals("index"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (reader.TokenType == JsonTokenType.Number && reader.TryGetInt32(out var idx))
                    {
                        blockIndex = idx;
                    }
                    else if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
                else if (reader.ValueTextEquals("delta"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (reader.TokenType == JsonTokenType.StartObject)
                    {
                        while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
                        {
                            if (reader.TokenType != JsonTokenType.PropertyName)
                            {
                                return SseFastPathOutcome.Malformed;
                            }

                            if (reader.ValueTextEquals("type"u8))
                            {
                                if (!reader.Read())
                                {
                                    return SseFastPathOutcome.Malformed;
                                }

                                if (reader.TokenType == JsonTokenType.String)
                                {
                                    if (reader.ValueTextEquals("text_delta"u8))
                                    {
                                        deltaKind = 1;
                                    }
                                    else if (reader.ValueTextEquals("thinking_delta"u8))
                                    {
                                        deltaKind = 2;
                                    }
                                    else if (reader.ValueTextEquals("input_json_delta"u8))
                                    {
                                        deltaKind = 3;
                                    }
                                    else if (!DirectApiHttpTelemetry.ValidateStringToken(ref reader))
                                    {
                                        return SseFastPathOutcome.Malformed;
                                    }
                                }
                                else if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                {
                                    return SseFastPathOutcome.Malformed;
                                }
                            }
                            else if (reader.ValueTextEquals("text"u8))
                            {
                                if (!reader.Read())
                                {
                                    return SseFastPathOutcome.Malformed;
                                }

                                if (reader.TokenType == JsonTokenType.String)
                                {
                                    text = reader.GetString();
                                }
                                else if (reader.TokenType != JsonTokenType.Null
                                    && !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                {
                                    return SseFastPathOutcome.Malformed;
                                }
                            }
                            else if (reader.ValueTextEquals("thinking"u8))
                            {
                                if (!reader.Read())
                                {
                                    return SseFastPathOutcome.Malformed;
                                }

                                if (reader.TokenType == JsonTokenType.String)
                                {
                                    thinking = reader.GetString();
                                }
                                else if (reader.TokenType != JsonTokenType.Null
                                    && !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                {
                                    return SseFastPathOutcome.Malformed;
                                }
                            }
                            else if (reader.ValueTextEquals("partial_json"u8))
                            {
                                if (!reader.Read())
                                {
                                    return SseFastPathOutcome.Malformed;
                                }

                                if (reader.TokenType == JsonTokenType.String)
                                {
                                    partialJson = reader.GetString();
                                }
                                else if (reader.TokenType != JsonTokenType.Null
                                    && !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                {
                                    return SseFastPathOutcome.Malformed;
                                }
                            }
                            else
                            {
                                if (!DirectApiHttpTelemetry.ValidateStringToken(ref reader)
                                    || !reader.Read()
                                    || !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                {
                                    return SseFastPathOutcome.Malformed;
                                }
                            }
                        }
                    }
                    else if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
                else
                {
                    if (!DirectApiHttpTelemetry.ValidateStringToken(ref reader)
                        || !reader.Read()
                        || !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
            }

            if (reader.TokenType != JsonTokenType.EndObject || reader.Read())
            {
                return SseFastPathOutcome.Malformed;
            }

            if (!isKnownDeltaEvent)
            {
                return SseFastPathOutcome.Fallback;
            }

            if (deltaKind == 1 && !string.IsNullOrEmpty(text))
            {
                transcript.AssistantText.Append(text);
                emitted = stamp.TextDelta(text, transcript.ResponseId);
            }
            else if (deltaKind == 2 && !string.IsNullOrEmpty(thinking))
            {
                transcript.ReasoningText.Append(thinking);
                emitted = stamp.ReasoningDelta(thinking);
            }
            else if (deltaKind == 3 && blocks.TryGetValue(blockIndex, out var acc) && partialJson is not null)
            {
                acc.Arguments.Append(partialJson);
            }

            return SseFastPathOutcome.Handled;
        }
        catch (JsonException)
        {
            return DirectApiHttpTelemetry.IsUtf8WhiteSpace(utf8)
                ? SseFastPathOutcome.EmptyOrWhitespace
                : SseFastPathOutcome.Malformed;
        }
        catch (InvalidOperationException)
        {
            return SseFastPathOutcome.Malformed;
        }
    }

    private static bool ProcessFallbackFrame(
        ReadOnlyMemory<byte> data,
        string? sseEventName,
        ModelRef model,
        DirectApiEventStamp stamp,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider,
        AnthropicStreamState state,
        List<ProviderEvent> events)
    {
        if (DirectApiHttpTelemetry.IsUtf8WhiteSpace(data.Span))
        {
            return false;
        }

        using var doc = DirectApiHttpTelemetry.TryParseUtf8Json(data);
        if (doc is null)
        {
            transcript.Failed = true;
            events.Add(stamp.TurnFailed(
                ProviderFailureKind.Protocol,
                "Malformed JSON in Anthropic Messages SSE frame.",
                retryable: false));
            return true;
        }

        try
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                return false;
            }

            var hasEventName = !string.IsNullOrEmpty(sseEventName);
            JsonElement typeProp = default;
            var hasTypeProp = !hasEventName
                && root.TryGetProperty("type"u8, out typeProp)
                && typeProp.ValueKind == JsonValueKind.String;

            if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "message_start", "message_start"u8))
            {
                if (root.TryGetProperty("message"u8, out var msg) && msg.ValueKind == JsonValueKind.Object)
                {
                    transcript.ResponseId = DirectApiHttpTelemetry.GetString(msg, "id"u8) ?? transcript.ResponseId;
                    if (msg.TryGetProperty("usage"u8, out var u) && u.ValueKind == JsonValueKind.Object)
                    {
                        state.InputTokens = Math.Max(0, DirectApiHttpTelemetry.GetLong(u, "input_tokens"u8) ?? 0);
                        state.CacheReadTokens = Math.Max(0, DirectApiHttpTelemetry.GetLong(u, "cache_read_input_tokens"u8) ?? 0);
                        state.CacheWriteTokens = Math.Max(0, DirectApiHttpTelemetry.GetLong(u, "cache_creation_input_tokens"u8) ?? 0);
                        state.OutputTokens = Math.Max(0, DirectApiHttpTelemetry.GetLong(u, "output_tokens"u8) ?? 0);
                    }
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "content_block_start", "content_block_start"u8))
            {
                var idx = DirectApiHttpTelemetry.GetInt(root, "index"u8) ?? 0;
                if (root.TryGetProperty("content_block"u8, out var cb)
                    && cb.ValueKind == JsonValueKind.Object
                    && cb.TryGetProperty("type"u8, out var cbType)
                    && cbType.ValueKind == JsonValueKind.String
                    && cbType.ValueEquals("tool_use"u8))
                {
                    var id = DirectApiHttpTelemetry.GetString(cb, "id"u8) ?? $"tool_{idx}";
                    var name = DirectApiHttpTelemetry.GetString(cb, "name"u8) ?? "unknown";
                    var acc = new DirectApiToolCallAccumulator { Id = id, Name = name, Started = true };
                    state.Blocks[idx] = acc;
                    events.Add(stamp.ToolCallStarted(id, name, argumentsJson: null));
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "content_block_delta", "content_block_delta"u8))
            {
                var idx = DirectApiHttpTelemetry.GetInt(root, "index"u8) ?? 0;
                if (root.TryGetProperty("delta"u8, out var delta)
                    && delta.ValueKind == JsonValueKind.Object
                    && delta.TryGetProperty("type"u8, out var deltaType)
                    && deltaType.ValueKind == JsonValueKind.String)
                {
                    if (deltaType.ValueEquals("text_delta"u8))
                    {
                        var text = DirectApiHttpTelemetry.GetString(delta, "text"u8);
                        if (!string.IsNullOrEmpty(text))
                        {
                            transcript.AssistantText.Append(text);
                            events.Add(stamp.TextDelta(text, transcript.ResponseId));
                        }
                    }
                    else if (deltaType.ValueEquals("thinking_delta"u8))
                    {
                        var thinking = DirectApiHttpTelemetry.GetString(delta, "thinking"u8);
                        if (!string.IsNullOrEmpty(thinking))
                        {
                            transcript.ReasoningText.Append(thinking);
                            events.Add(stamp.ReasoningDelta(thinking));
                        }
                    }
                    else if (deltaType.ValueEquals("input_json_delta"u8)
                        && state.Blocks.TryGetValue(idx, out var acc)
                        && DirectApiHttpTelemetry.GetString(delta, "partial_json"u8) is { } partial)
                    {
                        acc.Arguments.Append(partial);
                    }
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "content_block_stop", "content_block_stop"u8))
            {
                var idx = DirectApiHttpTelemetry.GetInt(root, "index"u8) ?? 0;
                if (state.Blocks.TryGetValue(idx, out var acc) && !string.IsNullOrEmpty(acc.Id) && !string.IsNullOrEmpty(acc.Name))
                {
                    var args = acc.Arguments.Length > 0 ? acc.Arguments.ToString() : "{}";
                    transcript.ToolCalls.Add(new DirectApiToolCall(acc.Id, acc.Name, args));
                    events.Add(stamp.ToolCallCompleted(acc.Id, ToolCallOutcome.Succeeded, args));
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "message_delta", "message_delta"u8))
            {
                if (root.TryGetProperty("delta"u8, out var d)
                    && d.ValueKind == JsonValueKind.Object
                    && d.TryGetProperty("stop_reason"u8, out var sr)
                    && sr.ValueKind == JsonValueKind.String)
                {
                    state.StopReason = DirectApiHttpTelemetry.MapStopReason(sr);
                }

                if (root.TryGetProperty("usage"u8, out var u) && u.ValueKind == JsonValueKind.Object)
                {
                    if (DirectApiHttpTelemetry.GetLong(u, "output_tokens"u8) is { } outTok)
                    {
                        state.OutputTokens = Math.Max(0, outTok);
                    }
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "message_stop", "message_stop"u8))
            {
                var cost = DirectApiHttpTelemetry.EstimateCostSafe(
                    pricing,
                    timeProvider,
                    model,
                    state.InputTokens + state.CacheWriteTokens,
                    state.CacheReadTokens,
                    state.OutputTokens);
                var usage = new ContractsTokenUsage(
                    state.InputTokens,
                    state.OutputTokens,
                    state.CacheReadTokens,
                    state.CacheWriteTokens,
                    Reasoning: 0,
                    cost);
                transcript.Usage = usage;
                events.Add(stamp.UsageUpdated(
                    usage,
                    state.InputTokens + state.CacheReadTokens + state.CacheWriteTokens,
                    contextWindowTokens));

                state.Completed = true;
                transcript.Completed = true;
                events.Add(stamp.TurnCompleted(usage, state.StopReason));
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "error", "error"u8))
            {
                transcript.Failed = true;
                var errObj = root.TryGetProperty("error"u8, out var nested) && nested.ValueKind == JsonValueKind.Object ? nested : root;
                var message = DirectApiHttpTelemetry.GetString(errObj, "message"u8) ?? "Anthropic stream error.";
                var code = DirectApiHttpTelemetry.GetString(errObj, "type"u8);
                var kind = DirectApiHttpTelemetry.ClassifyFailure(code, message);
                events.Add(stamp.TurnFailed(
                    kind,
                    message,
                    kind is ProviderFailureKind.RateLimited or ProviderFailureKind.Overloaded or ProviderFailureKind.Transport));
                return true;
            }

            return false;
        }
        catch (JsonException)
        {
            transcript.Failed = true;
            events.Clear();
            events.Add(stamp.TurnFailed(
                ProviderFailureKind.Protocol,
                "Malformed JSON string in AnthropicMessages SSE frame.",
                retryable: false));
            return true;
        }
    }

    private static bool IsEventType(
        bool hasEventName,
        string? sseEventName,
        bool hasTypeProp,
        JsonElement typeProp,
        string expectedStr,
        ReadOnlySpan<byte> expectedUtf8) =>
        hasEventName
            ? string.Equals(sseEventName, expectedStr, StringComparison.Ordinal)
            : hasTypeProp && typeProp.ValueEquals(expectedUtf8);

    private sealed class AnthropicStreamState
    {
        public long InputTokens;
        public long CacheReadTokens;
        public long CacheWriteTokens;
        public long OutputTokens;
        public TurnStopReason StopReason = TurnStopReason.EndTurn;
        public bool Completed;
        public Dictionary<int, DirectApiToolCallAccumulator> Blocks { get; } = [];
    }
}
