using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode.V1;

/// <summary>
/// Direct HTTP/SSE adapter for OpenCode 1.x servers (<c>E05b</c> + <c>K04a</c>, never ACP).
/// Enforces subscribe-before-dispatch, <c>Last-Event-ID</c> SSE reconnect with <c>session.messages</c> catch-up,
/// strict JSON validation, and v1 fork/summarize/tail prepared compaction.
/// </summary>
public sealed class OpenCodeV1Adapter : INoeProviderAdapter, IAsyncDisposable
{
    public static ProviderCapabilities DefaultCapabilities { get; } =
        ProviderCapabilities.Streaming |
        ProviderCapabilities.Steer |
        ProviderCapabilities.Interrupt |
        ProviderCapabilities.Compact |
        ProviderCapabilities.PreparedCompaction |
        ProviderCapabilities.Fork |
        ProviderCapabilities.ResumeBySessionId |
        ProviderCapabilities.ToolCalls |
        ProviderCapabilities.CacheTelemetry |
        ProviderCapabilities.StreamRecovery |
        ProviderCapabilities.ParallelToolCalls;

    private sealed record SessionRecord(
        ProviderThreadId ActiveSessionId,
        OwnerEpoch OwnerEpoch,
        string? WorkspacePath,
        string? ProviderId,
        string? ModelId);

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
    private readonly OpenCodeV1HttpClient _http;
    private readonly OpenCodeV1PreparedCompaction _preparedCompaction;
    private readonly ConcurrentDictionary<ThreadId, SessionRecord> _sessions = new();
    private int _disposed;

    public OpenCodeV1Adapter(
        OpenCodeProviderOptions options,
        string baseUrl,
        string? serverPassword,
        OpenCodeSemanticVersion version,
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
        Generation = ProviderGeneration.OpenCodeV1(version.Raw);
        Capabilities = DefaultCapabilities;

        var baseUri = OpenCodeHttpHelpers.ParseAndValidateBaseUri(_baseUrl);
        _http = new OpenCodeV1HttpClient(_httpClient, baseUri, _serverPassword, options.RequestTimeout, _timeProvider);
        _preparedCompaction = new OpenCodeV1PreparedCompaction(
            this,
            _http,
            _sseReader,
            _options,
            _serverPassword,
            _timeProvider);
    }

    public ProviderInstanceId InstanceId { get; }
    public ProviderGeneration Generation { get; }
    public ProviderCapabilities Capabilities { get; }
    public IPreparedCompactionSupport? PreparedCompaction => _preparedCompaction;

    /// <summary>
    /// Returns the currently active native session ID for <paramref name="threadId"/> (updated after prepared compaction adoption).
    /// </summary>
    public ProviderThreadId? GetActiveSessionId(ThreadId threadId) =>
        _sessions.TryGetValue(threadId, out var record) ? record.ActiveSessionId : null;

    internal string? GetWorkspacePath(ThreadId threadId) =>
        _sessions.TryGetValue(threadId, out var record) ? record.WorkspacePath : null;

    internal bool HasLiveSession(ThreadId threadId, OwnerEpoch expectedEpoch, ProviderThreadId expectedSourceId) =>
        _sessions.TryGetValue(threadId, out var existing) &&
        existing.OwnerEpoch == expectedEpoch &&
        existing.ActiveSessionId == expectedSourceId;

    internal bool TryRecordAdoptedSession(
        ThreadId threadId,
        OwnerEpoch expectedEpoch,
        ProviderThreadId expectedSourceId,
        ProviderThreadId newSessionId)
    {
        while (true)
        {
            if (!_sessions.TryGetValue(threadId, out var existing))
            {
                return false;
            }

            if (existing.OwnerEpoch != expectedEpoch || existing.ActiveSessionId != expectedSourceId)
            {
                return false;
            }

            var updated = existing with { ActiveSessionId = newSessionId };
            if (_sessions.TryUpdate(threadId, updated, existing))
            {
                return true;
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
            expectedGeneration: OpenCodeGeneration.V1,
            disableV2BackgroundCompaction: false,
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
                $"Cannot open or resume OpenCode v1 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existingBefore.OwnerEpoch}).");
        }

        var workspacePath = string.IsNullOrWhiteSpace(request.WorkspacePath)
            ? _options.WorkingDirectory
            : request.WorkspacePath;

        OpenCodeV1SessionInfo sessionInfo;
        if (!string.IsNullOrWhiteSpace(request.ResumeToken))
        {
            var safeResumeId = OpenCodeHttpHelpers.ValidatePathSegment(request.ResumeToken, nameof(request));
            sessionInfo = await _http.GetSessionAsync(safeResumeId, workspacePath, ct).ConfigureAwait(false);
        }
        else
        {
            sessionInfo = await _http.CreateSessionAsync($"thread-{request.ThreadId.Value}", workspacePath, ct)
                .ConfigureAwait(false);
        }

        var nativeId = new ProviderThreadId(sessionInfo.Id);
        var newRecord = new SessionRecord(
            ActiveSessionId: nativeId,
            OwnerEpoch: request.OwnerEpoch,
            WorkspacePath: workspacePath,
            ProviderId: _options.DefaultProviderId,
            ModelId: _options.DefaultModelId);

        while (true)
        {
            if (_sessions.TryGetValue(request.ThreadId, out var existing))
            {
                if (request.OwnerEpoch < existing.OwnerEpoch)
                {
                    throw new InvalidOperationException(
                        $"Cannot open or resume OpenCode v1 session with stale OwnerEpoch {request.OwnerEpoch} (active: {existing.OwnerEpoch}).");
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
        var workspacePath = GetWorkspacePath(session.ThreadId);
        var userMessageId = OpenCodeHttpHelpers.ValidatePathSegment(turn.ClientCommandId.Value, nameof(turn));

        long sequence = 0;
        ProviderEvent Stamp(ProviderEvent evt) => evt;
        Func<long> nextSeq = () => ++sequence;
        var frameEvents = new List<ProviderEvent>();

        var sseUri = _http.BuildEventStreamUri(workspacePath);
        var sseOptions = new OpenCodeSseOptions
        {
            StallTimeout = _options.SseStallTimeout,
            ConnectTimeout = _options.SseConnectTimeout,
            DefaultReconnectDelay = _options.SseReconnectDelay,
            MaxReconnectDelay = _options.SseMaxReconnectDelay,
            MaxReconnectAttempts = 0, // Adapter manages reconnect + session.messages catch-up explicitly.
            ReconnectOnStall = false,
            ServerPassword = _serverPassword,
        };

        // Track emitted state across SSE + reconnect catch-up to prevent duplicates.
        var startedTools = new HashSet<string>(StringComparer.Ordinal);
        var completedTools = new HashSet<string>(StringComparer.Ordinal);
        var emittedTextLengths = new Dictionary<string, int>(StringComparer.Ordinal);
        var emittedReasoningLengths = new Dictionary<string, int>(StringComparer.Ordinal);
        var emittedCompactionParts = new HashSet<string>(StringComparer.Ordinal);
        var seenFrameIds = new HashSet<string>(StringComparer.Ordinal);
        var latestUsage = TokenUsage.Zero;
        var turnTerminated = false;

        string? lastEventId = null;
        TimeSpan? lastRetryHint = null;
        var reconnectAttempts = 0;
        Queue<OpenCodeSseFrame>? pendingFrames = null;

        // 1. Subscribe to SSE BEFORE dispatching promptAsync (subscribe-before-dispatch, Astra H15).
        OpenCodeSseSubscription? subscription = null;
        IAsyncEnumerator<OpenCodeSseFrame>? enumerator = null;

        try
        {
            // Read initial server.connected before dispatching promptAsync; fail closed if stream is already dead.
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
                var msg = initialStreamError?.Message ?? "OpenCode v1 SSE stream closed before dispatching prompt.";
                yield return new ProviderEvent.TurnFailed(failureKind, Redact(msg), Retryable: !initialProtocolFailure)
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

            // 2. Dispatch promptAsync AFTER SSE subscription is established.
            await _http.PromptAsyncAsync(
                sessionId,
                userMessageId,
                turn.Prompt,
                providerId: null,
                modelId: null,
                workspacePath: workspacePath,
                ct).ConfigureAwait(false);

            // 3. Stream events with reconnect + session.messages catch-up on drop or stall.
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
                                 startedTools,
                                 completedTools,
                                 emittedTextLengths,
                                 emittedReasoningLengths,
                                 emittedCompactionParts,
                                 ref latestUsage,
                                 ref turnTerminated,
                                 nextSeq))
                    {
                        yield return Stamp(evt);
                    }

                    continue;
                }

                if (turnTerminated)
                {
                    break;
                }

                // Stream closed or stalled before explicit session.idle / session.status:idle.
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

                IReadOnlyList<OpenCodeV1Message>? caughtUpMessages = null;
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

                            if (!isDuplicate && !IsServerConnectedEvent(reconnectedFrame))
                            {
                                (pendingFrames ??= new()).Enqueue(reconnectedFrame);
                            }
                        }

                        // Message history catch-up after reconnect (v1_sse_stream_and_recovery.jsonl).
                        caughtUpMessages = await _http.ListMessagesAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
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
                    var message = disconnectError?.Message ?? "OpenCode v1 SSE stream ended unexpectedly before session.idle.";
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

                if (caughtUpMessages is not null)
                {
                    foreach (var evt in ReconcileMessages(
                                 caughtUpMessages,
                                 session,
                                 turn,
                                 userMessageId,
                                 startedTools,
                                 completedTools,
                                 emittedTextLengths,
                                 emittedReasoningLengths,
                                 emittedCompactionParts,
                                 ref latestUsage,
                                 ref turnTerminated,
                                 nextSeq))
                    {
                        yield return Stamp(evt);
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
        var workspacePath = GetWorkspacePath(session.ThreadId);

        if (steer.Delivery == DeliveryMode.Interrupt)
        {
            await _http.AbortAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
        }

        await _http.PromptAsyncAsync(
            sessionId,
            steer.ClientCommandId.Value,
            steer.Message,
            providerId: null,
            modelId: null,
            workspacePath: workspacePath,
            ct).ConfigureAwait(false);
    }

    public async Task InterruptAsync(ProviderSession session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = GetWorkspacePath(session.ThreadId);
        await _http.AbortAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
    }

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
        var workspacePath = GetWorkspacePath(session.ThreadId);

        var messages = await _http.ListMessagesAsync(sessionId, workspacePath, ct).ConfigureAwait(false);
        var lastAssistant = messages.LastOrDefault(m =>
            string.Equals(m.Info.Role, "assistant", StringComparison.OrdinalIgnoreCase));

        var providerId = lastAssistant?.Info.ProviderId ?? _options.DefaultProviderId ?? "opencode";
        var modelId = lastAssistant?.Info.ModelId ?? _options.DefaultModelId ?? "default";
        var tokensBefore = lastAssistant is not null
            ? (OpenCodeHttpHelpers.ComputeContextTokens(lastAssistant.Info.Tokens) is var ctx && ctx > 0
                ? ctx
                : lastAssistant.Info.Tokens.Total)
            : 0;

        var ok = await _http.SummarizeAsync(sessionId, providerId, modelId, workspacePath, ct).ConfigureAwait(false);
        if (!ok)
        {
            return new CompactionOutcome(
                CompactionOutcomeKind.Failed,
                tokensBefore,
                tokensBefore,
                null,
                null,
                "OpenCode v1 session.summarize returned false.");
        }

        return new CompactionOutcome(
            CompactionOutcomeKind.Compacted,
            TokensBefore: tokensBefore,
            TokensAfter: 0,
            ContextBoundaryOrdinal: messages.Count,
            RetiredProviderThreadId: null,
            Reason: "v1_summarize_completed");
    }

    public async Task<ForkOutcome> ForkAsync(ProviderSession session, ForkRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        ArgumentNullException.ThrowIfNull(request);
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ValidateSessionOwnership(session);

        var sessionId = OpenCodeHttpHelpers.ValidatePathSegment(session.NativeSessionId.Value, nameof(session));
        var workspacePath = GetWorkspacePath(session.ThreadId);

        var forked = await _http.ForkAsync(sessionId, request.AtMessageId, workspacePath, ct).ConfigureAwait(false);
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
            throw new InvalidOperationException("ProviderSession does not belong to this OpenCode v1 adapter instance.");
        }

        if (session.Generation.Parity != HarnessParity.OpenCodeV1)
        {
            throw new InvalidOperationException("ProviderSession generation does not match OpenCode v1.");
        }

        if (!_sessions.TryGetValue(session.ThreadId, out var record))
        {
            throw new InvalidOperationException("No active OpenCode v1 session record exists for this thread.");
        }

        if (record.OwnerEpoch != session.OwnerEpoch || record.ActiveSessionId != session.NativeSessionId)
        {
            throw new InvalidOperationException("ProviderSession is stale or does not match the active OpenCode v1 session record.");
        }
    }

    private string Redact(string? text) => OpenCodeHttpHelpers.RedactSecrets(text, _serverPassword);

    private List<ProviderEvent> ProcessSseFrame(
        List<ProviderEvent> results,
        OpenCodeSseFrame frame,
        ProviderSession session,
        TurnRequest turn,
        string expectedSessionId,
        HashSet<string> startedTools,
        HashSet<string> completedTools,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, int> emittedReasoningLengths,
        HashSet<string> emittedCompactionParts,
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
            EmitProtocolFailure(results, session, turn, frame.Data, "Received malformed JSON on OpenCode v1 SSE stream.", nextSeq);
            turnTerminated = true;
            return results;
        }

        using (doc)
        {
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                EmitProtocolFailure(results, session, turn, frame.Data, "Received non-object SSE event payload from OpenCode v1.", nextSeq);
                turnTerminated = true;
                return results;
            }

            var eventType = OpenCodeHttpHelpers.ReadString(root, "type");
            if (string.IsNullOrWhiteSpace(eventType))
            {
                EmitProtocolFailure(results, session, turn, frame.Data, "Received OpenCode v1 SSE event missing required 'type' field.", nextSeq);
                turnTerminated = true;
                return results;
            }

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
                    OccurredAt = _timeProvider.GetUtcNow(),
                });
                return results;
            }

            if (!root.TryGetProperty("properties", out var props) || props.ValueKind != JsonValueKind.Object)
            {
                EmitProtocolFailure(results, session, turn, frame.Data, "Received OpenCode v1 SSE event missing required 'properties' object.", nextSeq);
                turnTerminated = true;
                return results;
            }

            var eventSessionId = ExtractSessionId(props);
            if (string.IsNullOrWhiteSpace(eventSessionId) ||
                !string.Equals(eventSessionId, expectedSessionId, StringComparison.Ordinal))
            {
                return results;
            }

            switch (eventType)
            {
                case "message.part.updated":
                    if (props.TryGetProperty("part", out var partEl) &&
                        OpenCodeV1HttpClient.TryParsePart(partEl, out var part))
                    {
                        if (!string.IsNullOrWhiteSpace(part.SessionId) &&
                            !string.Equals(part.SessionId, expectedSessionId, StringComparison.Ordinal))
                        {
                            return results;
                        }

                        var explicitDelta = OpenCodeHttpHelpers.ReadString(props, "delta");
                        EmitEventsForPart(
                            part,
                            explicitDelta,
                            session,
                            turn,
                            startedTools,
                            completedTools,
                            emittedTextLengths,
                            emittedReasoningLengths,
                            emittedCompactionParts,
                            latestUsage,
                            nextSeq,
                            results);
                    }

                    break;

                case "message.updated":
                    if (props.TryGetProperty("info", out var infoEl) &&
                        OpenCodeV1HttpClient.TryParseMessageInfo(infoEl, out var info))
                    {
                        if (!string.IsNullOrWhiteSpace(info.SessionId) &&
                            !string.Equals(info.SessionId, expectedSessionId, StringComparison.Ordinal))
                        {
                            return results;
                        }

                        if (string.Equals(info.Role, "assistant", StringComparison.OrdinalIgnoreCase))
                        {
                            if ((info.Tokens.Total > 0 || info.CostUsd > 0) && info.Tokens != latestUsage)
                            {
                                latestUsage = info.Tokens;
                                results.Add(new ProviderEvent.UsageUpdated(
                                    info.Tokens,
                                    OpenCodeHttpHelpers.ComputeContextTokens(info.Tokens),
                                    null)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                });
                            }

                            if (!string.IsNullOrWhiteSpace(info.ErrorMessage))
                            {
                                results.Add(new ProviderEvent.TurnFailed(
                                    ProviderFailureKind.Unknown,
                                    Redact(info.ErrorMessage),
                                    Retryable: false)
                                {
                                    InstanceId = InstanceId,
                                    ThreadId = session.ThreadId,
                                    OwnerEpoch = session.OwnerEpoch,
                                    RunId = turn.RunId,
                                    Sequence = nextSeq(),
                                    OccurredAt = _timeProvider.GetUtcNow(),
                                });
                                turnTerminated = true;
                            }
                        }
                    }

                    break;

                case "session.error":
                    var errMessage = OpenCodeHttpHelpers.ReadString(props, "message")
                        ?? (props.TryGetProperty("error", out var errObj)
                            ? OpenCodeHttpHelpers.ReadString(errObj, "message") ?? errObj.GetRawText()
                            : "OpenCode v1 session error.");
                    results.Add(new ProviderEvent.TurnFailed(
                        ProviderFailureKind.Unknown,
                        Redact(errMessage),
                        Retryable: false)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    });
                    turnTerminated = true;
                    break;

                case "session.idle":
                    results.Add(new ProviderEvent.TurnCompleted(latestUsage, TurnStopReason.EndTurn)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    });
                    turnTerminated = true;
                    break;

                case "session.status":
                    if (props.TryGetProperty("status", out var statusEl) &&
                        string.Equals(OpenCodeHttpHelpers.ReadString(statusEl, "type"), "idle", StringComparison.OrdinalIgnoreCase))
                    {
                        results.Add(new ProviderEvent.TurnCompleted(latestUsage, TurnStopReason.EndTurn)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = _timeProvider.GetUtcNow(),
                        });
                        turnTerminated = true;
                    }

                    break;

                default:
                    results.Add(new ProviderEvent.RawDiagnostic("opencode-v1.sse", Redact(frame.Data))
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = _timeProvider.GetUtcNow(),
                    });
                    break;
            }
        }

        return results;
    }

    private void EmitProtocolFailure(
        List<ProviderEvent> results,
        ProviderSession session,
        TurnRequest turn,
        string payload,
        string message,
        Func<long> nextSeq)
    {
        var now = _timeProvider.GetUtcNow();
        results.Add(new ProviderEvent.RawDiagnostic("opencode-v1.sse.unreadable", Redact(payload))
        {
            InstanceId = InstanceId,
            ThreadId = session.ThreadId,
            OwnerEpoch = session.OwnerEpoch,
            RunId = turn.RunId,
            Sequence = nextSeq(),
            OccurredAt = now,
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
            OccurredAt = now,
        });
    }

    private List<ProviderEvent> ReconcileMessages(
        IReadOnlyList<OpenCodeV1Message> messages,
        ProviderSession session,
        TurnRequest turn,
        string userMessageId,
        HashSet<string> startedTools,
        HashSet<string> completedTools,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, int> emittedReasoningLengths,
        HashSet<string> emittedCompactionParts,
        ref TokenUsage latestUsage,
        ref bool turnTerminated,
        Func<long> nextSeq)
    {
        var results = new List<ProviderEvent>();
        foreach (var message in messages)
        {
            if (!string.Equals(message.Info.Role, "assistant", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            if (!string.Equals(message.Info.ParentId, userMessageId, StringComparison.Ordinal))
            {
                continue;
            }

            if ((message.Info.Tokens.Total > 0 || message.Info.CostUsd > 0) && message.Info.Tokens != latestUsage)
            {
                latestUsage = message.Info.Tokens;
                results.Add(new ProviderEvent.UsageUpdated(
                    message.Info.Tokens,
                    OpenCodeHttpHelpers.ComputeContextTokens(message.Info.Tokens),
                    null)
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = turn.RunId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                });
            }

            foreach (var part in message.Parts)
            {
                EmitEventsForPart(
                    part,
                    explicitDelta: null,
                    session,
                    turn,
                    startedTools,
                    completedTools,
                    emittedTextLengths,
                    emittedReasoningLengths,
                    emittedCompactionParts,
                    latestUsage,
                    nextSeq,
                    results);
            }

            if (!string.IsNullOrWhiteSpace(message.Info.ErrorMessage))
            {
                results.Add(new ProviderEvent.TurnFailed(
                    ProviderFailureKind.Unknown,
                    Redact(message.Info.ErrorMessage),
                    Retryable: false)
                {
                    InstanceId = InstanceId,
                    ThreadId = session.ThreadId,
                    OwnerEpoch = session.OwnerEpoch,
                    RunId = turn.RunId,
                    Sequence = nextSeq(),
                    OccurredAt = _timeProvider.GetUtcNow(),
                });
                turnTerminated = true;
                break;
            }
        }

        return results;
    }

    private void EmitEventsForPart(
        OpenCodeV1Part part,
        string? explicitDelta,
        ProviderSession session,
        TurnRequest turn,
        HashSet<string> startedTools,
        HashSet<string> completedTools,
        Dictionary<string, int> emittedTextLengths,
        Dictionary<string, int> emittedReasoningLengths,
        HashSet<string> emittedCompactionParts,
        TokenUsage latestUsage,
        Func<long> nextSeq,
        List<ProviderEvent> results)
    {
        var now = _timeProvider.GetUtcNow();

        switch (part.Type)
        {
            case "tool":
                var callId = !string.IsNullOrWhiteSpace(part.CallId) ? part.CallId : part.Id;
                var toolName = !string.IsNullOrWhiteSpace(part.ToolName) ? part.ToolName : "tool";
                var status = part.ToolStatus ?? string.Empty;

                if (string.Equals(status, "running", StringComparison.OrdinalIgnoreCase))
                {
                    if (startedTools.Add(callId))
                    {
                        results.Add(new ProviderEvent.ToolCallStarted(callId, toolName, part.ToolInputJson, null)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = now,
                        });
                    }
                }
                else if (string.Equals(status, "completed", StringComparison.OrdinalIgnoreCase) ||
                         string.Equals(status, "error", StringComparison.OrdinalIgnoreCase))
                {
                    if (startedTools.Add(callId))
                    {
                        results.Add(new ProviderEvent.ToolCallStarted(callId, toolName, part.ToolInputJson, null)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = now,
                        });
                    }

                    if (completedTools.Add(callId))
                    {
                        var outcome = string.Equals(status, "completed", StringComparison.OrdinalIgnoreCase)
                            ? ToolCallOutcome.Succeeded
                            : ToolCallOutcome.Failed;
                        var summary = outcome == ToolCallOutcome.Succeeded ? part.ToolOutput : (part.ToolError ?? part.ToolOutput);
                        results.Add(new ProviderEvent.ToolCallCompleted(callId, outcome, summary)
                        {
                            InstanceId = InstanceId,
                            ThreadId = session.ThreadId,
                            OwnerEpoch = session.OwnerEpoch,
                            RunId = turn.RunId,
                            Sequence = nextSeq(),
                            OccurredAt = now,
                        });
                    }
                }

                break;

            case "text":
                if (part.Ignored)
                {
                    break;
                }

                var textKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                var deltaText = ComputeUnemittedDelta(textKey, explicitDelta, part.Text, emittedTextLengths);
                if (!string.IsNullOrEmpty(deltaText))
                {
                    results.Add(new ProviderEvent.TextDelta(deltaText, string.IsNullOrWhiteSpace(part.MessageId) ? null : part.MessageId)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = now,
                    });
                }

                break;

            case "reasoning":
                var reasoningKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                var deltaReasoning = ComputeUnemittedDelta(reasoningKey, explicitDelta, part.Text, emittedReasoningLengths);
                if (!string.IsNullOrEmpty(deltaReasoning))
                {
                    results.Add(new ProviderEvent.ReasoningDelta(deltaReasoning)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = now,
                    });
                }

                break;

            case "compaction":
                var compKey = !string.IsNullOrWhiteSpace(part.Id) ? part.Id : part.MessageId;
                if (emittedCompactionParts.Add(compKey))
                {
                    var contextTokens = OpenCodeHttpHelpers.ComputeContextTokens(latestUsage);
                    results.Add(new ProviderEvent.CompactionTriggered(
                        Mode: part.AutoCompaction ? CompactionMode.Native : CompactionMode.Manual,
                        Trigger: part.AutoCompaction ? CompactionTrigger.Threshold : CompactionTrigger.Manual,
                        TokensBefore: contextTokens > 0 ? contextTokens : null)
                    {
                        InstanceId = InstanceId,
                        ThreadId = session.ThreadId,
                        OwnerEpoch = session.OwnerEpoch,
                        RunId = turn.RunId,
                        Sequence = nextSeq(),
                        OccurredAt = now,
                    });
                }

                break;
        }
    }

    private static string? ComputeUnemittedDelta(
        string key,
        string? explicitDelta,
        string? fullText,
        Dictionary<string, int> emittedLengths)
    {
        emittedLengths.TryGetValue(key, out var alreadyEmitted);

        if (!string.IsNullOrEmpty(fullText))
        {
            if (fullText.Length <= alreadyEmitted)
            {
                return null;
            }

            emittedLengths[key] = fullText.Length;
            return fullText[alreadyEmitted..];
        }

        if (!string.IsNullOrEmpty(explicitDelta))
        {
            emittedLengths[key] = alreadyEmitted + explicitDelta.Length;
            return explicitDelta;
        }

        return null;
    }

    private static string? ExtractSessionId(JsonElement props)
    {
        var sessionId = OpenCodeHttpHelpers.ReadString(props, "sessionID");
        if (!string.IsNullOrWhiteSpace(sessionId))
        {
            return sessionId;
        }

        if (props.TryGetProperty("part", out var partEl) && partEl.ValueKind == JsonValueKind.Object)
        {
            sessionId = OpenCodeHttpHelpers.ReadString(partEl, "sessionID");
            if (!string.IsNullOrWhiteSpace(sessionId))
            {
                return sessionId;
            }
        }

        if (props.TryGetProperty("info", out var infoEl) && infoEl.ValueKind == JsonValueKind.Object)
        {
            return OpenCodeHttpHelpers.ReadString(infoEl, "sessionID");
        }

        return null;
    }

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
