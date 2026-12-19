using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.V2;

/// <summary>
/// Direct HTTP/SSE adapter for OpenCode 2.x servers (<c>E05c</c> + <c>K04b</c>, never ACP).
/// Supports subscribe-before-dispatch, silent-stall SSE reconnect with <c>message.list</c> durable recovery,
/// fail-closed unreadable event handling, version-gated (<c>&gt;= 2.3.1</c>) native background compaction consumption,
/// and strict per-session mutual exclusion between native and external compaction.
/// </summary>
public sealed class OpenCodeV2Adapter : INoeProviderAdapter, IAsyncDisposable
{
    public static ProviderCapabilities BaseCapabilities { get; } =
        ProviderCapabilities.Streaming |
        ProviderCapabilities.Steer |
        ProviderCapabilities.Interrupt |
        ProviderCapabilities.Compact |
        ProviderCapabilities.Fork |
        ProviderCapabilities.ResumeBySessionId |
        ProviderCapabilities.ToolCalls |
        ProviderCapabilities.CacheTelemetry |
        ProviderCapabilities.StreamRecovery |
        ProviderCapabilities.ParallelToolCalls |
        ProviderCapabilities.QueuedDelivery;

    public static ProviderCapabilities ComputeCapabilities(bool supportsV2NativeBackgroundCompaction) =>
        supportsV2NativeBackgroundCompaction
            ? BaseCapabilities | ProviderCapabilities.NativeAsyncCompaction
            : BaseCapabilities;

    private sealed record SessionRecord(
        ProviderThreadId ActiveSessionId,
        OwnerEpoch OwnerEpoch,
        string? WorkspacePath);

    private readonly OpenCodeProviderOptions _options;
    private readonly string _baseUrl;
    private readonly string? _serverPassword;
    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly OpenCodeVersionProbe _probe;
    private readonly bool _ownsProbe;
    private readonly OpenCodeSseReader _sseReader;
    private readonly bool _ownsSseReader;
    private readonly OpenCodeServerOwner? _ownedServerOwner;
    private readonly OpenCodeServerLease? _ownedServerLease;
    private readonly TimeProvider _timeProvider;
    private readonly OpenCodeV2HttpClient _http;
    private readonly OpenCodeV2CompactionCoordinator _compactionCoordinator;
    private readonly ConcurrentDictionary<ThreadId, SessionRecord> _sessions = new();
    private int _disposed;

    public OpenCodeV2Adapter(
        OpenCodeProviderOptions options,
        string baseUrl,
        string? serverPassword,
        OpenCodeSemanticVersion version,
        bool supportsV2NativeBackgroundCompaction,
        HttpClient httpClient,
        bool ownsHttpClient,
        OpenCodeVersionProbe probe,
        bool ownsProbe,
        OpenCodeSseReader sseReader,
        bool ownsSseReader,
        OpenCodeServerOwner? ownedServerOwner = null,
        OpenCodeServerLease? ownedServerLease = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(httpClient);
        ArgumentNullException.ThrowIfNull(probe);
        ArgumentNullException.ThrowIfNull(sseReader);

        _options = options;
        _baseUrl = baseUrl.Trim().TrimEnd('/');
        _serverPassword = serverPassword;
        _httpClient = httpClient;
        _ownsHttpClient = ownsHttpClient;
        _probe = probe;
        _ownsProbe = ownsProbe;
        _sseReader = sseReader;
        _ownsSseReader = ownsSseReader;
        _ownedServerOwner = ownedServerOwner;
        _ownedServerLease = ownedServerLease;
        _timeProvider = timeProvider ?? TimeProvider.System;

        InstanceId = options.InstanceId;
        Generation = ProviderGeneration.OpenCodeV2(version.Raw);
        SupportsV2NativeBackgroundCompaction =
            version.SupportsV2NativeBackgroundCompaction &&
            supportsV2NativeBackgroundCompaction &&
            !options.DisableV2BackgroundCompaction;
        Capabilities = ComputeCapabilities(SupportsV2NativeBackgroundCompaction);

        var baseUri = OpenCodeHttpHelpers.ParseAndValidateBaseUri(_baseUrl);
        _http = new OpenCodeV2HttpClient(_httpClient, baseUri, _serverPassword, options.RequestTimeout, _timeProvider);
        _compactionCoordinator = new OpenCodeV2CompactionCoordinator(SupportsV2NativeBackgroundCompaction, _timeProvider);
    }

    public ProviderInstanceId InstanceId { get; }
    public ProviderGeneration Generation { get; }
    public ProviderCapabilities Capabilities { get; }

    /// <summary>
    /// Always <c>null</c> for OpenCode v2: v2 uses native compaction (<c>session.compact</c>) with per-session
    /// mutual exclusion rather than external fork/summarize prepared compaction.
    /// </summary>
    public IPreparedCompactionSupport? PreparedCompaction => null;

    /// <summary>
    /// True only when the probed server version is <c>&gt;= 2.3.1</c> and background compaction is not disabled.
    /// </summary>
    public bool SupportsV2NativeBackgroundCompaction { get; }

    /// <summary>
    /// Per-session compaction mutual exclusion coordinator (<c>K04b</c>).
    /// </summary>
    public OpenCodeV2CompactionCoordinator CompactionCoordinator => _compactionCoordinator;

    /// <summary>
    /// Lists persisted messages for a v2 session via <c>GET /api/session/{id}/message?order=asc</c>,
    /// compatible with OpenCode v2.1+ where compaction messages omit the <c>recent</c> field.
    /// </summary>
    public Task<IReadOnlyList<OpenCodeV2Message>> ListMessagesAsync(
        ProviderSession session,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);
        return _http.ListMessagesAsync(session.NativeSessionId.Value, "asc", ct);
    }

    /// <summary>
    /// Subscribes to the OpenCode v2 SSE event stream for <paramref name="session"/> without dispatching a new prompt
    /// (for example to consume native compaction lifecycle events triggered by <see cref="CompactAsync"/> or background
    /// compaction on servers &gt;= 2.3.1) until a terminal execution event or stream completion.
    /// </summary>
    public async IAsyncEnumerable<ProviderEvent> ObserveSessionEventsAsync(
        ProviderSession session,
        RunId runId,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var syntheticTurn = new TurnRequest(
            RunId: runId,
            ClientCommandId: CommandId.New(),
            Prompt: string.Empty,
            Attachments: [],
            Delivery: DeliveryMode.Steer,
            Profile: new ModelProfileRef("opencode-v2", 1),
            Budget: TurnBudget.Unbounded,
            Foreground: false);

        long sequence = 0;
        Func<long> nextSeq = () => ++sequence;
        var frameEvents = new List<ProviderEvent>();

        var emittedTextLengths = new Dictionary<string, int>(StringComparer.Ordinal);
        var lastDurableSeqByAggregate = new Dictionary<string, long>(StringComparer.Ordinal);
        var seenFrameIds = new HashSet<string>(StringComparer.Ordinal);
        var compactionSummaryBuffer = new StringBuilder();
        var latestUsage = TokenUsage.Zero;
        var terminated = false;

        var sseUri = _http.BuildEventStreamUri();
        var sseOptions = new OpenCodeSseOptions
        {
            StallTimeout = _options.SseStallTimeout,
            ConnectTimeout = _options.SseConnectTimeout,
            MaxReconnectAttempts = 0,
            ServerPassword = _serverPassword,
        };

        OpenCodeSseSubscription? subscription = null;
        IAsyncEnumerator<OpenCodeSseFrame>? enumerator = null;
        try
        {
            OpenCodeSseProtocolException? subscribeProtocolError = null;
            try
            {
                subscription = await _sseReader.SubscribeAsync(sseUri, sseOptions, ct).ConfigureAwait(false);
                enumerator = subscription.ReadFramesAsync(ct).GetAsyncEnumerator(ct);
            }
            catch (OpenCodeSseProtocolException ex) when (!ct.IsCancellationRequested)
            {
                subscribeProtocolError = ex;
            }

            if (subscribeProtocolError is not null)
            {
                yield return new ProviderEvent.TurnFailed(
                    ProviderFailureKind.Protocol,
                    Redact(subscribeProtocolError.Message),
                    Retryable: false)
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = runId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                };
                yield break;
            }

            while (!terminated)
            {
                OpenCodeSseFrame? frame = null;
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

                if (frame is null)
                {
                    if (!terminated)
                    {
                        var kind = wasProtocolError
                            ? ProviderFailureKind.Protocol
                            : wasStalled
                                ? ProviderFailureKind.StreamStalled
                                : ProviderFailureKind.Transport;
                        var msg = streamError?.Message ?? "OpenCode v2 SSE stream ended unexpectedly before terminal execution event.";
                        yield return new ProviderEvent.TurnFailed(kind, Redact(msg), Retryable: !wasProtocolError)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = runId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        };
                    }

                    yield break;
                }

                if (!string.IsNullOrEmpty(frame.Id) && !seenFrameIds.Add(frame.Id))
                {
                    continue;
                }

                foreach (var evt in ProcessSseFrame(
                             frameEvents,
                             frame,
                             session,
                             syntheticTurn,
                             sessionId,
                             emittedTextLengths,
                             lastDurableSeqByAggregate,
                             compactionSummaryBuffer,
                             ref latestUsage,
                             ref terminated,
                             nextSeq))
                {
                    yield return evt;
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

    public async Task<ProbeResult> ProbeAsync(CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        var raw = await _probe.ProbeServerAsync(
            _baseUrl,
            new OpenCodeProbeOptions
            {
                ServerPassword = _serverPassword,
                RequestTimeout = _options.ProbeTimeout,
            },
            ct).ConfigureAwait(false);

        return OpenCodeHttpHelpers.MapProbeResult(
            InstanceId,
            raw,
            expectedGeneration: OpenCodeGeneration.V2,
            disableV2BackgroundCompaction: _options.DisableV2BackgroundCompaction,
            probedAt: _timeProvider.GetUtcNow());
    }

    public async Task<ProviderSession> OpenSessionAsync(OpenSessionRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        if (_sessions.TryGetValue(request.ThreadId, out var existingBefore) &&
            request.OwnerEpoch < existingBefore.OwnerEpoch)
        {
            throw new InvalidOperationException(
                $"Cannot open or resume OpenCode v2 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existingBefore.OwnerEpoch}).");
        }

        var workspacePath = string.IsNullOrWhiteSpace(request.WorkspacePath)
            ? _options.WorkingDirectory
            : request.WorkspacePath;

        OpenCodeV2SessionInfo sessionInfo;
        if (!string.IsNullOrWhiteSpace(request.ResumeToken))
        {
            var safeResumeId = OpenCodeHttpHelpers.ValidatePathSegment(request.ResumeToken, nameof(request));
            sessionInfo = await _http.GetSessionAsync(safeResumeId, ct).ConfigureAwait(false);
        }
        else
        {
            sessionInfo = await _http.CreateSessionAsync(workspacePath, ct).ConfigureAwait(false);
        }

        var nativeId = new ProviderThreadId(sessionInfo.Id);
        var newRecord = new SessionRecord(
            ActiveSessionId: nativeId,
            OwnerEpoch: request.OwnerEpoch,
            WorkspacePath: workspacePath);

        while (true)
        {
            if (_sessions.TryGetValue(request.ThreadId, out var existing))
            {
                if (request.OwnerEpoch < existing.OwnerEpoch)
                {
                    throw new InvalidOperationException(
                        $"Cannot open or resume OpenCode v2 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existing.OwnerEpoch}).");
                }

                if (_sessions.TryUpdate(request.ThreadId, newRecord, existing))
                {
                    break;
                }
            }
            else if (_sessions.TryAdd(request.ThreadId, newRecord))
            {
                break;
            }
        }

        return new ProviderSession(
            InstanceId: InstanceId,
            Generation: Generation,
            ThreadId: request.ThreadId,
            OwnerEpoch: request.OwnerEpoch,
            NativeSessionId: nativeId,
            ResumeToken: sessionInfo.Id,
            OpenedAt: _timeProvider.GetUtcNow());
    }

    public async IAsyncEnumerable<ProviderEvent> RunTurnAsync(
        ProviderSession session,
        TurnRequest turn,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(turn);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        long sequence = 0;
        Func<long> nextSeq = () => ++sequence;
        var frameEvents = new List<ProviderEvent>();

        var sseUri = _http.BuildEventStreamUri();
        var sseOptions = new OpenCodeSseOptions
        {
            StallTimeout = _options.SseStallTimeout,
            ConnectTimeout = _options.SseConnectTimeout,
            DefaultReconnectDelay = _options.SseReconnectDelay,
            MaxReconnectDelay = _options.SseMaxReconnectDelay,
            MaxReconnectAttempts = 0, // Adapter orchestrates reconnect + message.list durable recovery.
            ReconnectOnStall = false,
            ServerPassword = _serverPassword,
        };

        var emittedTextLengths = new Dictionary<string, int>(StringComparer.Ordinal);
        var lastDurableSeqByAggregate = new Dictionary<string, long>(StringComparer.Ordinal);
        var seenFrameIds = new HashSet<string>(StringComparer.Ordinal);
        var compactionSummaryBuffer = new StringBuilder();
        var latestUsage = TokenUsage.Zero;
        var turnTerminated = false;

        string? lastEventId = null;
        TimeSpan? lastRetryHint = null;
        var reconnectAttempts = 0;
        Queue<OpenCodeSseFrame>? pendingFrames = null;

        // 1. Subscribe to SSE BEFORE dispatching session.prompt (subscribe-before-dispatch, Astra H15).
        OpenCodeSseSubscription? subscription = null;
        IAsyncEnumerator<OpenCodeSseFrame>? enumerator = null;

        try
        {
            bool hasInitialFrame;
            Exception? initialStreamError = null;
            var initialStalled = false;
            var initialProtocolFailure = false;
            try
            {
                subscription = await _sseReader.SubscribeAsync(sseUri, sseOptions, ct).ConfigureAwait(false);
                enumerator = subscription.ReadFramesAsync(ct).GetAsyncEnumerator(ct);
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
                var message = initialStreamError?.Message ?? "OpenCode v2 SSE stream closed before dispatching prompt.";
                yield return new ProviderEvent.TurnFailed(failureKind, Redact(message), Retryable: !initialProtocolFailure)
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = turn.RunId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                };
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

            if (!IsServerConnectedEvent(first))
            {
                (pendingFrames ??= new()).Enqueue(first);
            }

            // 2. Dispatch prompt AFTER SSE subscription is active and capture returned userMessageId.
            var promptUserMessageId = await _http.PromptAsync(sessionId, turn.Prompt, MapDelivery(turn.Delivery), ct)
                .ConfigureAwait(false);

            // 3. Stream SSE events with silent-stall/disconnect reconnect + message.list recovery.
            while (!turnTerminated)
            {
                ct.ThrowIfCancellationRequested();

                OpenCodeSseFrame? frame = null;
                Exception? disconnectError = null;
                OpenCodeSseProtocolException? protocolError = null;
                var wasStalled = false;

                if (pendingFrames is { Count: > 0 })
                {
                    frame = pendingFrames.Dequeue();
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
                    yield return new ProviderEvent.TurnFailed(
                        ProviderFailureKind.Protocol,
                        Redact(protocolError.Message),
                        Retryable: false)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                    yield break;
                }

                if (frame is not null)
                {
                    if (frame.Retry is { } retry)
                    {
                        lastRetryHint = retry;
                    }

                    if (!string.IsNullOrEmpty(frame.Id))
                    {
                        lastEventId = frame.Id;
                        if (!seenFrameIds.Add(frame.Id))
                        {
                            continue;
                        }
                    }

                    foreach (var evt in ProcessSseFrame(
                                 frameEvents,
                                 frame,
                                 session,
                                 turn,
                                 sessionId,
                                 emittedTextLengths,
                                 lastDurableSeqByAggregate,
                                 compactionSummaryBuffer,
                                 ref latestUsage,
                                 ref turnTerminated,
                                 nextSeq))
                    {
                        yield return evt;
                    }

                    continue;
                }

                if (turnTerminated)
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

                IReadOnlyList<OpenCodeV2Message>? recoveredMessages = null;
                var reconnected = false;

                while (reconnectAttempts < _options.SseMaxReconnectAttempts)
                {
                    reconnectAttempts++;
                    var delay = OpenCodeHttpHelpers.ComputeReconnectDelay(
                        reconnectAttempts,
                        _options.SseReconnectDelay,
                        _options.SseMaxReconnectDelay,
                        lastRetryHint);
                    if (delay > TimeSpan.Zero)
                    {
                        await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
                    }

                    OpenCodeSseSubscription? candidateSub = null;
                    IAsyncEnumerator<OpenCodeSseFrame>? candidateEnum = null;
                    try
                    {
                        var reconnectOptions = sseOptions with { InitialLastEventId = lastEventId };
                        candidateSub = await _sseReader.SubscribeAsync(sseUri, reconnectOptions, ct).ConfigureAwait(false);
                        candidateEnum = candidateSub.ReadFramesAsync(ct).GetAsyncEnumerator(ct);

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

                            if (!isDuplicate && !IsServerConnectedEvent(reconnectedFrame))
                            {
                                (pendingFrames ??= new()).Enqueue(reconnectedFrame);
                            }
                        }

                        // Durable recovery via message.list?order=asc (v2_sse_stream_recovery_and_unreadable_event.jsonl).
                        recoveredMessages = await _http.ListMessagesAsync(sessionId, "asc", ct).ConfigureAwait(false);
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
                    yield return new ProviderEvent.TurnFailed(
                        ProviderFailureKind.Protocol,
                        Redact(protocolError.Message),
                        Retryable: false)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                    yield break;
                }

                if (!reconnected)
                {
                    var failureKind = wasStalled ? ProviderFailureKind.StreamStalled : ProviderFailureKind.Transport;
                    var message = disconnectError?.Message ?? "OpenCode v2 SSE stream ended unexpectedly before execution completed.";
                    yield return new ProviderEvent.TurnFailed(failureKind, Redact(message), Retryable: true)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    };
                    yield break;
                }

                if (recoveredMessages is not null)
                {
                    foreach (var evt in ReconcileRecoveredMessages(
                                 recoveredMessages,
                                 session,
                                 turn,
                                 sessionId,
                                 promptUserMessageId,
                                 emittedTextLengths,
                                 latestUsage,
                                 nextSeq))
                    {
                        yield return evt;
                    }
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

    public async Task SteerAsync(ProviderSession session, SteerRequest steer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(steer);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        if (steer.Delivery == DeliveryMode.Interrupt)
        {
            await _http.AbortAsync(sessionId, ct).ConfigureAwait(false);
        }

        await _http.PromptAsync(sessionId, steer.Message, MapDelivery(steer.Delivery), ct).ConfigureAwait(false);
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        await _http.AbortAsync(sessionId, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Triggers OpenCode v2 native compaction via <c>POST /api/session/{id}/compact</c>, enforcing strict per-session
    /// mutual exclusion against in-flight native compaction and concurrent external compaction calls (<c>K04b</c>).
    /// </summary>
    public async Task<CompactionOutcome> CompactAsync(
        ProviderSession session,
        CompactionRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));

        // Strict per-session mutual exclusion: refuse external compaction if native or external compaction is already active.
        if (!_compactionCoordinator.TryBeginExternalCompaction(sessionId, session.OwnerEpoch))
        {
            var reason = _compactionCoordinator.IsNativeCompactionActive(sessionId)
                ? "compaction_already_in_progress_native"
                : "compaction_already_in_progress_external";
            return new CompactionOutcome(
                CompactionOutcomeKind.Skipped,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: reason);
        }

        try
        {
            var response = await _http.CompactAsync(sessionId, ct).ConfigureAwait(false);
            if (response.Conflict409)
            {
                // Server reported simultaneous compaction (409 CompactionAlreadyRunningError): record native active & skip cleanly.
                _compactionCoordinator.MarkNativeCompactionStarted(sessionId, reason: "conflict_409", ownerEpoch: session.OwnerEpoch);
                return new CompactionOutcome(
                    CompactionOutcomeKind.Skipped,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: $"{response.ErrorTag ?? "CompactionAlreadyRunningError"}: {response.ErrorMessage}");
            }

            if (!response.Accepted)
            {
                return new CompactionOutcome(
                    CompactionOutcomeKind.Failed,
                    TokensBefore: 0,
                    TokensAfter: 0,
                    ContextBoundaryOrdinal: null,
                    RetiredProviderThreadId: null,
                    Reason: response.ErrorMessage ?? "OpenCode v2 compaction was not accepted.");
            }

            // Mark native compaction active immediately upon async enqueue so concurrent CompactAsync calls
            // do not collide before SSE session.compaction.started arrives.
            _compactionCoordinator.MarkNativeCompactionStarted(
                sessionId,
                reason: "enqueued",
                inputId: response.MessageId,
                ownerEpoch: session.OwnerEpoch);

            return new CompactionOutcome(
                CompactionOutcomeKind.Compacted,
                TokensBefore: 0,
                TokensAfter: 0,
                ContextBoundaryOrdinal: null,
                RetiredProviderThreadId: null,
                Reason: string.IsNullOrWhiteSpace(response.MessageId)
                    ? "v2_native_compaction_enqueued"
                    : $"v2_native_compaction_enqueued:{response.MessageId}");
        }
        finally
        {
            _compactionCoordinator.EndExternalCompaction(sessionId, session.OwnerEpoch);
        }
    }

    public async Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var forked = await _http.ForkAsync(sessionId, request.AtMessageId, ct).ConfigureAwait(false);
        return new ForkOutcome(
            ForkedSessionId: new ProviderThreadId(forked.Id),
            TargetThreadId: request.TargetThreadId,
            ForkedAtCursor: request.AtCursor,
            ResumeToken: forked.Id);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        if (_ownedServerLease is not null)
        {
            await _ownedServerLease.DisposeAsync().ConfigureAwait(false);
        }

        if (_ownedServerOwner is not null)
        {
            await _ownedServerOwner.DisposeAsync().ConfigureAwait(false);
        }

        if (_ownsSseReader)
        {
            _sseReader.Dispose();
        }

        if (_ownsProbe)
        {
            _probe.Dispose();
        }

        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }
    }

    private void ValidateSessionOwnership(ProviderSession session)
    {
        if (session.InstanceId != InstanceId)
        {
            throw new InvalidOperationException("ProviderSession does not belong to this OpenCode v2 adapter instance.");
        }

        if (session.Generation.Parity != HarnessParity.OpenCodeV2)
        {
            throw new InvalidOperationException("ProviderSession generation does not match OpenCode v2.");
        }

        if (!_sessions.TryGetValue(session.ThreadId, out var record))
        {
            throw new InvalidOperationException("No active OpenCode v2 session record exists for this thread.");
        }

        if (record.OwnerEpoch != session.OwnerEpoch || record.ActiveSessionId != session.NativeSessionId)
        {
            throw new InvalidOperationException("ProviderSession is stale or does not match the active OpenCode v2 session record.");
        }
    }

    private string Redact(string? text) => OpenCodeHttpHelpers.RedactSecrets(text, _serverPassword);

    private void EmitProtocolFailure(
        List<ProviderEvent> results,
        ProviderSession session,
        TurnRequest turn,
        string expectedSessionId,
        string payload,
        string message,
        DateTimeOffset occurredAt,
        Func<long> nextSeq)
    {
        _compactionCoordinator.ClearNativeCompaction(expectedSessionId, session.OwnerEpoch);
        results.Add(new ProviderEvent.RawDiagnostic("opencode-v2.sse.unreadable", Redact(payload))
        {
            InstanceId = InstanceId,
            ThreadId = session.ThreadId,
            OwnerEpoch = session.OwnerEpoch,
            RunId = turn.RunId,
            Sequence = nextSeq(),
            OccurredAt = occurredAt,
        });
        results.Add(new ProviderEvent.TurnFailed(
            ProviderFailureKind.Protocol,
            Redact(message),
            Retryable: false)
        {
            InstanceId = InstanceId,
            ThreadId = session.ThreadId,
            OwnerEpoch = session.OwnerEpoch,
            RunId = turn.RunId,
            Sequence = nextSeq(),
            OccurredAt = occurredAt,
        });
    }

    private List<ProviderEvent> ProcessSseFrame(
        List<ProviderEvent> results,
        OpenCodeSseFrame frame,
        ProviderSession session,
        TurnRequest turn,
        string expectedSessionId,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, long> lastDurableSeqByAggregate,
        StringBuilder compactionSummaryBuffer,
        ref TokenUsage latestUsage,
        ref bool turnTerminated,
        Func<long> nextSeq)
    {
        results.Clear();
        if (string.IsNullOrWhiteSpace(frame.Data))
        {
            return results;
        }

        JsonDocument doc;
        try
        {
            doc = JsonDocument.Parse(frame.Data);
        }
        catch (JsonException)
        {
            // Fail closed on unreadable/malformed SSE payloads without corrupting compaction or session state.
            EmitProtocolFailure(
                results,
                session,
                turn,
                expectedSessionId,
                frame.Data,
                "Received unreadable malformed JSON payload on OpenCode v2 SSE stream.",
                _timeProvider.GetUtcNow(),
                nextSeq);
            turnTerminated = true;
            return results;
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                EmitProtocolFailure(
                    results,
                    session,
                    turn,
                    expectedSessionId,
                    frame.Data,
                    "Received non-object SSE event payload from OpenCode v2.",
                    _timeProvider.GetUtcNow(),
                    nextSeq);
                turnTerminated = true;
                return results;
            }

            var eventType = OpenCodeHttpHelpers.ReadString(root, "type");
            if (string.IsNullOrWhiteSpace(eventType))
            {
                EmitProtocolFailure(
                    results,
                    session,
                    turn,
                    expectedSessionId,
                    frame.Data,
                    "Received OpenCode v2 SSE event missing required 'type' field.",
                    _timeProvider.GetUtcNow(),
                    nextSeq);
                turnTerminated = true;
                return results;
            }

            var occurredAt = OpenCodeHttpHelpers.ParseUnixTimeMsOrFallback(root, "created", _timeProvider.GetUtcNow());

            if (string.Equals(eventType, "server.connected", StringComparison.Ordinal))
            {
                return results;
            }

            if (string.Equals(eventType, "server.heartbeat", StringComparison.Ordinal))
            {
                results.Add(new ProviderEvent.Heartbeat
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = turn.RunId,
                    Sequence = nextSeq(),
                    OccurredAt = occurredAt,
                });
                return results;
            }

            if (!root.TryGetProperty("data", out var dataEl) || dataEl.ValueKind != JsonValueKind.Object)
            {
                EmitProtocolFailure(
                    results,
                    session,
                    turn,
                    expectedSessionId,
                    frame.Data,
                    "Received OpenCode v2 SSE event missing required 'data' object.",
                    occurredAt,
                    nextSeq);
                turnTerminated = true;
                return results;
            }

            // Strict session filtering: reject missing, empty, or mismatched sessionID on all session-scoped events.
            var eventSessionId = OpenCodeHttpHelpers.ReadString(dataEl, "sessionID");
            if (string.IsNullOrWhiteSpace(eventSessionId) ||
                !string.Equals(eventSessionId, expectedSessionId, StringComparison.Ordinal))
            {
                return results;
            }

            // Per-stream durable sequence deduplication per aggregateID (evaluated AFTER session filtering).
            if (root.TryGetProperty("durable", out var durableEl) && durableEl.ValueKind == JsonValueKind.Object)
            {
                var aggregateId = OpenCodeHttpHelpers.ReadString(durableEl, "aggregateID");
                if (!string.IsNullOrWhiteSpace(aggregateId) &&
                    durableEl.TryGetProperty("seq", out var seqEl) &&
                    seqEl.ValueKind == JsonValueKind.Number &&
                    seqEl.TryGetInt64(out var durableSeq))
                {
                    if (lastDurableSeqByAggregate.TryGetValue(aggregateId, out var prevSeq) && durableSeq <= prevSeq)
                    {
                        return results;
                    }

                    lastDurableSeqByAggregate[aggregateId] = durableSeq;
                }
            }

            switch (eventType)
            {
                case "session.created":
                case "session.execution.started":
                    break;

                case "session.inbox.enqueued":
                    if (dataEl.TryGetProperty("item", out var itemEl) &&
                        itemEl.ValueKind == JsonValueKind.Object &&
                        string.Equals(OpenCodeHttpHelpers.ReadString(itemEl, "type"), "compaction", StringComparison.OrdinalIgnoreCase))
                    {
                        var inboxId = OpenCodeHttpHelpers.ReadString(dataEl, "inboxID");
                        _compactionCoordinator.MarkNativeCompactionStarted(expectedSessionId, reason: "enqueued", inputId: inboxId, ownerEpoch: session.OwnerEpoch);
                    }

                    break;

                case "session.compaction.started":
                {
                    var reason = OpenCodeHttpHelpers.ReadString(dataEl, "reason");
                    var inputId = OpenCodeHttpHelpers.ReadString(dataEl, "inputID");
                    compactionSummaryBuffer.Clear();
                    _compactionCoordinator.MarkNativeCompactionStarted(expectedSessionId, reason, inputId, session.OwnerEpoch);

                    var (mode, trigger) = MapCompactionReason(reason);
                    var contextTokens = OpenCodeHttpHelpers.ComputeContextTokens(latestUsage);
                    results.Add(new ProviderEvent.CompactionTriggered(
                        Mode: mode,
                        Trigger: trigger,
                        TokensBefore: contextTokens > 0 ? contextTokens : null)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    break;
                }

                case "session.compaction.delta":
                {
                    var deltaText = OpenCodeHttpHelpers.ReadString(dataEl, "text");
                    if (!string.IsNullOrEmpty(deltaText))
                    {
                        OpenCodeHttpHelpers.AppendBounded(
                            compactionSummaryBuffer,
                            deltaText,
                            OpenCodeHttpHelpers.MaxCompactionSummaryChars);
                        results.Add(new ProviderEvent.RawDiagnostic("opencode-v2.compaction.delta", Redact(deltaText))
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                    }

                    break;
                }

                case "session.compaction.ended":
                {
                    var reason = OpenCodeHttpHelpers.ReadString(dataEl, "reason");
                    var text = OpenCodeHttpHelpers.ReadString(dataEl, "text") ?? compactionSummaryBuffer.ToString();
                    var cost = Math.Max(0m, OpenCodeHttpHelpers.ReadDecimal(dataEl, "cost"));
                    JsonElement? tokensEl = dataEl.TryGetProperty("tokens", out var t) ? t : null;
                    var usage = OpenCodeHttpHelpers.ParseTokenUsage(tokensEl, cost, inclusiveComponents: false);

                    _compactionCoordinator.MarkNativeCompactionEnded(expectedSessionId, reason, text, usage, session.OwnerEpoch);
                    compactionSummaryBuffer.Clear();

                    if (usage.Total > 0 || cost > 0)
                    {
                        latestUsage = usage;
                        results.Add(new ProviderEvent.UsageUpdated(usage, OpenCodeHttpHelpers.ComputeContextTokens(usage), null)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                    }

                    results.Add(new ProviderEvent.RawDiagnostic("opencode-v2.compaction.ended", Redact(text))
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    break;
                }

                case "session.compaction.failed":
                {
                    _compactionCoordinator.ClearNativeCompaction(expectedSessionId, session.OwnerEpoch);
                    compactionSummaryBuffer.Clear();
                    results.Add(new ProviderEvent.RawDiagnostic("opencode-v2.compaction.failed", Redact(frame.Data))
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    break;
                }

                case "session.text.delta":
                case "message.delta":
                {
                    var deltaText = OpenCodeHttpHelpers.ReadString(dataEl, "text")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "delta");
                    var messageId = OpenCodeHttpHelpers.ReadString(dataEl, "messageID")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "id");
                    if (!string.IsNullOrEmpty(deltaText))
                    {
                        if (!string.IsNullOrWhiteSpace(messageId))
                        {
                            emittedTextLengths.TryGetValue(messageId, out var prior);
                            emittedTextLengths[messageId] = prior + deltaText.Length;
                        }

                        results.Add(new ProviderEvent.TextDelta(deltaText, messageId)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                    }

                    break;
                }

                case "session.reasoning.delta":
                {
                    var deltaText = OpenCodeHttpHelpers.ReadString(dataEl, "text")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "delta");
                    if (!string.IsNullOrEmpty(deltaText))
                    {
                        results.Add(new ProviderEvent.ReasoningDelta(deltaText)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                    }

                    break;
                }

                case "session.tool.started":
                {
                    var callId = OpenCodeHttpHelpers.ReadString(dataEl, "callID")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "toolCallID")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "id")
                        ?? "tool";
                    var toolName = OpenCodeHttpHelpers.ReadString(dataEl, "tool")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "name")
                        ?? "tool";
                    string? argsJson = dataEl.TryGetProperty("input", out var inputEl) ? inputEl.GetRawText() : null;
                    results.Add(new ProviderEvent.ToolCallStarted(callId, toolName, argsJson, null)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    break;
                }

                case "session.tool.completed":
                {
                    var callId = OpenCodeHttpHelpers.ReadString(dataEl, "callID")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "toolCallID")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "id")
                        ?? "tool";
                    var status = OpenCodeHttpHelpers.ReadString(dataEl, "status");
                    var outcome = string.Equals(status, "error", StringComparison.OrdinalIgnoreCase) ||
                                  string.Equals(status, "failed", StringComparison.OrdinalIgnoreCase)
                        ? ToolCallOutcome.Failed
                        : ToolCallOutcome.Succeeded;
                    var output = OpenCodeHttpHelpers.ReadString(dataEl, "output")
                        ?? OpenCodeHttpHelpers.ReadString(dataEl, "error");
                    results.Add(new ProviderEvent.ToolCallCompleted(callId, outcome, output)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    break;
                }

                case "session.execution.succeeded":
                {
                    if (!SupportsV2NativeBackgroundCompaction)
                    {
                        _compactionCoordinator.ClearNativeCompaction(expectedSessionId, session.OwnerEpoch);
                    }

                    results.Add(new ProviderEvent.TurnCompleted(latestUsage, TurnStopReason.EndTurn)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    turnTerminated = true;
                    break;
                }

                case "session.execution.failed":
                {
                    _compactionCoordinator.ClearNativeCompaction(expectedSessionId, session.OwnerEpoch);
                    var parsedError = ExtractV2ErrorMessage(dataEl);
                    if (string.IsNullOrWhiteSpace(parsedError))
                    {
                        // Forward-compatible fail-closed handling for undecodable/future terminal execution events
                        // (v2_sse_stream_recovery_and_unreadable_event.jsonl).
                        results.Add(new ProviderEvent.RawDiagnostic("opencode-v2.sse.unreadable", Redact(frame.Data))
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                        results.Add(new ProviderEvent.TurnFailed(
                            ProviderFailureKind.Protocol,
                            "OpenCode v2 execution failed with an unrecognized or future event payload.",
                            Retryable: false)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                    }
                    else
                    {
                        results.Add(new ProviderEvent.TurnFailed(
                            ProviderFailureKind.Unknown,
                            Redact(parsedError),
                            Retryable: false)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = occurredAt,
                        });
                    }

                    turnTerminated = true;
                    break;
                }

                default:
                {
                    if (eventType.StartsWith("session.execution.", StringComparison.Ordinal))
                    {
                        EmitProtocolFailure(
                            results,
                            session,
                            turn,
                            expectedSessionId,
                            frame.Data,
                            $"Received unrecognized OpenCode v2 terminal execution event '{eventType}'.",
                            occurredAt,
                            nextSeq);
                        turnTerminated = true;
                        break;
                    }

                    results.Add(new ProviderEvent.RawDiagnostic("opencode-v2.sse", Redact(frame.Data))
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                    break;
                }
            }
        }

        return results;
    }

    private List<ProviderEvent> ReconcileRecoveredMessages(
        IReadOnlyList<OpenCodeV2Message> messages,
        ProviderSession session,
        TurnRequest turn,
        string sessionId,
        string? promptUserMessageId,
        Dictionary<string, int> emittedTextLengths,
        TokenUsage latestUsage,
        Func<long> nextSeq)
    {
        var results = new List<ProviderEvent>();
        if (string.IsNullOrWhiteSpace(promptUserMessageId))
        {
            // Without a prompt user message anchor from POST /prompt, only resume assistant messages
            // already observed on this turn's SSE stream so prior turns are never replayed.
            foreach (var msg in messages)
            {
                if (string.Equals(msg.Type, "assistant", StringComparison.OrdinalIgnoreCase) &&
                    !string.IsNullOrEmpty(msg.Text) &&
                    emittedTextLengths.TryGetValue(msg.Id, out var alreadyEmitted) &&
                    msg.Text.Length > alreadyEmitted)
                {
                    var delta = msg.Text[alreadyEmitted..];
                    emittedTextLengths[msg.Id] = msg.Text.Length;
                    var occurredAt = OpenCodeHttpHelpers.FromUnixTimeMsOrFallback(msg.CreatedMs, _timeProvider.GetUtcNow());

                    results.Add(new ProviderEvent.TextDelta(delta, msg.Id)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                }
            }

            return results;
        }

        var startIndex = -1;
        for (var i = 0; i < messages.Count; i++)
        {
            if (string.Equals(messages[i].Id, promptUserMessageId, StringComparison.Ordinal))
            {
                startIndex = i + 1;
                break;
            }
        }

        if (startIndex < 0)
        {
            // Prompt user message is not yet visible in message.list; fail closed and do not replay prior turns.
            return results;
        }

        for (var i = startIndex; i < messages.Count; i++)
        {
            var msg = messages[i];
            if (string.Equals(msg.Type, "assistant", StringComparison.OrdinalIgnoreCase) &&
                !string.IsNullOrEmpty(msg.Text))
            {
                emittedTextLengths.TryGetValue(msg.Id, out var alreadyEmitted);
                if (msg.Text.Length > alreadyEmitted)
                {
                    var delta = msg.Text[alreadyEmitted..];
                    emittedTextLengths[msg.Id] = msg.Text.Length;
                    var occurredAt = OpenCodeHttpHelpers.FromUnixTimeMsOrFallback(msg.CreatedMs, _timeProvider.GetUtcNow());

                    results.Add(new ProviderEvent.TextDelta(delta, msg.Id)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = occurredAt,
                    });
                }
            }
            else if (string.Equals(msg.Type, "compaction", StringComparison.OrdinalIgnoreCase) &&
                     string.Equals(msg.Status, "completed", StringComparison.OrdinalIgnoreCase))
            {
                if (_compactionCoordinator.IsNativeCompactionActive(sessionId))
                {
                    _compactionCoordinator.MarkNativeCompactionEnded(
                        sessionId,
                        msg.Reason,
                        msg.Summary ?? string.Empty,
                        latestUsage,
                        session.OwnerEpoch);
                }
            }
        }

        return results;
    }

    private static (CompactionMode Mode, CompactionTrigger Trigger) MapCompactionReason(string? reason)
    {
        if (string.Equals(reason, "manual", StringComparison.OrdinalIgnoreCase))
        {
            return (CompactionMode.Manual, CompactionTrigger.Manual);
        }

        if (string.Equals(reason, "overflow", StringComparison.OrdinalIgnoreCase))
        {
            return (CompactionMode.Native, CompactionTrigger.Overflow);
        }

        return (CompactionMode.Native, CompactionTrigger.Threshold);
    }

    private static string? ExtractV2ErrorMessage(JsonElement dataEl)
    {
        var directMessage = OpenCodeHttpHelpers.ReadString(dataEl, "message");
        if (!string.IsNullOrWhiteSpace(directMessage))
        {
            return directMessage;
        }

        if (dataEl.TryGetProperty("error", out var errEl))
        {
            if (errEl.ValueKind == JsonValueKind.String)
            {
                return errEl.GetString();
            }

            if (errEl.ValueKind == JsonValueKind.Object)
            {
                return OpenCodeHttpHelpers.ReadString(errEl, "message")
                    ?? OpenCodeHttpHelpers.ReadString(errEl, "_tag");
            }
        }

        return null;
    }

    private static string MapDelivery(DeliveryMode delivery) => delivery switch
    {
        DeliveryMode.Queue => "queue",
        DeliveryMode.Steer or DeliveryMode.Interrupt => "steer",
        _ => "steer",
    };

    private static bool IsServerConnectedEvent(OpenCodeSseFrame frame)
    {
        if (string.IsNullOrWhiteSpace(frame.Data))
        {
            return false;
        }

        try
        {
            using var doc = JsonDocument.Parse(frame.Data);
            return string.Equals(
                OpenCodeHttpHelpers.ReadString(doc.RootElement, "type"),
                "server.connected",
                StringComparison.Ordinal);
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
