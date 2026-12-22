using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;

namespace Noe.Providers.DirectApi;

internal static class DirectApiResponsesParser
{
    public static async IAsyncEnumerable<ProviderEvent> ParseAsync(
        Stream stream,
        WireApi api,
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
        var startedTools = new HashSet<string>(StringComparer.Ordinal);
        var completed = false;
        string? cachedItemId = null;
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
            if (data.Span.SequenceEqual("[DONE]"u8))
            {
                continue;
            }

            var fast = TryFastParseDeltaFrame(
                data.Span,
                reader.EventName,
                transcript,
                stamp,
                ref cachedItemId,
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
                    "Malformed JSON in Responses SSE frame.",
                    retryable: false);
                yield break;
            }

            events.Clear();
            var shouldStop = ProcessFallbackFrame(
                data,
                api,
                reader.EventName,
                model,
                stamp,
                transcript,
                contextWindowTokens,
                pricing,
                timeProvider,
                startedTools,
                ref completed,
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

        if (!completed && !transcript.Failed)
        {
            transcript.Failed = true;
            yield return stamp.TurnFailed(
                ProviderFailureKind.Transport,
                "Stream ended prematurely.",
                retryable: true);
        }
    }

    private static SseFastPathOutcome TryFastParseDeltaFrame(
        ReadOnlySpan<byte> utf8,
        string? sseEventName,
        DirectApiTurnTranscript transcript,
        DirectApiEventStamp stamp,
        ref string? cachedItemId,
        out ProviderEvent? emitted)
    {
        emitted = null;

        if (utf8.IsEmpty)
        {
            return SseFastPathOutcome.EmptyOrWhitespace;
        }

        var kind = 0; // 0 = unknown, 1 = output_text.delta, 2 = reasoning delta
        if (!string.IsNullOrEmpty(sseEventName))
        {
            if (string.Equals(sseEventName, "response.output_text.delta", StringComparison.Ordinal))
            {
                kind = 1;
            }
            else if (string.Equals(sseEventName, "response.reasoning.delta", StringComparison.Ordinal)
                || string.Equals(sseEventName, "response.reasoning_summary_text.delta", StringComparison.Ordinal))
            {
                kind = 2;
            }
            else
            {
                return SseFastPathOutcome.Fallback;
            }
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

            string? delta = null;
            string? itemId = null;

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

                    if (kind == 0)
                    {
                        if (reader.TokenType != JsonTokenType.String)
                        {
                            return SseFastPathOutcome.Fallback;
                        }

                        if (reader.ValueTextEquals("response.output_text.delta"u8))
                        {
                            kind = 1;
                        }
                        else if (reader.ValueTextEquals("response.reasoning.delta"u8)
                            || reader.ValueTextEquals("response.reasoning_summary_text.delta"u8))
                        {
                            kind = 2;
                        }
                        else
                        {
                            return SseFastPathOutcome.Fallback;
                        }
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

                    if (reader.TokenType == JsonTokenType.String)
                    {
                        delta = reader.GetString();
                    }
                    else if (reader.TokenType != JsonTokenType.Null
                        && !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
                else if (reader.ValueTextEquals("item_id"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (reader.TokenType == JsonTokenType.String)
                    {
                        itemId = cachedItemId is { } existing && reader.ValueTextEquals(existing)
                            ? existing
                            : reader.GetString();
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

            if (reader.TokenType != JsonTokenType.EndObject || reader.Read())
            {
                return SseFastPathOutcome.Malformed;
            }

            if (kind == 0)
            {
                return SseFastPathOutcome.Fallback;
            }

            if (itemId is not null)
            {
                cachedItemId = itemId;
            }

            if (!string.IsNullOrEmpty(delta))
            {
                if (kind == 1)
                {
                    transcript.AssistantText.Append(delta);
                    emitted = stamp.TextDelta(delta, itemId);
                }
                else
                {
                    transcript.ReasoningText.Append(delta);
                    emitted = stamp.ReasoningDelta(delta);
                }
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
        WireApi api,
        string? sseEventName,
        ModelRef model,
        DirectApiEventStamp stamp,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider,
        HashSet<string> startedTools,
        ref bool completed,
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
                "Malformed JSON in Responses SSE frame.",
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

            if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.created", "response.created"u8))
            {
                if (root.TryGetProperty("response"u8, out var resp) && resp.ValueKind == JsonValueKind.Object)
                {
                    transcript.ResponseId = DirectApiHttpTelemetry.GetString(resp, "id"u8) ?? transcript.ResponseId;
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.output_text.delta", "response.output_text.delta"u8))
            {
                var delta = DirectApiHttpTelemetry.GetString(root, "delta"u8);
                var itemId = DirectApiHttpTelemetry.GetString(root, "item_id"u8);
                if (!string.IsNullOrEmpty(delta))
                {
                    transcript.AssistantText.Append(delta);
                    events.Add(stamp.TextDelta(delta, itemId));
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.reasoning.delta", "response.reasoning.delta"u8)
                || IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.reasoning_summary_text.delta", "response.reasoning_summary_text.delta"u8))
            {
                var delta = DirectApiHttpTelemetry.GetString(root, "delta"u8);
                if (!string.IsNullOrEmpty(delta))
                {
                    transcript.ReasoningText.Append(delta);
                    events.Add(stamp.ReasoningDelta(delta));
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.output_item.added", "response.output_item.added"u8))
            {
                if (root.TryGetProperty("item"u8, out var item)
                    && item.ValueKind == JsonValueKind.Object
                    && item.TryGetProperty("type"u8, out var itemType)
                    && itemType.ValueKind == JsonValueKind.String
                    && itemType.ValueEquals("function_call"u8))
                {
                    var callId = DirectApiHttpTelemetry.GetString(item, "call_id"u8) ?? DirectApiHttpTelemetry.GetString(item, "id"u8);
                    var name = DirectApiHttpTelemetry.GetString(item, "name"u8);
                    if (!string.IsNullOrEmpty(callId) && !string.IsNullOrEmpty(name) && startedTools.Add(callId))
                    {
                        events.Add(stamp.ToolCallStarted(callId, name, DirectApiHttpTelemetry.GetString(item, "arguments"u8)));
                    }
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.output_item.done", "response.output_item.done"u8))
            {
                if (root.TryGetProperty("item"u8, out var item)
                    && item.ValueKind == JsonValueKind.Object
                    && item.TryGetProperty("type"u8, out var itemType)
                    && itemType.ValueKind == JsonValueKind.String
                    && itemType.ValueEquals("function_call"u8))
                {
                    var callId = DirectApiHttpTelemetry.GetString(item, "call_id"u8) ?? DirectApiHttpTelemetry.GetString(item, "id"u8);
                    var name = DirectApiHttpTelemetry.GetString(item, "name"u8) ?? "unknown";
                    var args = DirectApiHttpTelemetry.GetString(item, "arguments"u8) ?? "{}";
                    if (!string.IsNullOrEmpty(callId))
                    {
                        transcript.ToolCalls.Add(new DirectApiToolCall(callId, name, args));
                        if (startedTools.Add(callId))
                        {
                            events.Add(stamp.ToolCallStarted(callId, name, args));
                        }

                        events.Add(stamp.ToolCallCompleted(callId, ToolCallOutcome.Succeeded, args));
                    }
                }
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.completed", "response.completed"u8)
                || IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.incomplete", "response.incomplete"u8))
            {
                var isIncomplete = IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.incomplete", "response.incomplete"u8);
                var stopReason = isIncomplete ? TurnStopReason.MaxTokens : TurnStopReason.EndTurn;
                if (root.TryGetProperty("response"u8, out var resp) && resp.ValueKind == JsonValueKind.Object)
                {
                    transcript.ResponseId = DirectApiHttpTelemetry.GetString(resp, "id"u8) ?? transcript.ResponseId;
                    if (resp.TryGetProperty("status"u8, out var statusProp)
                        && statusProp.ValueKind == JsonValueKind.String
                        && (statusProp.ValueEquals("incomplete"u8)
                            || string.Equals(DirectApiHttpTelemetry.GetValidatedString(statusProp), "incomplete", StringComparison.OrdinalIgnoreCase)))
                    {
                        stopReason = TurnStopReason.MaxTokens;
                    }

                    if (resp.TryGetProperty("incomplete_details"u8, out var inc)
                        && inc.ValueKind == JsonValueKind.Object
                        && inc.TryGetProperty("reason"u8, out var incReason)
                        && incReason.ValueKind == JsonValueKind.String
                        && !incReason.ValueEquals(""u8))
                    {
                        stopReason = DirectApiHttpTelemetry.MapStopReason(incReason);
                    }

                    if (resp.TryGetProperty("usage"u8, out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
                    {
                        var usage = DirectApiHttpTelemetry.ParseResponsesUsage(usageEl, model, pricing, timeProvider);
                        transcript.Usage = usage;
                        var usedContext = usage.Input + usage.CacheRead + usage.CacheWrite;
                        events.Add(stamp.UsageUpdated(usage, usedContext, contextWindowTokens));
                    }
                }

                completed = true;
                transcript.Completed = true;
                events.Add(stamp.TurnCompleted(transcript.Usage, stopReason));
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "response.failed", "response.failed"u8)
                || IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "error", "error"u8))
            {
                transcript.Failed = true;
                var errObj = root.TryGetProperty("response"u8, out var respObj)
                    && respObj.ValueKind == JsonValueKind.Object
                    && respObj.TryGetProperty("error"u8, out var nestedErr)
                    && nestedErr.ValueKind == JsonValueKind.Object
                    ? nestedErr
                    : root.TryGetProperty("error"u8, out var topErr)
                        && topErr.ValueKind == JsonValueKind.Object
                        ? topErr
                        : root;
                var message = DirectApiHttpTelemetry.GetString(errObj, "message"u8) ?? "Responses stream failed.";
                var code = DirectApiHttpTelemetry.GetString(errObj, "code"u8) ?? DirectApiHttpTelemetry.GetString(errObj, "type"u8);
                var kind = DirectApiHttpTelemetry.ClassifyFailure(code, message);
                events.Add(stamp.TurnFailed(
                    kind,
                    message,
                    kind is ProviderFailureKind.RateLimited or ProviderFailureKind.Overloaded or ProviderFailureKind.Transport));
                return true;
            }
            else if (IsEventType(hasEventName, sseEventName, hasTypeProp, typeProp, "stream.aborted", "stream.aborted"u8))
            {
                transcript.Failed = true;
                var reason = DirectApiHttpTelemetry.GetString(root, "reason"u8) ?? "Stream aborted.";
                events.Add(stamp.TurnFailed(ProviderFailureKind.Cancelled, reason, retryable: false));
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
                $"Malformed JSON string in {api} SSE frame.",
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
}
