using System.Buffers;
using System.Globalization;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Providers.Profiles;
using ContractsTokenUsage = Noe.Contracts.Providers.TokenUsage;
using PricingTokenUsage = Noe.Providers.Profiles.TokenUsage;

namespace Noe.Providers.DirectApi;

/// <summary>One parsed Server-Sent Events frame.</summary>
public sealed record SseFrame(string? Event, string? Id, string Data);

/// <summary>Outcome summary extracted while streaming a single Direct API turn.</summary>
public sealed class DirectApiTurnTranscript
{
    public StringBuilder AssistantText { get; } = new();
    public StringBuilder ReasoningText { get; } = new();
    public List<DirectApiToolCall> ToolCalls { get; } = [];
    public ContractsTokenUsage Usage { get; set; } = ContractsTokenUsage.Zero;
    public string? ResponseId { get; set; }
    public bool Completed { get; set; }
    public bool Failed { get; set; }
}

/// <summary>
/// Streaming SSE parser and normalized <see cref="ProviderEvent"/> translator for OpenAI Chat Completions,
/// OpenAI/Google Stateless Responses, and Anthropic Messages wire protocols.
/// </summary>
public sealed class DirectApiSseParser
{
    public const int DefaultMaxSseLineChars = 1 * 1024 * 1024;
    public const int DefaultMaxSseFrameChars = 8 * 1024 * 1024;
    private const double MaxRetryAfterSeconds = 86_400d;

    private readonly VersionedPricingCatalog _pricing;
    private readonly TimeProvider _timeProvider;
    private readonly int _maxSseLineChars;
    private readonly int _maxSseFrameChars;

    public DirectApiSseParser(
        VersionedPricingCatalog? pricing = null,
        TimeProvider? timeProvider = null,
        int maxSseLineChars = DefaultMaxSseLineChars,
        int maxSseFrameChars = DefaultMaxSseFrameChars)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxSseLineChars);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxSseFrameChars);

        _pricing = pricing ?? VersionedPricingCatalog.CreateDefault();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _maxSseLineChars = maxSseLineChars;
        _maxSseFrameChars = maxSseFrameChars;
    }

    public static DirectApiRateLimitInfo ParseRateLimitHeaders(HttpResponseHeaders headers, TimeProvider timeProvider)
    {
        ArgumentNullException.ThrowIfNull(headers);
        ArgumentNullException.ThrowIfNull(timeProvider);

        TimeSpan? retryAfter = null;
        DateTimeOffset? resetAt = null;
        var now = timeProvider.GetUtcNow();
        var maxRetryAfter = TimeSpan.FromSeconds(MaxRetryAfterSeconds);

        if (headers.RetryAfter is { } ra)
        {
            if (ra.Delta is { } delta && delta >= TimeSpan.Zero)
            {
                var clamped = delta > maxRetryAfter ? maxRetryAfter : delta;
                retryAfter = clamped;
                resetAt = now + clamped;
            }
            else if (ra.Date is { } date)
            {
                resetAt = date;
                var diff = date - now;
                retryAfter = diff <= TimeSpan.Zero ? TimeSpan.Zero : (diff > maxRetryAfter ? maxRetryAfter : diff);
            }
        }
        else if (TryGetHeader(headers, "retry-after", out var rawRetry))
        {
            if (double.TryParse(rawRetry, NumberStyles.Float, CultureInfo.InvariantCulture, out var seconds)
                && double.IsFinite(seconds)
                && seconds >= 0)
            {
                var clampedSeconds = Math.Min(seconds, MaxRetryAfterSeconds);
                retryAfter = TimeSpan.FromSeconds(clampedSeconds);
                resetAt = now + retryAfter.Value;
            }
            else if (DateTimeOffset.TryParse(rawRetry, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var date))
            {
                resetAt = date;
                var diff = date - now;
                retryAfter = diff <= TimeSpan.Zero ? TimeSpan.Zero : (diff > maxRetryAfter ? maxRetryAfter : diff);
            }
        }

        int? limitReq = TryParseInt(headers, "x-ratelimit-limit-requests");
        int? remReq = TryParseInt(headers, "x-ratelimit-remaining-requests");
        long? limitTok = TryParseLong(headers, "x-ratelimit-limit-tokens");
        long? remTok = TryParseLong(headers, "x-ratelimit-remaining-tokens");
        TryGetHeader(headers, "x-request-id", out var requestId);

        return new DirectApiRateLimitInfo(retryAfter, resetAt, limitReq, remReq, limitTok, remTok, requestId);
    }

    public static IAsyncEnumerable<SseFrame> ReadFramesAsync(
        Stream stream,
        CancellationToken ct) =>
        ReadFramesAsync(stream, DefaultMaxSseLineChars, DefaultMaxSseFrameChars, ct);

    public static async IAsyncEnumerable<SseFrame> ReadFramesAsync(
        Stream stream,
        int maxLineChars,
        int maxFrameChars,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxLineChars);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxFrameChars);

        using var reader = new Utf8SseFrameReader(stream, maxLineChars, maxFrameChars);
        while (await reader.ReadNextFrameAsync(ct).ConfigureAwait(false))
        {
            yield return reader.MaterializeFrame();
        }
    }

    public async IAsyncEnumerable<ProviderEvent> ParseStreamAsync(
        Stream stream,
        EndpointWireProfile wireProfile,
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        RunId runId,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var seq = 0L;
        long NextSeq() => ++seq;

        IAsyncEnumerable<ProviderEvent> events = wireProfile.Api switch
        {
            WireApi.ChatCompletions => ParseChatCompletionsAsync(
                stream, wireProfile.Model, instanceId, threadId, ownerEpoch, runId, transcript, contextWindowTokens, NextSeq, ct),
            WireApi.StatelessResponses or WireApi.Responses => ParseResponsesAsync(
                stream, wireProfile.Model, instanceId, threadId, ownerEpoch, runId, transcript, contextWindowTokens, NextSeq, ct),
            WireApi.AnthropicMessages => ParseAnthropicMessagesAsync(
                stream, wireProfile.Model, instanceId, threadId, ownerEpoch, runId, transcript, contextWindowTokens, NextSeq, ct),
            _ => throw new NotSupportedException($"Wire API '{wireProfile.Api}' SSE parsing is not supported."),
        };

        var enumerator = events.GetAsyncEnumerator(ct);
        string? frameSizeError = null;
        try
        {
            while (true)
            {
                bool hasNext;
                try
                {
                    hasNext = await enumerator.MoveNextAsync().ConfigureAwait(false);
                }
                catch (SseFrameTooLargeException ex)
                {
                    frameSizeError = ex.Message;
                    break;
                }
                catch (JsonException)
                {
                    frameSizeError = $"Malformed JSON string in {wireProfile.Api} SSE frame.";
                    break;
                }

                if (!hasNext)
                {
                    break;
                }

                yield return enumerator.Current;
            }
        }
        finally
        {
            await enumerator.DisposeAsync().ConfigureAwait(false);
        }

        if (frameSizeError is not null)
        {
            transcript.Failed = true;
            yield return new ProviderEvent.TurnFailed(
                ProviderFailureKind.Protocol,
                frameSizeError,
                Retryable: false)
            {
                InstanceId = instanceId,
                ThreadId = threadId,
                OwnerEpoch = ownerEpoch,
                RunId = runId,
                Sequence = NextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }
    }

    private async IAsyncEnumerable<ProviderEvent> ParseChatCompletionsAsync(
        Stream stream,
        ModelRef model,
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        RunId runId,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        Func<long> nextSeq,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var pendingTools = new SortedDictionary<int, ToolCallAccumulator>();
        var stopReason = TurnStopReason.EndTurn;
        var sawDone = false;
        var sawFinishReason = false;

        using var reader = new Utf8SseFrameReader(stream, _maxSseLineChars, _maxSseFrameChars);
        while (await reader.ReadNextFrameAsync(ct).ConfigureAwait(false))
        {
            var data = reader.CurrentData;
            if (data.Span.SequenceEqual("[DONE]"u8))
            {
                sawDone = true;
                break;
            }

            if (IsUtf8WhiteSpace(data.Span))
            {
                continue;
            }

            JsonDocument? doc = TryParseUtf8Json(data);

            if (doc is null)
            {
                transcript.Failed = true;
                yield return new ProviderEvent.TurnFailed(
                    ProviderFailureKind.Protocol,
                    "Malformed JSON in Chat Completions SSE frame.",
                    Retryable: false)
                {
                    InstanceId = instanceId,
                    ThreadId = threadId,
                    OwnerEpoch = ownerEpoch,
                    RunId = runId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                };
                yield break;
            }

            using (doc)
            {
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                var id = GetString(root, "id"u8);
                if (!string.IsNullOrEmpty(id) && transcript.ResponseId is null)
                {
                    transcript.ResponseId = id;
                }

                if (root.TryGetProperty("error"u8, out var errorEl) && errorEl.ValueKind == JsonValueKind.Object)
                {
                    transcript.Failed = true;
                    var message = GetString(errorEl, "message"u8) ?? "Direct API stream error.";
                    var code = GetString(errorEl, "code"u8) ?? GetString(errorEl, "type"u8);
                    var kind = ClassifyFailure(code, message);
                    yield return new ProviderEvent.TurnFailed(kind, message, kind is ProviderFailureKind.RateLimited or ProviderFailureKind.Overloaded or ProviderFailureKind.Transport)
                    {
                        InstanceId = instanceId,
                        ThreadId = threadId,
                        OwnerEpoch = ownerEpoch,
                        RunId = runId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                    yield break;
                }

                if (root.TryGetProperty("choices"u8, out var choices) && choices.ValueKind == JsonValueKind.Array && choices.GetArrayLength() > 0)
                {
                    var choice = choices[0];
                    if (choice.TryGetProperty("delta"u8, out var delta) && delta.ValueKind == JsonValueKind.Object)
                    {
                        if (GetString(delta, "reasoning_content"u8) is { Length: > 0 } reasoning)
                        {
                            transcript.ReasoningText.Append(reasoning);
                            yield return new ProviderEvent.ReasoningDelta(reasoning)
                            {
                                InstanceId = instanceId,
                                ThreadId = threadId,
                                OwnerEpoch = ownerEpoch,
                                RunId = runId,
                                Sequence = nextSeq(),
                                OccurredAt = _timeProvider.GetUtcNow(),
                            };
                        }

                        if (GetString(delta, "content"u8) is { Length: > 0 } content)
                        {
                            transcript.AssistantText.Append(content);
                            yield return new ProviderEvent.TextDelta(content, id)
                            {
                                InstanceId = instanceId,
                                ThreadId = threadId,
                                OwnerEpoch = ownerEpoch,
                                RunId = runId,
                                Sequence = nextSeq(),
                                OccurredAt = _timeProvider.GetUtcNow(),
                            };
                        }

                        if (delta.TryGetProperty("tool_calls"u8, out var toolCalls) && toolCalls.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var tc in toolCalls.EnumerateArray())
                            {
                                var idx = GetInt(tc, "index"u8) ?? 0;
                                if (!pendingTools.TryGetValue(idx, out var acc))
                                {
                                    acc = new ToolCallAccumulator();
                                    pendingTools[idx] = acc;
                                }

                                if (GetString(tc, "id"u8) is { Length: > 0 } tcId)
                                {
                                    acc.Id = tcId;
                                }

                                if (tc.TryGetProperty("function"u8, out var fn) && fn.ValueKind == JsonValueKind.Object)
                                {
                                    if (GetString(fn, "name"u8) is { Length: > 0 } name)
                                    {
                                        acc.Name = name;
                                    }

                                    if (GetString(fn, "arguments"u8) is { } args)
                                    {
                                        acc.Arguments.Append(args);
                                    }
                                }

                                if (!acc.Started && !string.IsNullOrEmpty(acc.Id) && !string.IsNullOrEmpty(acc.Name))
                                {
                                    acc.Started = true;
                                    var initialArgs = acc.Arguments.Length > 0 ? acc.Arguments.ToString() : null;
                                    yield return new ProviderEvent.ToolCallStarted(acc.Id, acc.Name, initialArgs, ParentToolCallId: null)
                                    {
                                        InstanceId = instanceId,
                                        ThreadId = threadId,
                                        OwnerEpoch = ownerEpoch,
                                        RunId = runId,
                                        Sequence = nextSeq(),
                                        OccurredAt = _timeProvider.GetUtcNow(),
                                    };
                                }
                            }
                        }
                    }

                    if (GetString(choice, "finish_reason"u8) is { Length: > 0 } finish)
                    {
                        sawFinishReason = true;
                        stopReason = MapStopReason(finish);
                    }
                }

                if (root.TryGetProperty("usage"u8, out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
                {
                    var usage = ParseOpenAiChatUsage(usageEl, model);
                    transcript.Usage = usage;
                    var usedContext = usage.Input + usage.CacheRead + usage.CacheWrite;
                    yield return new ProviderEvent.UsageUpdated(usage, usedContext, contextWindowTokens)
                    {
                        InstanceId = instanceId,
                        ThreadId = threadId,
                        OwnerEpoch = ownerEpoch,
                        RunId = runId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                }
            }
        }

        if (transcript.Failed)
        {
            yield break;
        }

        if (!sawDone && !sawFinishReason)
        {
            transcript.Failed = true;
            yield return new ProviderEvent.TurnFailed(
                ProviderFailureKind.Transport,
                "Stream ended prematurely.",
                Retryable: true)
            {
                InstanceId = instanceId,
                ThreadId = threadId,
                OwnerEpoch = ownerEpoch,
                RunId = runId,
                Sequence = nextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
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
                yield return new ProviderEvent.ToolCallStarted(acc.Id, acc.Name, argsJson, ParentToolCallId: null)
                {
                    InstanceId = instanceId,
                    ThreadId = threadId,
                    OwnerEpoch = ownerEpoch,
                    RunId = runId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                };
            }

            yield return new ProviderEvent.ToolCallCompleted(acc.Id, ToolCallOutcome.Succeeded, argsJson)
            {
                InstanceId = instanceId,
                ThreadId = threadId,
                OwnerEpoch = ownerEpoch,
                RunId = runId,
                Sequence = nextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }

        transcript.Completed = true;
        yield return new ProviderEvent.TurnCompleted(transcript.Usage, stopReason)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = nextSeq(),
            OccurredAt = _timeProvider.GetUtcNow(),
        };
    }

    private async IAsyncEnumerable<ProviderEvent> ParseResponsesAsync(
        Stream stream,
        ModelRef model,
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        RunId runId,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        Func<long> nextSeq,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var startedTools = new HashSet<string>(StringComparer.Ordinal);
        var completed = false;

        using var reader = new Utf8SseFrameReader(stream, _maxSseLineChars, _maxSseFrameChars);
        while (await reader.ReadNextFrameAsync(ct).ConfigureAwait(false))
        {
            var data = reader.CurrentData;
            if (data.Span.SequenceEqual("[DONE]"u8) || IsUtf8WhiteSpace(data.Span))
            {
                continue;
            }

            JsonDocument? doc = TryParseUtf8Json(data);

            if (doc is null)
            {
                transcript.Failed = true;
                yield return new ProviderEvent.TurnFailed(
                    ProviderFailureKind.Protocol,
                    "Malformed JSON in Responses SSE frame.",
                    Retryable: false)
                {
                    InstanceId = instanceId,
                    ThreadId = threadId,
                    OwnerEpoch = ownerEpoch,
                    RunId = runId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                };
                yield break;
            }

            using (doc)
            {
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                var eventType = !string.IsNullOrEmpty(reader.EventName)
                    ? reader.EventName
                    : GetString(root, "type"u8) ?? string.Empty;
                switch (eventType)
                {
                    case "response.created":
                    {
                        if (root.TryGetProperty("response"u8, out var resp) && resp.ValueKind == JsonValueKind.Object)
                        {
                            transcript.ResponseId = GetString(resp, "id"u8) ?? transcript.ResponseId;
                        }
                        break;
                    }
                    case "response.output_text.delta":
                    {
                        var delta = GetString(root, "delta"u8);
                        var itemId = GetString(root, "item_id"u8);
                        if (!string.IsNullOrEmpty(delta))
                        {
                            transcript.AssistantText.Append(delta);
                            yield return new ProviderEvent.TextDelta(delta, itemId)
                            {
                                InstanceId = instanceId,
                                ThreadId = threadId,
                                OwnerEpoch = ownerEpoch,
                                RunId = runId,
                                Sequence = nextSeq(),
                                OccurredAt = _timeProvider.GetUtcNow(),
                            };
                        }
                        break;
                    }
                    case "response.reasoning.delta":
                    case "response.reasoning_summary_text.delta":
                    {
                        var delta = GetString(root, "delta"u8);
                        if (!string.IsNullOrEmpty(delta))
                        {
                            transcript.ReasoningText.Append(delta);
                            yield return new ProviderEvent.ReasoningDelta(delta)
                            {
                                InstanceId = instanceId,
                                ThreadId = threadId,
                                OwnerEpoch = ownerEpoch,
                                RunId = runId,
                                Sequence = nextSeq(),
                                OccurredAt = _timeProvider.GetUtcNow(),
                            };
                        }
                        break;
                    }
                    case "response.output_item.added":
                    {
                        if (root.TryGetProperty("item"u8, out var item)
                            && item.ValueKind == JsonValueKind.Object
                            && string.Equals(GetString(item, "type"u8), "function_call", StringComparison.Ordinal))
                        {
                            var callId = GetString(item, "call_id"u8) ?? GetString(item, "id"u8);
                            var name = GetString(item, "name"u8);
                            if (!string.IsNullOrEmpty(callId) && !string.IsNullOrEmpty(name) && startedTools.Add(callId))
                            {
                                yield return new ProviderEvent.ToolCallStarted(callId, name, GetString(item, "arguments"u8), ParentToolCallId: null)
                                {
                                    InstanceId = instanceId,
                                    ThreadId = threadId,
                                    OwnerEpoch = ownerEpoch,
                                    RunId = runId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                };
                            }
                        }
                        break;
                    }
                    case "response.output_item.done":
                    {
                        if (root.TryGetProperty("item"u8, out var item)
                            && item.ValueKind == JsonValueKind.Object
                            && string.Equals(GetString(item, "type"u8), "function_call", StringComparison.Ordinal))
                        {
                            var callId = GetString(item, "call_id"u8) ?? GetString(item, "id"u8);
                            var name = GetString(item, "name"u8) ?? "unknown";
                            var args = GetString(item, "arguments"u8) ?? "{}";
                            if (!string.IsNullOrEmpty(callId))
                            {
                                transcript.ToolCalls.Add(new DirectApiToolCall(callId, name, args));
                                if (startedTools.Add(callId))
                                {
                                    yield return new ProviderEvent.ToolCallStarted(callId, name, args, ParentToolCallId: null)
                                    {
                                        InstanceId = instanceId,
                                        ThreadId = threadId,
                                        OwnerEpoch = ownerEpoch,
                                        RunId = runId,
                                        Sequence = nextSeq(),
                                        OccurredAt = _timeProvider.GetUtcNow(),
                                    };
                                }

                                yield return new ProviderEvent.ToolCallCompleted(callId, ToolCallOutcome.Succeeded, args)
                                {
                                    InstanceId = instanceId,
                                    ThreadId = threadId,
                                    OwnerEpoch = ownerEpoch,
                                    RunId = runId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                };
                            }
                        }
                        break;
                    }
                    case "response.completed":
                    case "response.incomplete":
                    {
                        var stopReason = string.Equals(eventType, "response.incomplete", StringComparison.Ordinal)
                            ? TurnStopReason.MaxTokens
                            : TurnStopReason.EndTurn;
                        if (root.TryGetProperty("response"u8, out var resp) && resp.ValueKind == JsonValueKind.Object)
                        {
                            transcript.ResponseId = GetString(resp, "id"u8) ?? transcript.ResponseId;
                            if (GetString(resp, "status"u8) is { Length: > 0 } status
                                && string.Equals(status, "incomplete", StringComparison.OrdinalIgnoreCase))
                            {
                                stopReason = TurnStopReason.MaxTokens;
                            }
                            if (resp.TryGetProperty("incomplete_details"u8, out var inc)
                                && inc.ValueKind == JsonValueKind.Object
                                && GetString(inc, "reason"u8) is { Length: > 0 } incReason)
                            {
                                stopReason = MapStopReason(incReason);
                            }
                            if (resp.TryGetProperty("usage"u8, out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
                            {
                                var usage = ParseResponsesUsage(usageEl, model);
                                transcript.Usage = usage;
                                var usedContext = usage.Input + usage.CacheRead + usage.CacheWrite;
                                yield return new ProviderEvent.UsageUpdated(usage, usedContext, contextWindowTokens)
                                {
                                    InstanceId = instanceId,
                                    ThreadId = threadId,
                                    OwnerEpoch = ownerEpoch,
                                    RunId = runId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                };
                            }
                        }

                        completed = true;
                        transcript.Completed = true;
                        yield return new ProviderEvent.TurnCompleted(transcript.Usage, stopReason)
                        {
                            InstanceId = instanceId,
                            ThreadId = threadId,
                            OwnerEpoch = ownerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        break;
                    }
                    case "response.failed":
                    case "error":
                    {
                        transcript.Failed = true;
                        var errObj = root.TryGetProperty("response"u8, out var respObj)
                            && respObj.ValueKind == JsonValueKind.Object
                            && respObj.TryGetProperty("error"u8, out var nestedErr)
                            ? nestedErr
                            : root.TryGetProperty("error"u8, out var topErr)
                                ? topErr
                                : root;
                        var message = GetString(errObj, "message"u8) ?? "Responses stream failed.";
                        var code = GetString(errObj, "code"u8) ?? GetString(errObj, "type"u8);
                        var kind = ClassifyFailure(code, message);
                        yield return new ProviderEvent.TurnFailed(kind, message, kind is ProviderFailureKind.RateLimited or ProviderFailureKind.Overloaded or ProviderFailureKind.Transport)
                        {
                            InstanceId = instanceId,
                            ThreadId = threadId,
                            OwnerEpoch = ownerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        yield break;
                    }
                    case "stream.aborted":
                    {
                        transcript.Failed = true;
                        var reason = GetString(root, "reason"u8) ?? "Stream aborted.";
                        yield return new ProviderEvent.TurnFailed(ProviderFailureKind.Cancelled, reason, Retryable: false)
                        {
                            InstanceId = instanceId,
                            ThreadId = threadId,
                            OwnerEpoch = ownerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        yield break;
                    }
                }
            }
        }

        if (!completed && !transcript.Failed)
        {
            transcript.Failed = true;
            yield return new ProviderEvent.TurnFailed(
                ProviderFailureKind.Transport,
                "Stream ended prematurely.",
                Retryable: true)
            {
                InstanceId = instanceId,
                ThreadId = threadId,
                OwnerEpoch = ownerEpoch,
                RunId = runId,
                Sequence = nextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }
    }

    private async IAsyncEnumerable<ProviderEvent> ParseAnthropicMessagesAsync(
        Stream stream,
        ModelRef model,
        ProviderInstanceId instanceId,
        ThreadId threadId,
        OwnerEpoch ownerEpoch,
        RunId runId,
        DirectApiTurnTranscript transcript,
        long? contextWindowTokens,
        Func<long> nextSeq,
        [EnumeratorCancellation] CancellationToken ct)
    {
        long inputTokens = 0;
        long cacheReadTokens = 0;
        long cacheWriteTokens = 0;
        long outputTokens = 0;
        var stopReason = TurnStopReason.EndTurn;
        var blocks = new Dictionary<int, ToolCallAccumulator>();
        var completed = false;

        using var reader = new Utf8SseFrameReader(stream, _maxSseLineChars, _maxSseFrameChars);
        while (await reader.ReadNextFrameAsync(ct).ConfigureAwait(false))
        {
            var data = reader.CurrentData;
            if (IsUtf8WhiteSpace(data.Span))
            {
                continue;
            }

            JsonDocument? doc = TryParseUtf8Json(data);

            if (doc is null)
            {
                transcript.Failed = true;
                yield return new ProviderEvent.TurnFailed(
                    ProviderFailureKind.Protocol,
                    "Malformed JSON in Anthropic Messages SSE frame.",
                    Retryable: false)
                {
                    InstanceId = instanceId,
                    ThreadId = threadId,
                    OwnerEpoch = ownerEpoch,
                    RunId = runId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                };
                yield break;
            }

            using (doc)
            {
                var root = doc.RootElement;
                if (root.ValueKind != JsonValueKind.Object)
                {
                    continue;
                }

                var eventType = !string.IsNullOrEmpty(reader.EventName)
                    ? reader.EventName
                    : GetString(root, "type"u8) ?? string.Empty;
                switch (eventType)
                {
                    case "message_start":
                    {
                        if (root.TryGetProperty("message"u8, out var msg) && msg.ValueKind == JsonValueKind.Object)
                        {
                            transcript.ResponseId = GetString(msg, "id"u8) ?? transcript.ResponseId;
                            if (msg.TryGetProperty("usage"u8, out var u) && u.ValueKind == JsonValueKind.Object)
                            {
                                inputTokens = Math.Max(0, GetLong(u, "input_tokens"u8) ?? 0);
                                cacheReadTokens = Math.Max(0, GetLong(u, "cache_read_input_tokens"u8) ?? 0);
                                cacheWriteTokens = Math.Max(0, GetLong(u, "cache_creation_input_tokens"u8) ?? 0);
                                outputTokens = Math.Max(0, GetLong(u, "output_tokens"u8) ?? 0);
                            }
                        }
                        break;
                    }
                    case "content_block_start":
                    {
                        var idx = GetInt(root, "index"u8) ?? 0;
                        if (root.TryGetProperty("content_block"u8, out var cb)
                            && cb.ValueKind == JsonValueKind.Object
                            && string.Equals(GetString(cb, "type"u8), "tool_use", StringComparison.Ordinal))
                        {
                            var id = GetString(cb, "id"u8) ?? $"tool_{idx}";
                            var name = GetString(cb, "name"u8) ?? "unknown";
                            var acc = new ToolCallAccumulator { Id = id, Name = name, Started = true };
                            blocks[idx] = acc;
                            yield return new ProviderEvent.ToolCallStarted(id, name, ArgumentsJson: null, ParentToolCallId: null)
                            {
                                InstanceId = instanceId,
                                ThreadId = threadId,
                                OwnerEpoch = ownerEpoch,
                                RunId = runId,
                                Sequence = nextSeq(),
                                OccurredAt = _timeProvider.GetUtcNow(),
                            };
                        }
                        break;
                    }
                    case "content_block_delta":
                    {
                        var idx = GetInt(root, "index"u8) ?? 0;
                        if (root.TryGetProperty("delta"u8, out var delta) && delta.ValueKind == JsonValueKind.Object)
                        {
                            var deltaType = GetString(delta, "type"u8);
                            if (string.Equals(deltaType, "text_delta", StringComparison.Ordinal))
                            {
                                var text = GetString(delta, "text"u8);
                                if (!string.IsNullOrEmpty(text))
                                {
                                    transcript.AssistantText.Append(text);
                                    yield return new ProviderEvent.TextDelta(text, transcript.ResponseId)
                                    {
                                        InstanceId = instanceId,
                                        ThreadId = threadId,
                                        OwnerEpoch = ownerEpoch,
                                        RunId = runId,
                                        Sequence = nextSeq(),
                                        OccurredAt = _timeProvider.GetUtcNow(),
                                    };
                                }
                            }
                            else if (string.Equals(deltaType, "thinking_delta", StringComparison.Ordinal))
                            {
                                var thinking = GetString(delta, "thinking"u8);
                                if (!string.IsNullOrEmpty(thinking))
                                {
                                    transcript.ReasoningText.Append(thinking);
                                    yield return new ProviderEvent.ReasoningDelta(thinking)
                                    {
                                        InstanceId = instanceId,
                                        ThreadId = threadId,
                                        OwnerEpoch = ownerEpoch,
                                        RunId = runId,
                                        Sequence = nextSeq(),
                                        OccurredAt = _timeProvider.GetUtcNow(),
                                    };
                                }
                            }
                            else if (string.Equals(deltaType, "input_json_delta", StringComparison.Ordinal)
                                     && blocks.TryGetValue(idx, out var acc)
                                     && GetString(delta, "partial_json"u8) is { } partial)
                            {
                                acc.Arguments.Append(partial);
                            }
                        }
                        break;
                    }
                    case "content_block_stop":
                    {
                        var idx = GetInt(root, "index"u8) ?? 0;
                        if (blocks.TryGetValue(idx, out var acc) && !string.IsNullOrEmpty(acc.Id) && !string.IsNullOrEmpty(acc.Name))
                        {
                            var args = acc.Arguments.Length > 0 ? acc.Arguments.ToString() : "{}";
                            transcript.ToolCalls.Add(new DirectApiToolCall(acc.Id, acc.Name, args));
                            yield return new ProviderEvent.ToolCallCompleted(acc.Id, ToolCallOutcome.Succeeded, args)
                            {
                                InstanceId = instanceId,
                                ThreadId = threadId,
                                OwnerEpoch = ownerEpoch,
                                RunId = runId,
                                Sequence = nextSeq(),
                                OccurredAt = _timeProvider.GetUtcNow(),
                            };
                        }
                        break;
                    }
                    case "message_delta":
                    {
                        if (root.TryGetProperty("delta"u8, out var d) && d.ValueKind == JsonValueKind.Object)
                        {
                            if (GetString(d, "stop_reason"u8) is { } sr)
                            {
                                stopReason = MapStopReason(sr);
                            }
                        }
                        if (root.TryGetProperty("usage"u8, out var u) && u.ValueKind == JsonValueKind.Object)
                        {
                            if (GetLong(u, "output_tokens"u8) is { } outTok)
                            {
                                outputTokens = Math.Max(0, outTok);
                            }
                        }
                        break;
                    }
                    case "message_stop":
                    {
                        var cost = EstimateCostSafe(model, inputTokens + cacheWriteTokens, cacheReadTokens, outputTokens);
                        var usage = new ContractsTokenUsage(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, Reasoning: 0, cost);
                        transcript.Usage = usage;
                        yield return new ProviderEvent.UsageUpdated(usage, inputTokens + cacheReadTokens + cacheWriteTokens, contextWindowTokens)
                        {
                            InstanceId = instanceId,
                            ThreadId = threadId,
                            OwnerEpoch = ownerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };

                        completed = true;
                        transcript.Completed = true;
                        yield return new ProviderEvent.TurnCompleted(usage, stopReason)
                        {
                            InstanceId = instanceId,
                            ThreadId = threadId,
                            OwnerEpoch = ownerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        break;
                    }
                    case "error":
                    {
                        transcript.Failed = true;
                        var errObj = root.TryGetProperty("error"u8, out var nested) && nested.ValueKind == JsonValueKind.Object ? nested : root;
                        var message = GetString(errObj, "message"u8) ?? "Anthropic stream error.";
                        var code = GetString(errObj, "type"u8);
                        var kind = ClassifyFailure(code, message);
                        yield return new ProviderEvent.TurnFailed(kind, message, kind is ProviderFailureKind.RateLimited or ProviderFailureKind.Overloaded or ProviderFailureKind.Transport)
                        {
                            InstanceId = instanceId,
                            ThreadId = threadId,
                            OwnerEpoch = ownerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                        yield break;
                    }
                }
            }
        }

        if (!completed && !transcript.Failed)
        {
            transcript.Failed = true;
            yield return new ProviderEvent.TurnFailed(
                ProviderFailureKind.Transport,
                "Stream ended prematurely.",
                Retryable: true)
            {
                InstanceId = instanceId,
                ThreadId = threadId,
                OwnerEpoch = ownerEpoch,
                RunId = runId,
                Sequence = nextSeq(),
                OccurredAt = _timeProvider.GetUtcNow(),
            };
        }
    }

    private ContractsTokenUsage ParseOpenAiChatUsage(JsonElement usageEl, ModelRef model)
    {
        var promptTokens = Math.Max(0, GetLong(usageEl, "prompt_tokens"u8) ?? 0);
        var rawOutput = Math.Max(0, GetLong(usageEl, "completion_tokens"u8) ?? 0);
        var cacheHit = GetLong(usageEl, "prompt_cache_hit_tokens"u8);
        if (cacheHit is null && usageEl.TryGetProperty("prompt_tokens_details"u8, out var ptd) && ptd.ValueKind == JsonValueKind.Object)
        {
            cacheHit = GetLong(ptd, "cached_tokens"u8);
        }

        var cacheRead = Math.Max(0, cacheHit ?? 0);
        var cacheMiss = Math.Max(0, GetLong(usageEl, "prompt_cache_miss_tokens"u8) ?? Math.Max(0, promptTokens - cacheRead));
        var reasoning = 0L;
        if (usageEl.TryGetProperty("completion_tokens_details"u8, out var ctd) && ctd.ValueKind == JsonValueKind.Object)
        {
            reasoning = Math.Max(0, GetLong(ctd, "reasoning_tokens"u8) ?? 0);
        }

        var output = rawOutput >= reasoning ? Math.Max(0, rawOutput - reasoning) : rawOutput;
        var cost = EstimateCostSafe(model, cacheMiss, cacheRead, rawOutput);
        return new ContractsTokenUsage(cacheMiss, output, cacheRead, CacheWrite: 0, reasoning, cost);
    }

    private ContractsTokenUsage ParseResponsesUsage(JsonElement usageEl, ModelRef model)
    {
        var inputTokens = Math.Max(0, GetLong(usageEl, "input_tokens"u8) ?? 0);
        var rawOutput = Math.Max(0, GetLong(usageEl, "output_tokens"u8) ?? 0);
        var cacheRead = 0L;
        if (usageEl.TryGetProperty("input_tokens_details"u8, out var itd) && itd.ValueKind == JsonValueKind.Object)
        {
            cacheRead = Math.Max(0, GetLong(itd, "cached_tokens"u8) ?? 0);
        }

        var reasoning = 0L;
        if (usageEl.TryGetProperty("output_tokens_details"u8, out var otd) && otd.ValueKind == JsonValueKind.Object)
        {
            reasoning = Math.Max(0, GetLong(otd, "reasoning_tokens"u8) ?? 0);
        }

        var cacheMiss = Math.Max(0, inputTokens - cacheRead);
        var output = rawOutput >= reasoning ? Math.Max(0, rawOutput - reasoning) : rawOutput;
        var cost = EstimateCostSafe(model, cacheMiss, cacheRead, rawOutput);
        return new ContractsTokenUsage(cacheMiss, output, cacheRead, CacheWrite: 0, reasoning, cost);
    }

    private decimal EstimateCostSafe(ModelRef model, long cacheMissInputTokens, long cacheHitInputTokens, long outputTokens)
    {
        var now = _timeProvider.GetUtcNow();
        var today = DateOnly.FromDateTime(now.UtcDateTime);
        if (!_pricing.TryGet(model, today, out _))
        {
            return 0m;
        }

        return _pricing.EstimateCostUsd(model, now, new PricingTokenUsage(cacheMissInputTokens, cacheHitInputTokens, outputTokens));
    }

    public static (string Message, string? Code) ParseErrorBody(string? body, int statusCode)
    {
        if (!string.IsNullOrWhiteSpace(body))
        {
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object
                    && doc.RootElement.TryGetProperty("error"u8, out var err)
                    && err.ValueKind == JsonValueKind.Object)
                {
                    var message = GetString(err, "message"u8) ?? $"HTTP {statusCode}";
                    var code = GetString(err, "code"u8) ?? GetString(err, "type"u8);
                    return (message, code);
                }
            }
            catch (JsonException)
            {
                // Fall back to sanitized status description below.
            }
        }

        return ($"Direct API returned HTTP {statusCode}.", null);
    }

    public static ProviderFailureKind ClassifyFailure(string? code, string? message)
    {
        if (!string.IsNullOrEmpty(code))
        {
            if (code.Contains("rate_limit", StringComparison.OrdinalIgnoreCase) || string.Equals(code, "429", StringComparison.Ordinal))
            {
                return ProviderFailureKind.RateLimited;
            }
            if (code.Contains("overloaded", StringComparison.OrdinalIgnoreCase) || string.Equals(code, "529", StringComparison.Ordinal))
            {
                return ProviderFailureKind.Overloaded;
            }
            if (code.Contains("auth", StringComparison.OrdinalIgnoreCase) || code.Contains("invalid_api_key", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.Authentication;
            }
            if (code.Contains("context_length", StringComparison.OrdinalIgnoreCase) || code.Contains("context_overflow", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.ContextOverflow;
            }
        }

        if (!string.IsNullOrEmpty(message))
        {
            if (message.Contains("rate limit", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.RateLimited;
            }
            if (message.Contains("overloaded", StringComparison.OrdinalIgnoreCase))
            {
                return ProviderFailureKind.Overloaded;
            }
        }

        return ProviderFailureKind.Unknown;
    }

    private static TurnStopReason MapStopReason(string finishReason) => finishReason switch
    {
        "length" or "max_tokens" or "max_output_tokens" or "incomplete" => TurnStopReason.MaxTokens,
        "stop" or "end_turn" or "tool_calls" or "tool_use" => TurnStopReason.EndTurn,
        _ => TurnStopReason.EndTurn,
    };

    private static bool TryGetHeader(HttpResponseHeaders headers, string name, out string? value)
    {
        if (headers.TryGetValues(name, out var values))
        {
            value = values.FirstOrDefault();
            return value is not null;
        }

        value = null;
        return false;
    }

    private static int? TryParseInt(HttpResponseHeaders headers, string name) =>
        TryGetHeader(headers, name, out var text) && int.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : null;

    private static long? TryParseLong(HttpResponseHeaders headers, string name) =>
        TryGetHeader(headers, name, out var text) && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : null;

    private static string? GetString(JsonElement obj, ReadOnlySpan<byte> name)
    {
        if (!obj.TryGetProperty(name, out var prop) || prop.ValueKind != JsonValueKind.String)
        {
            return null;
        }

        try
        {
            return prop.GetString();
        }
        catch (InvalidOperationException ex) when (ex is not ObjectDisposedException)
        {
            throw new JsonException("Malformed JSON string.", ex);
        }
    }

    private static int? GetInt(JsonElement obj, ReadOnlySpan<byte> name) =>
        obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out var v) ? v : null;

    private static long? GetLong(JsonElement obj, ReadOnlySpan<byte> name) =>
        obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out var v) ? v : null;

    private static bool IsUtf8WhiteSpace(ReadOnlySpan<byte> utf8)
    {
        foreach (var b in utf8)
        {
            if (b > 0x20)
            {
                if (b >= 0x80)
                {
                    return string.IsNullOrWhiteSpace(Encoding.UTF8.GetString(utf8));
                }

                return false;
            }

            if (b is not (byte)' ' and not (byte)'\t' and not (byte)'\n' and not (byte)'\r' and not (byte)'\v' and not (byte)'\f')
            {
                return false;
            }
        }

        return true;
    }

    private sealed class ToolCallAccumulator
    {
        public string? Id { get; set; }
        public string? Name { get; set; }
        public StringBuilder Arguments { get; } = new();
        public bool Started { get; set; }
    }

    private static JsonDocument? TryParseUtf8Json(ReadOnlyMemory<byte> data)
    {
        if (!System.Text.Unicode.Utf8.IsValid(data.Span))
        {
            return null;
        }

        try
        {
            return JsonDocument.Parse(data);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private sealed class SseFrameTooLargeException(string message) : IOException(message);

    /// <summary>
    /// Pooled UTF-8 SSE frame reader with a zero-copy single-line <c>data:</c> fast path,
    /// avoiding per-line substring/StringBuilder allocations and UTF-8/UTF-16/UTF-8 round-trips
    /// while preserving CRLF/LF/CR framing, multi-line <c>data:</c> joining, and strict line/frame caps.
    /// </summary>
    private sealed class Utf8SseFrameReader : IDisposable
    {
        private const int DefaultBufferSize = 8192;
        private static ReadOnlySpan<byte> Utf8Bom => [0xEF, 0xBB, 0xBF];

        private readonly Stream _stream;
        private readonly int _maxLineChars;
        private readonly int _maxFrameChars;
        private byte[]? _readBuffer;
        private int _pos;
        private int _len;
        private bool _bomChecked;
        private int _bomMatched;
        private bool _pendingLfAfterCr;
        private bool _eof;

        private byte[]? _lineBuffer;
        private int _lineBufferLen;

        private byte[]? _frameBuffer;
        private int _frameBufferLen;

        private string? _eventName;
        private string? _eventId;
        private bool _hasSingleDataInReadBuffer;
        private int _singleDataStart;
        private int _singleDataLen;
        private bool _hasFrameInFrameBuffer;

        public Utf8SseFrameReader(Stream stream, int maxLineChars, int maxFrameChars)
        {
            _stream = stream;
            _maxLineChars = maxLineChars;
            _maxFrameChars = maxFrameChars;
            _readBuffer = ArrayPool<byte>.Shared.Rent(DefaultBufferSize);
        }

        public string? EventName => _eventName;

        public ReadOnlyMemory<byte> CurrentData => _hasSingleDataInReadBuffer
            ? _readBuffer.AsMemory(_singleDataStart, _singleDataLen)
            : _hasFrameInFrameBuffer
                ? _frameBuffer.AsMemory(0, _frameBufferLen)
                : ReadOnlyMemory<byte>.Empty;

        public SseFrame MaterializeFrame()
        {
            var dataSpan = CurrentData.Span;
            string data;
            if (dataSpan.Length == 0)
            {
                data = string.Empty;
            }
            else if (dataSpan.SequenceEqual("[DONE]"u8))
            {
                data = "[DONE]";
            }
            else
            {
                data = Encoding.UTF8.GetString(dataSpan);
            }

            return new SseFrame(_eventName, _eventId, data);
        }

        public async ValueTask<bool> ReadNextFrameAsync(CancellationToken ct)
        {
            _eventName = null;
            _eventId = null;
            _hasSingleDataInReadBuffer = false;
            _singleDataStart = 0;
            _singleDataLen = 0;
            _hasFrameInFrameBuffer = false;
            _frameBufferLen = 0;

            if (_eof)
            {
                return false;
            }

            while (true)
            {
                ct.ThrowIfCancellationRequested();
                _lineBufferLen = 0;

                while (true)
                {
                    if (_pos >= _len)
                    {
                        if (_hasSingleDataInReadBuffer)
                        {
                            SpillSingleDataToFrameBuffer();
                        }

                        _len = await _stream.ReadAsync(_readBuffer.AsMemory(), ct).ConfigureAwait(false);
                        _pos = 0;
                        if (_len == 0)
                        {
                            _eof = true;
                            if (!_bomChecked)
                            {
                                _bomChecked = true;
                                if (_bomMatched > 0)
                                {
                                    AppendToLineBuffer(Utf8Bom[.._bomMatched], isCompleteLine: true);
                                    _bomMatched = 0;
                                }
                            }

                            if (_lineBufferLen > 0)
                            {
                                var finalLine = _lineBuffer.AsSpan(0, _lineBufferLen);
                                if (ExceedsCharLimit(finalLine, _maxLineChars))
                                {
                                    throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                                }

                                ProcessLine(finalLine, lineInReadBuffer: false, readBufferOffset: 0);
                            }

                            return _hasSingleDataInReadBuffer || _hasFrameInFrameBuffer;
                        }

                        if (!_bomChecked)
                        {
                            var bom = Utf8Bom;
                            while (_pos < _len && _bomMatched < bom.Length)
                            {
                                if (_readBuffer![_pos] == bom[_bomMatched])
                                {
                                    _pos++;
                                    _bomMatched++;
                                }
                                else
                                {
                                    _bomChecked = true;
                                    if (_bomMatched > 0)
                                    {
                                        AppendToLineBuffer(bom[.._bomMatched], isCompleteLine: false);
                                        _bomMatched = 0;
                                    }

                                    break;
                                }
                            }

                            if (_bomMatched == bom.Length)
                            {
                                _bomChecked = true;
                                _bomMatched = 0;
                            }

                            if (_pos >= _len)
                            {
                                continue;
                            }
                        }
                    }

                    if (_pendingLfAfterCr)
                    {
                        _pendingLfAfterCr = false;
                        if (_readBuffer![_pos] == (byte)'\n')
                        {
                            _pos++;
                            if (_pos >= _len)
                            {
                                continue;
                            }
                        }
                    }

                    var start = _pos;
                    var searchSpan = _readBuffer.AsSpan(start, _len - start);
                    var rel = searchSpan.IndexOfAny((byte)'\n', (byte)'\r');
                    if (rel >= 0)
                    {
                        var termIndex = start + rel;
                        var termByte = _readBuffer![termIndex];
                        _pos = termIndex + 1;
                        if (termByte == (byte)'\r')
                        {
                            if (_pos < _len)
                            {
                                if (_readBuffer[_pos] == (byte)'\n')
                                {
                                    _pos++;
                                }
                            }
                            else
                            {
                                _pendingLfAfterCr = true;
                            }
                        }

                        if (_lineBufferLen == 0)
                        {
                            var lineSpan = _readBuffer.AsSpan(start, rel);
                            if (ExceedsCharLimit(lineSpan, _maxLineChars))
                            {
                                throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                            }

                            if (lineSpan.Length == 0)
                            {
                                if (_hasSingleDataInReadBuffer || _hasFrameInFrameBuffer)
                                {
                                    return true;
                                }

                                break;
                            }

                            ProcessLine(lineSpan, lineInReadBuffer: true, readBufferOffset: start);
                            break;
                        }

                        if (rel > 0)
                        {
                            AppendToLineBuffer(_readBuffer.AsSpan(start, rel), isCompleteLine: true);
                        }
                        else if (ExceedsCharLimit(_lineBuffer.AsSpan(0, _lineBufferLen), _maxLineChars))
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }

                        ProcessLine(_lineBuffer.AsSpan(0, _lineBufferLen), lineInReadBuffer: false, readBufferOffset: 0);
                        break;
                    }

                    AppendToLineBuffer(searchSpan, isCompleteLine: false);
                    _pos = _len;
                }
            }
        }

        private void ProcessLine(ReadOnlySpan<byte> line, bool lineInReadBuffer, int readBufferOffset)
        {
            if (line.Length == 0 || line[0] == (byte)':')
            {
                return;
            }

            var colon = line.IndexOf((byte)':');
            ReadOnlySpan<byte> field;
            ReadOnlySpan<byte> value;
            int valueOffsetInLine;
            if (colon < 0)
            {
                field = line;
                value = ReadOnlySpan<byte>.Empty;
                valueOffsetInLine = line.Length;
            }
            else
            {
                field = line[..colon];
                var start = colon + 1;
                if (start < line.Length && line[start] == (byte)' ')
                {
                    start++;
                }

                value = line[start..];
                valueOffsetInLine = start;
            }

            if (field.SequenceEqual("data"u8))
            {
                if (!_hasSingleDataInReadBuffer && !_hasFrameInFrameBuffer)
                {
                    if (ExceedsCharLimit(value, _maxFrameChars))
                    {
                        throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                    }

                    if (lineInReadBuffer)
                    {
                        _hasSingleDataInReadBuffer = true;
                        _singleDataStart = readBufferOffset + valueOffsetInLine;
                        _singleDataLen = value.Length;
                    }
                    else
                    {
                        EnsureFrameBufferCapacity(value.Length);
                        if (value.Length > 0)
                        {
                            value.CopyTo(_frameBuffer);
                        }

                        _frameBufferLen = value.Length;
                        _hasFrameInFrameBuffer = true;
                    }
                }
                else
                {
                    if (_hasSingleDataInReadBuffer)
                    {
                        SpillSingleDataToFrameBuffer();
                    }

                    var candidateBytes = (long)_frameBufferLen + 1 + value.Length;
                    if (candidateBytes > _maxFrameChars)
                    {
                        var hardMaxBytes = Math.Min((long)_maxFrameChars * 3, Array.MaxLength);
                        if (candidateBytes > hardMaxBytes)
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }

                        var existingChars = Encoding.UTF8.GetCharCount(_frameBuffer.AsSpan(0, _frameBufferLen));
                        var valueChars = Encoding.UTF8.GetCharCount(value);
                        if ((long)existingChars + 1 + valueChars > _maxFrameChars)
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }
                    }

                    EnsureFrameBufferCapacity(_frameBufferLen + 1 + value.Length);
                    _frameBuffer![_frameBufferLen++] = (byte)'\n';
                    if (value.Length > 0)
                    {
                        value.CopyTo(_frameBuffer.AsSpan(_frameBufferLen));
                        _frameBufferLen += value.Length;
                    }
                }
            }
            else if (field.SequenceEqual("event"u8))
            {
                _eventName = ParseEventName(value);
            }
            else if (field.SequenceEqual("id"u8))
            {
                _eventId = value.Length == 0 ? string.Empty : Encoding.UTF8.GetString(value);
            }
        }

        private void AppendToLineBuffer(ReadOnlySpan<byte> chunk, bool isCompleteLine)
        {
            var hadPriorBytes = _lineBufferLen > 0;
            var newLen = (long)_lineBufferLen + chunk.Length;
            var hardMaxBytes = Math.Min((long)_maxLineChars * 3, Array.MaxLength);
            if (newLen > hardMaxBytes)
            {
                throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
            }

            if (!hadPriorBytes && chunk.Length > _maxLineChars)
            {
                var checkLen = isCompleteLine ? chunk.Length : TrimTrailingIncompleteUtf8(chunk);
                if (checkLen > _maxLineChars && Encoding.UTF8.GetCharCount(chunk[..checkLen]) > _maxLineChars)
                {
                    throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                }
            }

            EnsureLineBufferCapacity((int)newLen);
            chunk.CopyTo(_lineBuffer.AsSpan(_lineBufferLen));
            _lineBufferLen += chunk.Length;

            if (hadPriorBytes && _lineBufferLen > _maxLineChars)
            {
                var lineSpan = _lineBuffer.AsSpan(0, _lineBufferLen);
                var checkLen = isCompleteLine ? lineSpan.Length : TrimTrailingIncompleteUtf8(lineSpan);
                if (checkLen > _maxLineChars && Encoding.UTF8.GetCharCount(lineSpan[..checkLen]) > _maxLineChars)
                {
                    throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                }
            }
        }

        private void SpillSingleDataToFrameBuffer()
        {
            EnsureFrameBufferCapacity(_singleDataLen);
            if (_singleDataLen > 0)
            {
                _readBuffer.AsSpan(_singleDataStart, _singleDataLen).CopyTo(_frameBuffer);
            }

            _frameBufferLen = _singleDataLen;
            _hasSingleDataInReadBuffer = false;
            _hasFrameInFrameBuffer = true;
        }

        private void EnsureLineBufferCapacity(int required)
        {
            if (_lineBuffer is not null && _lineBuffer.Length >= required)
            {
                return;
            }

            var nextSize = Math.Max(DefaultBufferSize, required);
            if (_lineBuffer is not null)
            {
                nextSize = (int)Math.Min(Math.Max((long)nextSize, (long)_lineBuffer.Length * 2), Array.MaxLength);
            }

            var next = ArrayPool<byte>.Shared.Rent(nextSize);
            if (_lineBuffer is not null)
            {
                if (_lineBufferLen > 0)
                {
                    _lineBuffer.AsSpan(0, _lineBufferLen).CopyTo(next);
                }

                ArrayPool<byte>.Shared.Return(_lineBuffer);
            }

            _lineBuffer = next;
        }

        private void EnsureFrameBufferCapacity(int required)
        {
            if (_frameBuffer is not null && _frameBuffer.Length >= required)
            {
                return;
            }

            var nextSize = Math.Max(DefaultBufferSize, required);
            if (_frameBuffer is not null)
            {
                nextSize = (int)Math.Min(Math.Max((long)nextSize, (long)_frameBuffer.Length * 2), Array.MaxLength);
            }

            var next = ArrayPool<byte>.Shared.Rent(nextSize);
            if (_frameBuffer is not null)
            {
                if (_frameBufferLen > 0)
                {
                    _frameBuffer.AsSpan(0, _frameBufferLen).CopyTo(next);
                }

                ArrayPool<byte>.Shared.Return(_frameBuffer);
            }

            _frameBuffer = next;
        }

        private static bool ExceedsCharLimit(ReadOnlySpan<byte> utf8, int maxChars)
        {
            if (utf8.Length <= maxChars)
            {
                return false;
            }

            var hardMaxBytes = Math.Min((long)maxChars * 3, int.MaxValue);
            if (utf8.Length > hardMaxBytes)
            {
                return true;
            }

            return Encoding.UTF8.GetCharCount(utf8) > maxChars;
        }

        private static int TrimTrailingIncompleteUtf8(ReadOnlySpan<byte> span)
        {
            var len = span.Length;
            var back = Math.Min(3, len);
            for (var i = 1; i <= back; i++)
            {
                var b = span[len - i];
                if ((b & 0x80) == 0)
                {
                    return len;
                }

                if ((b & 0xC0) != 0x80)
                {
                    var expectedLen = (b & 0xE0) == 0xC0 ? 2
                        : (b & 0xF0) == 0xE0 ? 3
                        : (b & 0xF8) == 0xF0 ? 4
                        : 1;
                    return i < expectedLen ? len - i : len;
                }
            }

            return len;
        }

        private static string ParseEventName(ReadOnlySpan<byte> value)
        {
            if (value.Length == 0)
            {
                return string.Empty;
            }

            if (value.SequenceEqual("content_block_delta"u8)) return "content_block_delta";
            if (value.SequenceEqual("response.output_text.delta"u8)) return "response.output_text.delta";
            if (value.SequenceEqual("content_block_start"u8)) return "content_block_start";
            if (value.SequenceEqual("content_block_stop"u8)) return "content_block_stop";
            if (value.SequenceEqual("message_start"u8)) return "message_start";
            if (value.SequenceEqual("message_delta"u8)) return "message_delta";
            if (value.SequenceEqual("message_stop"u8)) return "message_stop";
            if (value.SequenceEqual("ping"u8)) return "ping";
            if (value.SequenceEqual("error"u8)) return "error";
            if (value.SequenceEqual("response.created"u8)) return "response.created";
            if (value.SequenceEqual("response.reasoning.delta"u8)) return "response.reasoning.delta";
            if (value.SequenceEqual("response.reasoning_summary_text.delta"u8)) return "response.reasoning_summary_text.delta";
            if (value.SequenceEqual("response.output_item.added"u8)) return "response.output_item.added";
            if (value.SequenceEqual("response.output_item.done"u8)) return "response.output_item.done";
            if (value.SequenceEqual("response.completed"u8)) return "response.completed";
            if (value.SequenceEqual("response.incomplete"u8)) return "response.incomplete";
            if (value.SequenceEqual("response.failed"u8)) return "response.failed";
            if (value.SequenceEqual("stream.aborted"u8)) return "stream.aborted";

            return Encoding.UTF8.GetString(value);
        }

        public void Dispose()
        {
            if (_readBuffer is not null)
            {
                ArrayPool<byte>.Shared.Return(_readBuffer);
                _readBuffer = null;
            }

            if (_lineBuffer is not null)
            {
                ArrayPool<byte>.Shared.Return(_lineBuffer);
                _lineBuffer = null;
            }

            if (_frameBuffer is not null)
            {
                ArrayPool<byte>.Shared.Return(_frameBuffer);
                _frameBuffer = null;
            }
        }
    }
}
