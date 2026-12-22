using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;

namespace Noe.Providers.DirectApi;

internal static class DirectApiChatCompletionsParser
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
        var pendingTools = new SortedDictionary<int, DirectApiToolCallAccumulator>();
        var stopReason = TurnStopReason.EndTurn;
        var sawDone = false;
        var sawFinishReason = false;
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
                sawDone = true;
                break;
            }

            var fast = TryFastParseDeltaFrame(data.Span, transcript, stamp, out var firstEvent, out var secondEvent);
            if (fast == SseFastPathOutcome.EmptyOrWhitespace)
            {
                continue;
            }

            if (fast == SseFastPathOutcome.Handled)
            {
                if (firstEvent is not null)
                {
                    yield return firstEvent;
                }

                if (secondEvent is not null)
                {
                    yield return secondEvent;
                }

                continue;
            }

            if (fast == SseFastPathOutcome.Malformed)
            {
                transcript.Failed = true;
                yield return stamp.TurnFailed(
                    ProviderFailureKind.Protocol,
                    "Malformed JSON in Chat Completions SSE frame.",
                    retryable: false);
                yield break;
            }

            events.Clear();
            var shouldStop = ProcessFallbackFrame(
                data,
                model,
                stamp,
                transcript,
                contextWindowTokens,
                pricing,
                timeProvider,
                pendingTools,
                ref stopReason,
                ref sawFinishReason,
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

        if (transcript.Failed)
        {
            yield break;
        }

        if (!sawDone && !sawFinishReason)
        {
            transcript.Failed = true;
            yield return stamp.TurnFailed(
                ProviderFailureKind.Transport,
                "Stream ended prematurely.",
                retryable: true);
            yield break;
        }

        foreach (var acc in pendingTools.Values)
        {
            if (string.IsNullOrEmpty(acc.Id) || string.IsNullOrEmpty(acc.Name))
            {
                continue;
            }

            var argsJson = acc.Arguments.ToString();
            transcript.ToolCalls.Add(new DirectApiToolCall(acc.Id, acc.Name, argsJson));

            if (!acc.Started)
            {
                acc.Started = true;
                yield return stamp.ToolCallStarted(acc.Id, acc.Name, argsJson);
            }

            yield return stamp.ToolCallCompleted(acc.Id, ToolCallOutcome.Succeeded, argsJson);
        }

        transcript.Completed = true;
        yield return stamp.TurnCompleted(transcript.Usage, stopReason);
    }

    private static SseFastPathOutcome TryFastParseDeltaFrame(
        ReadOnlySpan<byte> utf8,
        DirectApiTurnTranscript transcript,
        DirectApiEventStamp stamp,
        out ProviderEvent? firstEvent,
        out ProviderEvent? secondEvent)
    {
        firstEvent = null;
        secondEvent = null;

        if (utf8.IsEmpty)
        {
            return SseFastPathOutcome.EmptyOrWhitespace;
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

            string? id = null;
            string? reasoning = null;
            string? content = null;

            while (reader.Read() && reader.TokenType != JsonTokenType.EndObject)
            {
                if (reader.TokenType != JsonTokenType.PropertyName)
                {
                    return SseFastPathOutcome.Malformed;
                }

                if (reader.ValueTextEquals("id"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (reader.TokenType == JsonTokenType.String)
                    {
                        id = transcript.ResponseId is { } existing && reader.ValueTextEquals(existing)
                            ? existing
                            : reader.GetString();
                    }
                    else if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
                else if (reader.ValueTextEquals("error"u8) || reader.ValueTextEquals("usage"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (reader.TokenType == JsonTokenType.StartObject)
                    {
                        return SseFastPathOutcome.Fallback;
                    }

                    if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                    {
                        return SseFastPathOutcome.Malformed;
                    }
                }
                else if (reader.ValueTextEquals("choices"u8))
                {
                    if (!reader.Read())
                    {
                        return SseFastPathOutcome.Malformed;
                    }

                    if (reader.TokenType == JsonTokenType.StartArray)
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

                                if (reader.ValueTextEquals("delta"u8))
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

                                            if (reader.ValueTextEquals("content"u8))
                                            {
                                                if (!reader.Read())
                                                {
                                                    return SseFastPathOutcome.Malformed;
                                                }

                                                if (reader.TokenType == JsonTokenType.String)
                                                {
                                                    content = reader.GetString();
                                                }
                                                else if (reader.TokenType != JsonTokenType.Null
                                                    && !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                                {
                                                    return SseFastPathOutcome.Malformed;
                                                }
                                            }
                                            else if (reader.ValueTextEquals("reasoning_content"u8))
                                            {
                                                if (!reader.Read())
                                                {
                                                    return SseFastPathOutcome.Malformed;
                                                }

                                                if (reader.TokenType == JsonTokenType.String)
                                                {
                                                    reasoning = reader.GetString();
                                                }
                                                else if (reader.TokenType != JsonTokenType.Null
                                                    && !DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                                {
                                                    return SseFastPathOutcome.Malformed;
                                                }
                                            }
                                            else if (reader.ValueTextEquals("tool_calls"u8))
                                            {
                                                if (!reader.Read())
                                                {
                                                    return SseFastPathOutcome.Malformed;
                                                }

                                                if (reader.TokenType == JsonTokenType.StartArray)
                                                {
                                                    return SseFastPathOutcome.Fallback;
                                                }

                                                if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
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
                                else if (reader.ValueTextEquals("finish_reason"u8))
                                {
                                    if (!reader.Read())
                                    {
                                        return SseFastPathOutcome.Malformed;
                                    }

                                    if (reader.TokenType == JsonTokenType.String)
                                    {
                                        return SseFastPathOutcome.Fallback;
                                    }

                                    if (reader.TokenType != JsonTokenType.Null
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

                            // Drain any remaining choice elements to ensure full JSON & UTF-8 validity.
                            while (reader.Read() && reader.TokenType != JsonTokenType.EndArray)
                            {
                                if (!DirectApiHttpTelemetry.TrySkipValidatingUtf8(ref reader))
                                {
                                    return SseFastPathOutcome.Malformed;
                                }
                            }
                        }
                        else if (reader.TokenType != JsonTokenType.EndArray)
                        {
                            return SseFastPathOutcome.Fallback;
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

            if (!string.IsNullOrEmpty(id) && transcript.ResponseId is null)
            {
                transcript.ResponseId = id;
            }

            if (!string.IsNullOrEmpty(reasoning))
            {
                transcript.ReasoningText.Append(reasoning);
                firstEvent = stamp.ReasoningDelta(reasoning);
            }

            if (!string.IsNullOrEmpty(content))
            {
                transcript.AssistantText.Append(content);
                var textEv = stamp.TextDelta(content, id);
                if (firstEvent is null)
                {
                    firstEvent = textEv;
                }
                else
                {
                    secondEvent = textEv;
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
        ModelRef model,
        DirectApiEventStamp stamp,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        VersionedPricingCatalog pricing,
        TimeProvider timeProvider,
        SortedDictionary<int, DirectApiToolCallAccumulator> pendingTools,
        ref TurnStopReason stopReason,
        ref bool sawFinishReason,
        List<ProviderEvent> events)
    {
        using var doc = DirectApiHttpTelemetry.TryParseUtf8Json(data);
        if (doc is null)
        {
            transcript.Failed = true;
            events.Add(stamp.TurnFailed(
                ProviderFailureKind.Protocol,
                "Malformed JSON in Chat Completions SSE frame.",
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

            string? id = null;
            if (root.TryGetProperty("id"u8, out var idProp) && idProp.ValueKind == JsonValueKind.String)
            {
                id = transcript.ResponseId is { } existing && idProp.ValueEquals(existing)
                    ? existing
                    : DirectApiHttpTelemetry.GetValidatedString(idProp);
                if (!string.IsNullOrEmpty(id) && transcript.ResponseId is null)
                {
                    transcript.ResponseId = id;
                }
            }

            if (root.TryGetProperty("error"u8, out var errorEl) && errorEl.ValueKind == JsonValueKind.Object)
            {
                transcript.Failed = true;
                var message = DirectApiHttpTelemetry.GetString(errorEl, "message"u8) ?? "Direct API stream error.";
                var code = DirectApiHttpTelemetry.GetString(errorEl, "code"u8) ?? DirectApiHttpTelemetry.GetString(errorEl, "type"u8);
                var kind = DirectApiHttpTelemetry.ClassifyFailure(code, message);
                events.Add(stamp.TurnFailed(
                    kind,
                    message,
                    kind is ProviderFailureKind.RateLimited or ProviderFailureKind.Overloaded or ProviderFailureKind.Transport));
                return true;
            }

            if (root.TryGetProperty("choices"u8, out var choices)
                && choices.ValueKind == JsonValueKind.Array
                && choices.GetArrayLength() > 0)
            {
                var choice = choices[0];
                if (choice.ValueKind == JsonValueKind.Object)
                {
                    if (choice.TryGetProperty("delta"u8, out var delta) && delta.ValueKind == JsonValueKind.Object)
                    {
                        if (DirectApiHttpTelemetry.GetString(delta, "reasoning_content"u8) is { Length: > 0 } reasoning)
                        {
                            transcript.ReasoningText.Append(reasoning);
                            events.Add(stamp.ReasoningDelta(reasoning));
                        }

                        if (DirectApiHttpTelemetry.GetString(delta, "content"u8) is { Length: > 0 } content)
                        {
                            transcript.AssistantText.Append(content);
                            events.Add(stamp.TextDelta(content, id));
                        }

                        if (delta.TryGetProperty("tool_calls"u8, out var toolCalls) && toolCalls.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var tc in toolCalls.EnumerateArray())
                            {
                                if (tc.ValueKind != JsonValueKind.Object)
                                {
                                    continue;
                                }

                                var idx = DirectApiHttpTelemetry.GetInt(tc, "index"u8) ?? 0;
                                if (!pendingTools.TryGetValue(idx, out var acc))
                                {
                                    acc = new DirectApiToolCallAccumulator();
                                    pendingTools[idx] = acc;
                                }

                                if (DirectApiHttpTelemetry.GetString(tc, "id"u8) is { Length: > 0 } tcId)
                                {
                                    acc.Id = tcId;
                                }

                                if (tc.TryGetProperty("function"u8, out var fn) && fn.ValueKind == JsonValueKind.Object)
                                {
                                    if (DirectApiHttpTelemetry.GetString(fn, "name"u8) is { Length: > 0 } name)
                                    {
                                        acc.Name = name;
                                    }

                                    if (DirectApiHttpTelemetry.GetString(fn, "arguments"u8) is { } args)
                                    {
                                        acc.Arguments.Append(args);
                                    }
                                }

                                if (!acc.Started && !string.IsNullOrEmpty(acc.Id) && !string.IsNullOrEmpty(acc.Name))
                                {
                                    acc.Started = true;
                                    var initialArgs = acc.Arguments.Length > 0 ? acc.Arguments.ToString() : null;
                                    events.Add(stamp.ToolCallStarted(acc.Id, acc.Name, initialArgs));
                                }
                            }
                        }
                    }

                    if (choice.TryGetProperty("finish_reason"u8, out var finishProp)
                        && finishProp.ValueKind == JsonValueKind.String
                        && !finishProp.ValueEquals(""u8))
                    {
                        sawFinishReason = true;
                        stopReason = DirectApiHttpTelemetry.MapStopReason(finishProp);
                    }
                }
            }

            if (root.TryGetProperty("usage"u8, out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
            {
                var usage = DirectApiHttpTelemetry.ParseOpenAiChatUsage(usageEl, model, pricing, timeProvider);
                transcript.Usage = usage;
                var usedContext = usage.Input + usage.CacheRead + usage.CacheWrite;
                events.Add(stamp.UsageUpdated(usage, usedContext, contextWindowTokens));
            }

            return false;
        }
        catch (JsonException)
        {
            transcript.Failed = true;
            events.Clear();
            events.Add(stamp.TurnFailed(
                ProviderFailureKind.Protocol,
                "Malformed JSON string in ChatCompletions SSE frame.",
                retryable: false));
            return true;
        }
    }
}
