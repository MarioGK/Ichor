using System.Runtime.CompilerServices;
using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Provider.OpenCode.Lifecycle;

/// <summary>
/// Per-turn event stamper avoiding per-turn delegate/closure allocations across OpenCode v1 and v2 adapters.
/// </summary>
internal sealed class OpenCodeEventStamp(
    ProviderInstanceId instanceId,
    ThreadId threadId,
    OwnerEpoch ownerEpoch,
    RunId runId,
    TimeProvider timeProvider)
{
    private long _sequence;

    private long NextSeq() => ++_sequence;
    public DateTimeOffset Now => timeProvider.GetUtcNow();

    public ProviderEvent.Heartbeat Heartbeat(DateTimeOffset? occurredAt = null) => new()
    {
        InstanceId = instanceId,
        ThreadId = threadId,
        OwnerEpoch = ownerEpoch,
        RunId = runId,
        Sequence = NextSeq(),
        OccurredAt = occurredAt ?? Now,
    };

    public ProviderEvent.TextDelta TextDelta(string text, string? messageId, DateTimeOffset? occurredAt = null) =>
        new(text, messageId)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.ReasoningDelta ReasoningDelta(string text, DateTimeOffset? occurredAt = null) =>
        new(text)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.ToolCallStarted ToolCallStarted(
        string callId,
        string toolName,
        string? argumentsJson,
        DateTimeOffset? occurredAt = null) =>
        new(callId, toolName, argumentsJson, ParentToolCallId: null)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.ToolCallCompleted ToolCallCompleted(
        string callId,
        ToolCallOutcome outcome,
        string? summary,
        DateTimeOffset? occurredAt = null) =>
        new(callId, outcome, summary)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.UsageUpdated UsageUpdated(
        TokenUsage usage,
        long? usedContext,
        long? contextWindow,
        DateTimeOffset? occurredAt = null) =>
        new(usage, usedContext, contextWindow)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.CompactionTriggered CompactionTriggered(
        CompactionMode mode,
        CompactionTrigger trigger,
        long? tokensBefore,
        DateTimeOffset? occurredAt = null) =>
        new(mode, trigger, tokensBefore)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.TurnCompleted TurnCompleted(
        TokenUsage usage,
        TurnStopReason stopReason,
        DateTimeOffset? occurredAt = null) =>
        new(usage, stopReason)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.TurnFailed TurnFailed(
        ProviderFailureKind kind,
        string message,
        bool retryable,
        DateTimeOffset? occurredAt = null) =>
        new(kind, message, retryable)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };

    public ProviderEvent.RawDiagnostic RawDiagnostic(
        string source,
        string payload,
        DateTimeOffset? occurredAt = null) =>
        new(source, payload)
        {
            InstanceId = instanceId,
            ThreadId = threadId,
            OwnerEpoch = ownerEpoch,
            RunId = runId,
            Sequence = NextSeq(),
            OccurredAt = occurredAt ?? Now,
        };
}

/// <summary>
/// Shared SSE turn driver for OpenCode v1 and v2: subscribe-before-dispatch, single-pass
/// <c>server.connected</c> handshake, <c>Last-Event-ID</c> reconnect with exponential backoff
/// and history catch-up, and fail-closed protocol/stall/transport error translation.
/// </summary>
internal static class OpenCodeSseTurnDriver
{
    public static async IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        OpenCodeSseReader sseReader,
        Uri sseUri,
        OpenCodeProviderOptions options,
        string? serverPassword,
        TimeProvider timeProvider,
        OpenCodeEventStamp stamp,
        Func<CancellationToken, Task> dispatchPromptAsync,
        Action<OpenCodeSseUtf8Frame, List<ProviderEvent>> processFrame,
        Func<bool> isTerminated,
        Func<List<ProviderEvent>, CancellationToken, Task> catchUpAfterReconnectAsync,
        string initialClosedMessage,
        string unexpectedEndMessage,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var frameEvents = new List<ProviderEvent>(4);
        var seenFrameIds = new HashSet<string>(StringComparer.Ordinal);
        string? lastEventId = null;
        TimeSpan? lastRetryHint = null;
        var reconnectAttempts = 0;
        Queue<OpenCodeSseUtf8Frame>? pendingFrames = null;

        var sseOptions = new OpenCodeSseOptions
        {
            StallTimeout = options.SseStallTimeout,
            ConnectTimeout = options.SseConnectTimeout,
            DefaultReconnectDelay = options.SseReconnectDelay,
            MaxReconnectDelay = options.SseMaxReconnectDelay,
            MaxReconnectAttempts = 0, // Driver orchestrates reconnect + history catch-up explicitly.
            ReconnectOnStall = false,
            ServerPassword = serverPassword,
        };

        OpenCodeSseSubscription? subscription = null;
        IAsyncEnumerator<OpenCodeSseUtf8Frame>? enumerator = null;

        try
        {
            // 1. Subscribe to SSE BEFORE dispatching prompt (subscribe-before-dispatch, Astra H15).
            bool hasInitialFrame;
            Exception? initialStreamError = null;
            var initialStalled = false;
            var initialProtocolFailure = false;
            try
            {
                subscription = await sseReader.SubscribeAsync(sseUri, sseOptions, ct).ConfigureAwait(false);
                enumerator = subscription.ReadUtf8FramesAsync(ct).GetAsyncEnumerator(ct);
                hasInitialFrame = await enumerator.MoveNextAsync().ConfigureAwait(false);
            }
            catch (OpenCodeSseProtocolException ex) when (!ct.IsCancellationRequested)
            {
                hasInitialFrame = false;
                initialProtocolFailure = true;
                initialStreamError = ex;
            }
            catch (OpenCodeSseStallException ex)
            {
                hasInitialFrame = false;
                initialStalled = true;
                initialStreamError = ex;
            }
            catch (IOException ex) when (!ct.IsCancellationRequested)
            {
                hasInitialFrame = false;
                initialStreamError = ex;
            }
            catch (HttpRequestException ex) when (!ct.IsCancellationRequested)
            {
                hasInitialFrame = false;
                initialStreamError = ex;
            }

            if (!hasInitialFrame)
            {
                var failureKind = initialProtocolFailure
                    ? ProviderFailureKind.Protocol
                    : initialStalled
                        ? ProviderFailureKind.StreamStalled
                        : ProviderFailureKind.Transport;
                var msg = initialStreamError?.Message ?? initialClosedMessage;
                yield return stamp.TurnFailed(
                    failureKind,
                    OpenCodeHttpHelpers.RedactSecrets(msg, serverPassword),
                    retryable: !initialProtocolFailure);
                yield break;
            }

            var first = enumerator!.Current;
            if (first.Retry is { } firstRetry)
            {
                lastRetryHint = firstRetry;
            }

            if (!string.IsNullOrEmpty(first.Id))
            {
                lastEventId = first.Id;
                seenFrameIds.Add(first.Id);
            }

            if (!OpenCodeHttpHelpers.IsServerConnectedUtf8(first.DataUtf8.Span))
            {
                (pendingFrames ??= new()).Enqueue(first.Detach());
            }

            // 2. Dispatch prompt AFTER SSE subscription is established.
            await dispatchPromptAsync(ct).ConfigureAwait(false);

            // 3. Stream events with reconnect + history catch-up on drop or stall.
            while (!isTerminated())
            {
                ct.ThrowIfCancellationRequested();

                OpenCodeSseUtf8Frame? frame = null;
                var fromPending = false;
                Exception? disconnectError = null;
                OpenCodeSseProtocolException? protocolError = null;
                var wasStalled = false;

                if (pendingFrames is { Count: > 0 })
                {
                    frame = pendingFrames.Dequeue();
                    fromPending = true;
                }
                else if (enumerator is not null)
                {
                    try
                    {
                        if (await enumerator.MoveNextAsync().ConfigureAwait(false))
                        {
                            frame = enumerator.Current;
                        }
                    }
                    catch (OpenCodeSseProtocolException ex) when (!ct.IsCancellationRequested)
                    {
                        protocolError = ex;
                    }
                    catch (OpenCodeSseStallException ex)
                    {
                        wasStalled = true;
                        disconnectError = ex;
                    }
                    catch (IOException ex) when (!ct.IsCancellationRequested)
                    {
                        disconnectError = ex;
                    }
                    catch (HttpRequestException ex) when (!ct.IsCancellationRequested)
                    {
                        disconnectError = ex;
                    }
                }

                if (protocolError is not null)
                {
                    yield return stamp.TurnFailed(
                        ProviderFailureKind.Protocol,
                        OpenCodeHttpHelpers.RedactSecrets(protocolError.Message, serverPassword),
                        retryable: false);
                    yield break;
                }

                if (frame is { } activeFrame)
                {
                    if (!fromPending)
                    {
                        if (activeFrame.Retry is { } retry)
                        {
                            lastRetryHint = retry;
                        }

                        if (!string.IsNullOrEmpty(activeFrame.Id))
                        {
                            lastEventId = activeFrame.Id;
                            if (!seenFrameIds.Add(activeFrame.Id))
                            {
                                continue;
                            }
                        }
                    }

                    frameEvents.Clear();
                    processFrame(activeFrame, frameEvents);
                    for (var i = 0; i < frameEvents.Count; i++)
                    {
                        yield return frameEvents[i];
                    }

                    continue;
                }

                if (isTerminated())
                {
                    break;
                }

                if (enumerator is not null)
                {
                    await enumerator.DisposeAsync().ConfigureAwait(false);
                    enumerator = null;
                }

                if (subscription is not null)
                {
                    await subscription.DisposeAsync().ConfigureAwait(false);
                    subscription = null;
                }

                var reconnected = false;
                frameEvents.Clear();

                while (reconnectAttempts < options.SseMaxReconnectAttempts)
                {
                    reconnectAttempts++;
                    var delay = OpenCodeHttpHelpers.ComputeReconnectDelay(
                        reconnectAttempts,
                        options.SseReconnectDelay,
                        options.SseMaxReconnectDelay,
                        lastRetryHint);
                    if (delay > TimeSpan.Zero)
                    {
                        await Task.Delay(delay, timeProvider, ct).ConfigureAwait(false);
                    }

                    OpenCodeSseSubscription? candidateSub = null;
                    IAsyncEnumerator<OpenCodeSseUtf8Frame>? candidateEnum = null;
                    try
                    {
                        var reconnectOptions = sseOptions with { InitialLastEventId = lastEventId };
                        candidateSub = await sseReader.SubscribeAsync(sseUri, reconnectOptions, ct).ConfigureAwait(false);
                        candidateEnum = candidateSub.ReadUtf8FramesAsync(ct).GetAsyncEnumerator(ct);

                        // Consume server.connected on the reconnected stream.
                        if (await candidateEnum.MoveNextAsync().ConfigureAwait(false))
                        {
                            var reconnectedFrame = candidateEnum.Current;
                            if (reconnectedFrame.Retry is { } recRetry)
                            {
                                lastRetryHint = recRetry;
                            }

                            var isDuplicate = false;
                            if (!string.IsNullOrEmpty(reconnectedFrame.Id))
                            {
                                lastEventId = reconnectedFrame.Id;
                                isDuplicate = !seenFrameIds.Add(reconnectedFrame.Id);
                            }

                            if (!isDuplicate && !OpenCodeHttpHelpers.IsServerConnectedUtf8(reconnectedFrame.DataUtf8.Span))
                            {
                                (pendingFrames ??= new()).Enqueue(reconnectedFrame.Detach());
                            }
                        }

                        frameEvents.Clear();
                        await catchUpAfterReconnectAsync(frameEvents, ct).ConfigureAwait(false);
                        subscription = candidateSub;
                        enumerator = candidateEnum;
                        candidateSub = null;
                        candidateEnum = null;
                        reconnected = true;
                        break;
                    }
                    catch (OpenCodeSseProtocolException ex) when (!ct.IsCancellationRequested)
                    {
                        protocolError = ex;
                        break;
                    }
                    catch (OpenCodeSseStallException ex) when (!ct.IsCancellationRequested)
                    {
                        wasStalled = true;
                        disconnectError = ex;
                    }
                    catch (Exception ex) when (ex is IOException or HttpRequestException or OpenCodeProtocolException or TimeoutException &&
                                               !ct.IsCancellationRequested)
                    {
                        disconnectError = ex;
                    }
                    finally
                    {
                        if (candidateEnum is not null)
                        {
                            await candidateEnum.DisposeAsync().ConfigureAwait(false);
                        }

                        if (candidateSub is not null)
                        {
                            await candidateSub.DisposeAsync().ConfigureAwait(false);
                        }
                    }
                }

                if (protocolError is not null)
                {
                    yield return stamp.TurnFailed(
                        ProviderFailureKind.Protocol,
                        OpenCodeHttpHelpers.RedactSecrets(protocolError.Message, serverPassword),
                        retryable: false);
                    yield break;
                }

                if (!reconnected)
                {
                    var failureKind = wasStalled ? ProviderFailureKind.StreamStalled : ProviderFailureKind.Transport;
                    var message = disconnectError?.Message ?? unexpectedEndMessage;
                    yield return stamp.TurnFailed(
                        failureKind,
                        OpenCodeHttpHelpers.RedactSecrets(message, serverPassword),
                        retryable: true);
                    yield break;
                }

                for (var i = 0; i < frameEvents.Count; i++)
                {
                    yield return frameEvents[i];
                }
            }
        }
        finally
        {
            if (enumerator is not null)
            {
                await enumerator.DisposeAsync().ConfigureAwait(false);
            }

            if (subscription is not null)
            {
                await subscription.DisposeAsync().ConfigureAwait(false);
            }
        }
    }

    public static async IAsyncEnumerable<ProviderEvent> ObserveStreamAsync(
        OpenCodeSseReader sseReader,
        Uri sseUri,
        OpenCodeProviderOptions options,
        string? serverPassword,
        OpenCodeEventStamp stamp,
        Action<OpenCodeSseUtf8Frame, List<ProviderEvent>> processFrame,
        Func<bool> isTerminated,
        string unexpectedEndMessage,
        [EnumeratorCancellation] CancellationToken ct)
    {
        var frameEvents = new List<ProviderEvent>(4);
        var seenFrameIds = new HashSet<string>(StringComparer.Ordinal);
        var sseOptions = new OpenCodeSseOptions
        {
            StallTimeout = options.SseStallTimeout,
            ConnectTimeout = options.SseConnectTimeout,
            MaxReconnectAttempts = 0,
            ServerPassword = serverPassword,
        };

        OpenCodeSseSubscription? subscription = null;
        IAsyncEnumerator<OpenCodeSseUtf8Frame>? enumerator = null;
        try
        {
            OpenCodeSseProtocolException? subscribeProtocolError = null;
            try
            {
                subscription = await sseReader.SubscribeAsync(sseUri, sseOptions, ct).ConfigureAwait(false);
                enumerator = subscription.ReadUtf8FramesAsync(ct).GetAsyncEnumerator(ct);
            }
            catch (OpenCodeSseProtocolException ex) when (!ct.IsCancellationRequested)
            {
                subscribeProtocolError = ex;
            }

            if (subscribeProtocolError is not null)
            {
                yield return stamp.TurnFailed(
                    ProviderFailureKind.Protocol,
                    OpenCodeHttpHelpers.RedactSecrets(subscribeProtocolError.Message, serverPassword),
                    retryable: false);
                yield break;
            }

            while (!isTerminated())
            {
                OpenCodeSseUtf8Frame? frame = null;
                Exception? streamError = null;
                var wasStalled = false;
                var wasProtocolError = false;

                try
                {
                    if (await enumerator!.MoveNextAsync().ConfigureAwait(false))
                    {
                        frame = enumerator.Current;
                    }
                }
                catch (OpenCodeSseProtocolException ex) when (!ct.IsCancellationRequested)
                {
                    wasProtocolError = true;
                    streamError = ex;
                }
                catch (OpenCodeSseStallException ex) when (!ct.IsCancellationRequested)
                {
                    wasStalled = true;
                    streamError = ex;
                }
                catch (Exception ex) when (ex is IOException or HttpRequestException && !ct.IsCancellationRequested)
                {
                    streamError = ex;
                }

                if (frame is not { } activeFrame)
                {
                    if (!isTerminated())
                    {
                        var kind = wasProtocolError
                            ? ProviderFailureKind.Protocol
                            : wasStalled
                                ? ProviderFailureKind.StreamStalled
                                : ProviderFailureKind.Transport;
                        var msg = streamError?.Message ?? unexpectedEndMessage;
                        yield return stamp.TurnFailed(
                            kind,
                            OpenCodeHttpHelpers.RedactSecrets(msg, serverPassword),
                            retryable: !wasProtocolError);
                    }

                    yield break;
                }

                if (!string.IsNullOrEmpty(activeFrame.Id) && !seenFrameIds.Add(activeFrame.Id))
                {
                    continue;
                }

                frameEvents.Clear();
                processFrame(activeFrame, frameEvents);
                for (var i = 0; i < frameEvents.Count; i++)
                {
                    yield return frameEvents[i];
                }
            }
        }
        finally
        {
            if (enumerator is not null)
            {
                await enumerator.DisposeAsync().ConfigureAwait(false);
            }

            if (subscription is not null)
            {
                await subscription.DisposeAsync().ConfigureAwait(false);
            }
        }
    }
}
