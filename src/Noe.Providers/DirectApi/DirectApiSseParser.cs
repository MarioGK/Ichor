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

        using var reader = new StreamReader(stream, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, bufferSize: 4096, leaveOpen: true);
        var lineReader = new BoundedLineReader(reader, maxLineChars);
        string? eventName = null;
        string? eventId = null;
        StringBuilder? dataBuilder = null;

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            var line = await lineReader.ReadLineAsync(ct).ConfigureAwait(false);
            if (line is null)
            {
                if (dataBuilder is not null)
                {
                    yield return new SseFrame(eventName, eventId, dataBuilder.ToString());
                }
                yield break;
            }

            if (line.Length == 0)
            {
                if (dataBuilder is not null)
                {
                    yield return new SseFrame(eventName, eventId, dataBuilder.ToString());
                    eventName = null;
                    eventId = null;
                    dataBuilder = null;
                }
                continue;
            }

            if (line[0] == ':')
            {
                continue;
            }

            var colon = line.IndexOf(':');
            string field;
            string value;
            if (colon < 0)
            {
                field = line;
                value = string.Empty;
            }
            else
            {
                field = line[..colon];
                var start = colon + 1;
                if (start < line.Length && line[start] == ' ')
                {
                    start++;
                }
                value = line[start..];
            }

            switch (field)
            {
                case "event":
                    eventName = value;
                    break;
                case "id":
                    eventId = value;
                    break;
                case "data":
                    if (dataBuilder is null)
                    {
                        if (value.Length > maxFrameChars)
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }
                        dataBuilder = new StringBuilder(value);
                    }
                    else
                    {
                        if (dataBuilder.Length + 1 + value.Length > maxFrameChars)
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }
                        dataBuilder.Append('\n').Append(value);
                    }
                    break;
            }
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

        await foreach (var frame in ReadFramesAsync(stream, _maxSseLineChars, _maxSseFrameChars, ct).ConfigureAwait(false))
        {
            if (string.Equals(frame.Data, "[DONE]", StringComparison.Ordinal))
            {
                sawDone = true;
                break;
            }

            if (string.IsNullOrWhiteSpace(frame.Data))
            {
                continue;
            }

            JsonDocument? doc = null;
            try
            {
                doc = JsonDocument.Parse(frame.Data);
            }
            catch (JsonException)
            {
                // Handled outside catch block.
            }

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

                var id = GetString(root, "id");
                if (!string.IsNullOrEmpty(id) && transcript.ResponseId is null)
                {
                    transcript.ResponseId = id;
                }

                if (root.TryGetProperty("error", out var errorEl) && errorEl.ValueKind == JsonValueKind.Object)
                {
                    transcript.Failed = true;
                    var message = GetString(errorEl, "message") ?? "Direct API stream error.";
                    var code = GetString(errorEl, "code") ?? GetString(errorEl, "type");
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

                if (root.TryGetProperty("choices", out var choices) && choices.ValueKind == JsonValueKind.Array && choices.GetArrayLength() > 0)
                {
                    var choice = choices[0];
                    if (choice.TryGetProperty("delta", out var delta) && delta.ValueKind == JsonValueKind.Object)
                    {
                        if (GetString(delta, "reasoning_content") is { Length: > 0 } reasoning)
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

                        if (GetString(delta, "content") is { Length: > 0 } content)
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

                        if (delta.TryGetProperty("tool_calls", out var toolCalls) && toolCalls.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var tc in toolCalls.EnumerateArray())
                            {
                                var idx = GetInt(tc, "index") ?? 0;
                                if (!pendingTools.TryGetValue(idx, out var acc))
                                {
                                    acc = new ToolCallAccumulator();
                                    pendingTools[idx] = acc;
                                }

                                if (GetString(tc, "id") is { Length: > 0 } tcId)
                                {
                                    acc.Id = tcId;
                                }

                                if (tc.TryGetProperty("function", out var fn) && fn.ValueKind == JsonValueKind.Object)
                                {
                                    if (GetString(fn, "name") is { Length: > 0 } name)
                                    {
                                        acc.Name = name;
                                    }

                                    if (GetString(fn, "arguments") is { } args)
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

                    if (GetString(choice, "finish_reason") is { Length: > 0 } finish)
                    {
                        sawFinishReason = true;
                        stopReason = MapStopReason(finish);
                    }
                }

                if (root.TryGetProperty("usage", out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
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

        await foreach (var frame in ReadFramesAsync(stream, _maxSseLineChars, _maxSseFrameChars, ct).ConfigureAwait(false))
        {
            if (string.Equals(frame.Data, "[DONE]", StringComparison.Ordinal) || string.IsNullOrWhiteSpace(frame.Data))
            {
                continue;
            }

            JsonDocument? doc = null;
            try
            {
                doc = JsonDocument.Parse(frame.Data);
            }
            catch (JsonException)
            {
                // Handled outside catch block.
            }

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

                var eventType = !string.IsNullOrEmpty(frame.Event)
                    ? frame.Event
                    : GetString(root, "type") ?? string.Empty;
                switch (eventType)
                {
                    case "response.created":
                    {
                        if (root.TryGetProperty("response", out var resp) && resp.ValueKind == JsonValueKind.Object)
                        {
                            transcript.ResponseId = GetString(resp, "id") ?? transcript.ResponseId;
                        }
                        break;
                    }
                    case "response.output_text.delta":
                    {
                        var delta = GetString(root, "delta");
                        var itemId = GetString(root, "item_id");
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
                        var delta = GetString(root, "delta");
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
                        if (root.TryGetProperty("item", out var item)
                            && item.ValueKind == JsonValueKind.Object
                            && string.Equals(GetString(item, "type"), "function_call", StringComparison.Ordinal))
                        {
                            var callId = GetString(item, "call_id") ?? GetString(item, "id");
                            var name = GetString(item, "name");
                            if (!string.IsNullOrEmpty(callId) && !string.IsNullOrEmpty(name) && startedTools.Add(callId))
                            {
                                yield return new ProviderEvent.ToolCallStarted(callId, name, GetString(item, "arguments"), ParentToolCallId: null)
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
                        if (root.TryGetProperty("item", out var item)
                            && item.ValueKind == JsonValueKind.Object
                            && string.Equals(GetString(item, "type"), "function_call", StringComparison.Ordinal))
                        {
                            var callId = GetString(item, "call_id") ?? GetString(item, "id");
                            var name = GetString(item, "name") ?? "unknown";
                            var args = GetString(item, "arguments") ?? "{}";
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
                        if (root.TryGetProperty("response", out var resp) && resp.ValueKind == JsonValueKind.Object)
                        {
                            transcript.ResponseId = GetString(resp, "id") ?? transcript.ResponseId;
                            if (GetString(resp, "status") is { Length: > 0 } status
                                && string.Equals(status, "incomplete", StringComparison.OrdinalIgnoreCase))
                            {
                                stopReason = TurnStopReason.MaxTokens;
                            }
                            if (resp.TryGetProperty("incomplete_details", out var inc)
                                && inc.ValueKind == JsonValueKind.Object
                                && GetString(inc, "reason") is { Length: > 0 } incReason)
                            {
                                stopReason = MapStopReason(incReason);
                            }
                            if (resp.TryGetProperty("usage", out var usageEl) && usageEl.ValueKind == JsonValueKind.Object)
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
                        var errObj = root.TryGetProperty("response", out var respObj)
                            && respObj.ValueKind == JsonValueKind.Object
                            && respObj.TryGetProperty("error", out var nestedErr)
                            ? nestedErr
                            : root.TryGetProperty("error", out var topErr)
                                ? topErr
                                : root;
                        var message = GetString(errObj, "message") ?? "Responses stream failed.";
                        var code = GetString(errObj, "code") ?? GetString(errObj, "type");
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
                        var reason = GetString(root, "reason") ?? "Stream aborted.";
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

        await foreach (var frame in ReadFramesAsync(stream, _maxSseLineChars, _maxSseFrameChars, ct).ConfigureAwait(false))
        {
            if (string.IsNullOrWhiteSpace(frame.Data))
            {
                continue;
            }

            JsonDocument? doc = null;
            try
            {
                doc = JsonDocument.Parse(frame.Data);
            }
            catch (JsonException)
            {
                // Handled outside catch block.
            }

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

                var eventType = !string.IsNullOrEmpty(frame.Event)
                    ? frame.Event
                    : GetString(root, "type") ?? string.Empty;
                switch (eventType)
                {
                    case "message_start":
                    {
                        if (root.TryGetProperty("message", out var msg) && msg.ValueKind == JsonValueKind.Object)
                        {
                            transcript.ResponseId = GetString(msg, "id") ?? transcript.ResponseId;
                            if (msg.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
                            {
                                inputTokens = Math.Max(0, GetLong(u, "input_tokens") ?? 0);
                                cacheReadTokens = Math.Max(0, GetLong(u, "cache_read_input_tokens") ?? 0);
                                cacheWriteTokens = Math.Max(0, GetLong(u, "cache_creation_input_tokens") ?? 0);
                                outputTokens = Math.Max(0, GetLong(u, "output_tokens") ?? 0);
                            }
                        }
                        break;
                    }
                    case "content_block_start":
                    {
                        var idx = GetInt(root, "index") ?? 0;
                        if (root.TryGetProperty("content_block", out var cb)
                            && cb.ValueKind == JsonValueKind.Object
                            && string.Equals(GetString(cb, "type"), "tool_use", StringComparison.Ordinal))
                        {
                            var id = GetString(cb, "id") ?? $"tool_{idx}";
                            var name = GetString(cb, "name") ?? "unknown";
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
                        var idx = GetInt(root, "index") ?? 0;
                        if (root.TryGetProperty("delta", out var delta) && delta.ValueKind == JsonValueKind.Object)
                        {
                            var deltaType = GetString(delta, "type");
                            if (string.Equals(deltaType, "text_delta", StringComparison.Ordinal))
                            {
                                var text = GetString(delta, "text");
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
                                var thinking = GetString(delta, "thinking");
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
                                     && GetString(delta, "partial_json") is { } partial)
                            {
                                acc.Arguments.Append(partial);
                            }
                        }
                        break;
                    }
                    case "content_block_stop":
                    {
                        var idx = GetInt(root, "index") ?? 0;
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
                        if (root.TryGetProperty("delta", out var d) && d.ValueKind == JsonValueKind.Object)
                        {
                            if (GetString(d, "stop_reason") is { } sr)
                            {
                                stopReason = MapStopReason(sr);
                            }
                        }
                        if (root.TryGetProperty("usage", out var u) && u.ValueKind == JsonValueKind.Object)
                        {
                            if (GetLong(u, "output_tokens") is { } outTok)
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
                        var errObj = root.TryGetProperty("error", out var nested) && nested.ValueKind == JsonValueKind.Object ? nested : root;
                        var message = GetString(errObj, "message") ?? "Anthropic stream error.";
                        var code = GetString(errObj, "type");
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
        var promptTokens = Math.Max(0, GetLong(usageEl, "prompt_tokens") ?? 0);
        var rawOutput = Math.Max(0, GetLong(usageEl, "completion_tokens") ?? 0);
        var cacheHit = GetLong(usageEl, "prompt_cache_hit_tokens");
        if (cacheHit is null && usageEl.TryGetProperty("prompt_tokens_details", out var ptd) && ptd.ValueKind == JsonValueKind.Object)
        {
            cacheHit = GetLong(ptd, "cached_tokens");
        }

        var cacheRead = Math.Max(0, cacheHit ?? 0);
        var cacheMiss = Math.Max(0, GetLong(usageEl, "prompt_cache_miss_tokens") ?? Math.Max(0, promptTokens - cacheRead));
        var reasoning = 0L;
        if (usageEl.TryGetProperty("completion_tokens_details", out var ctd) && ctd.ValueKind == JsonValueKind.Object)
        {
            reasoning = Math.Max(0, GetLong(ctd, "reasoning_tokens") ?? 0);
        }

        var output = rawOutput >= reasoning ? Math.Max(0, rawOutput - reasoning) : rawOutput;
        var cost = EstimateCostSafe(model, cacheMiss, cacheRead, rawOutput);
        return new ContractsTokenUsage(cacheMiss, output, cacheRead, CacheWrite: 0, reasoning, cost);
    }

    private ContractsTokenUsage ParseResponsesUsage(JsonElement usageEl, ModelRef model)
    {
        var inputTokens = Math.Max(0, GetLong(usageEl, "input_tokens") ?? 0);
        var rawOutput = Math.Max(0, GetLong(usageEl, "output_tokens") ?? 0);
        var cacheRead = 0L;
        if (usageEl.TryGetProperty("input_tokens_details", out var itd) && itd.ValueKind == JsonValueKind.Object)
        {
            cacheRead = Math.Max(0, GetLong(itd, "cached_tokens") ?? 0);
        }

        var reasoning = 0L;
        if (usageEl.TryGetProperty("output_tokens_details", out var otd) && otd.ValueKind == JsonValueKind.Object)
        {
            reasoning = Math.Max(0, GetLong(otd, "reasoning_tokens") ?? 0);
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
                    && doc.RootElement.TryGetProperty("error", out var err)
                    && err.ValueKind == JsonValueKind.Object)
                {
                    var message = GetString(err, "message") ?? $"HTTP {statusCode}";
                    var code = GetString(err, "code") ?? GetString(err, "type");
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
        var c = code?.ToLowerInvariant() ?? string.Empty;
        if (c.Contains("rate_limit", StringComparison.Ordinal) || c == "429")
        {
            return ProviderFailureKind.RateLimited;
        }
        if (c.Contains("overloaded", StringComparison.Ordinal) || c == "529")
        {
            return ProviderFailureKind.Overloaded;
        }
        if (c.Contains("auth", StringComparison.Ordinal) || c.Contains("invalid_api_key", StringComparison.Ordinal))
        {
            return ProviderFailureKind.Authentication;
        }
        if (c.Contains("context_length", StringComparison.Ordinal) || c.Contains("context_overflow", StringComparison.Ordinal))
        {
            return ProviderFailureKind.ContextOverflow;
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

    private static string? GetString(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.String ? prop.GetString() : null;

    private static int? GetInt(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt32(out var v) ? v : null;

    private static long? GetLong(JsonElement obj, string name) =>
        obj.TryGetProperty(name, out var prop) && prop.ValueKind == JsonValueKind.Number && prop.TryGetInt64(out var v) ? v : null;

    private sealed class ToolCallAccumulator
    {
        public string? Id { get; set; }
        public string? Name { get; set; }
        public StringBuilder Arguments { get; } = new();
        public bool Started { get; set; }
    }

    private sealed class SseFrameTooLargeException(string message) : IOException(message);

    private sealed class BoundedLineReader(StreamReader reader, int maxLineChars)
    {
        private readonly char[] _buffer = new char[4096];
        private readonly StringBuilder _line = new();
        private int _pos;
        private int _len;
        private bool _pendingLfAfterCr;

        public async ValueTask<string?> ReadLineAsync(CancellationToken ct)
        {
            _line.Clear();

            while (true)
            {
                if (_pos >= _len)
                {
                    _len = await reader.ReadAsync(_buffer.AsMemory(), ct).ConfigureAwait(false);
                    _pos = 0;
                    if (_len == 0)
                    {
                        return _line.Length > 0 ? _line.ToString() : null;
                    }
                }

                if (_pendingLfAfterCr)
                {
                    _pendingLfAfterCr = false;
                    if (_buffer[_pos] == '\n')
                    {
                        _pos++;
                        if (_pos >= _len)
                        {
                            continue;
                        }
                    }
                }

                var start = _pos;
                while (_pos < _len)
                {
                    var ch = _buffer[_pos];
                    if (ch is '\n' or '\r')
                    {
                        var segmentLen = _pos - start;
                        if (_line.Length + segmentLen > maxLineChars)
                        {
                            throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                        }

                        if (segmentLen > 0)
                        {
                            _line.Append(_buffer, start, segmentLen);
                        }

                        _pos++;
                        if (ch == '\r')
                        {
                            if (_pos < _len)
                            {
                                if (_buffer[_pos] == '\n')
                                {
                                    _pos++;
                                }
                            }
                            else
                            {
                                _pendingLfAfterCr = true;
                            }
                        }

                        return _line.ToString();
                    }

                    _pos++;
                }

                var remaining = _pos - start;
                if (_line.Length + remaining > maxLineChars)
                {
                    throw new SseFrameTooLargeException("SSE frame exceeded maximum size.");
                }

                if (remaining > 0)
                {
                    _line.Append(_buffer, start, remaining);
                }
            }
        }
    }
}
