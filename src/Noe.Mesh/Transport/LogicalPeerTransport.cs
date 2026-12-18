using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

/// <summary>
/// Maintains at most one active logical peer connection per remote <see cref="PeerId"/> (§9.3):
/// deterministic dual-dial tie-breaking, connection generations, stale-generation dropping,
/// ordered retransmission of unacked frames across generations, sliding deduplication with acks,
/// reconnect suppression for sleeping/evacuating/deleted/revoked peers, exponential backoff via
/// <see cref="TimeProvider"/>, and W3C <c>traceparent</c> propagation (§23.2).
/// </summary>
public sealed class LogicalPeerTransport : IPeerTransport
{
    private sealed class StreamState
    {
        public readonly SortedDictionary<long, PeerWireFrame> Pending = [];
        public readonly SortedSet<long> OutOfOrderReceived = [];
        public readonly List<TaskCompletionSource> SpaceWaiters = [];
        public readonly SemaphoreSlim ReceiveDeliveryGate = new(1, 1);
        public long NextSendSeq = 1;
        public long LastAckedSeq;
        public long ContiguousReceivedSeq;
    }

    private sealed class ChannelSession(IPeerWireChannel channel, long generation, CancellationTokenSource lifetimeCts)
    {
        public IPeerWireChannel Channel { get; } = channel;
        public long Generation { get; } = generation;
        public CancellationTokenSource LifetimeCts { get; } = lifetimeCts;
        public Task? ReceiveTask;
        private int _cancelled;
        private int _ctsDisposed;

        public void RequestCancel()
        {
            if (Interlocked.Exchange(ref _cancelled, 1) != 0)
                return;
            try
            {
                LifetimeCts.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
        }

        public void DisposeCts()
        {
            RequestCancel();
            if (Interlocked.Exchange(ref _ctsDisposed, 1) != 0)
                return;
            try
            {
                LifetimeCts.Dispose();
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    private static readonly PeerStream[] StreamOrder = [PeerStream.Oplog, PeerStream.Journals, PeerStream.Rpc];

    private readonly IPeerWireDialer _dialer;
    private readonly IPeerStateChecker _stateChecker;
    private readonly PeerTransportOptions _options;
    private readonly TimeProvider _timeProvider;
    private PeerDedupeWindow _dedupe;

    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly Lock _stateGate = new();
    private readonly Dictionary<PeerStream, StreamState> _streams = new()
    {
        [PeerStream.Oplog] = new(),
        [PeerStream.Journals] = new(),
        [PeerStream.Rpc] = new()
    };

    private readonly Dictionary<PeerStream, Channel<PeerEnvelope>> _streamInboundEnvelopes;
    private readonly Channel<PeerWireFrame> _inboundWireFrames;
    private readonly ConcurrentDictionary<RequestId, string> _traceParentsByDedupeKey = new();
    private readonly Queue<RequestId> _traceKeyFifo = new();

    private readonly CancellationTokenSource _disposeCts = new();

    private PeerIncarnation _remote;
    private long _connectionGeneration;
    private IPeerWireChannel? _activeChannel;
    private ChannelSession? _activeSession;
    private PeerIncarnation? _activeInitiator;
    private CancellationTokenSource? _reconnectCts;
    private Task? _reconnectTask;
    private string? _lastReceivedTraceParent;
    private int _disposed;

    private long _dialAttempts;
    private long _suppressedReconnects;
    private long _droppedStaleGenerationFrames;
    private long _droppedDuplicateFrames;
    private long _retransmittedFrames;
    private long _sentFrames;
    private long _receivedFrames;
    private long _ackedFrames;
    private long _closedDuplicates;

    public LogicalPeerTransport(
        PeerIncarnation local,
        PeerIncarnation remote,
        IPeerWireDialer dialer,
        IPeerStateChecker? stateChecker = null,
        PeerTransportOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        Local = local ?? throw new ArgumentNullException(nameof(local));
        _remote = remote ?? throw new ArgumentNullException(nameof(remote));
        _dialer = dialer ?? throw new ArgumentNullException(nameof(dialer));
        _stateChecker = stateChecker ?? new InMemoryPeerStateChecker();
        _options = options ?? new PeerTransportOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxPendingFramesPerStream);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.DedupeWindowSize);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.InboundQueueCapacity);

        _dedupe = new PeerDedupeWindow(_options.DedupeWindowSize);

        var streamChannelOptions = new BoundedChannelOptions(_options.InboundQueueCapacity)
        {
            FullMode = BoundedChannelFullMode.Wait,
            SingleReader = false,
            SingleWriter = false
        };
        _streamInboundEnvelopes = new()
        {
            [PeerStream.Oplog] = Channel.CreateBounded<PeerEnvelope>(streamChannelOptions),
            [PeerStream.Journals] = Channel.CreateBounded<PeerEnvelope>(streamChannelOptions),
            [PeerStream.Rpc] = Channel.CreateBounded<PeerEnvelope>(streamChannelOptions)
        };

        var diagnosticChannelOptions = new BoundedChannelOptions(_options.InboundQueueCapacity)
        {
            FullMode = BoundedChannelFullMode.DropOldest,
            SingleReader = false,
            SingleWriter = false
        };
        _inboundWireFrames = Channel.CreateBounded<PeerWireFrame>(diagnosticChannelOptions);
    }

    public PeerIncarnation Local { get; }

    public PeerIncarnation Remote
    {
        get
        {
            lock (_stateGate)
                return _remote;
        }
    }

    public long ConnectionGeneration => Volatile.Read(ref _connectionGeneration);

    public bool HasActiveConnection
    {
        get
        {
            lock (_stateGate)
                return _activeChannel is { IsClosed: false };
        }
    }

    public string? LastReceivedTraceParent => Volatile.Read(ref _lastReceivedTraceParent);

    public long LastSentSeq(PeerStream stream)
    {
        lock (_stateGate)
            return _streams[stream].NextSendSeq - 1;
    }

    public long LastAckedSeq(PeerStream stream)
    {
        lock (_stateGate)
            return _streams[stream].LastAckedSeq;
    }

    public int PendingFrameCount(PeerStream stream)
    {
        lock (_stateGate)
            return _streams[stream].Pending.Count;
    }

    public int PendingTotalFrameCount
    {
        get
        {
            lock (_stateGate)
            {
                int total = 0;
                foreach (var state in _streams.Values)
                    total += state.Pending.Count;
                return total;
            }
        }
    }

    public PeerTransportSnapshot Snapshot => new(
        ConnectionGeneration: Volatile.Read(ref _connectionGeneration),
        HasActiveConnection: HasActiveConnection,
        DialAttempts: Interlocked.Read(ref _dialAttempts),
        SuppressedReconnects: Interlocked.Read(ref _suppressedReconnects),
        DroppedStaleGenerationFrames: Interlocked.Read(ref _droppedStaleGenerationFrames),
        DroppedDuplicateFrames: Interlocked.Read(ref _droppedDuplicateFrames),
        RetransmittedFrames: Interlocked.Read(ref _retransmittedFrames),
        SentFrames: Interlocked.Read(ref _sentFrames),
        ReceivedFrames: Interlocked.Read(ref _receivedFrames),
        AckedFrames: Interlocked.Read(ref _ackedFrames),
        ClosedDuplicates: Interlocked.Read(ref _closedDuplicates),
        PendingTotalFrames: PendingTotalFrameCount);

    public bool TryGetReceivedTraceParent(RequestId dedupeKey, out string? traceParent) =>
        _traceParentsByDedupeKey.TryGetValue(dedupeKey, out traceParent);

    /// <summary>
    /// Initiates an outbound connection to <see cref="Remote"/> unless reconnect is suppressed
    /// by <see cref="IPeerStateChecker"/>.
    /// </summary>
    public async ValueTask<bool> ConnectAsync(CancellationToken ct = default)
    {
        ThrowIfDisposed();
        if (_stateChecker.SuppressesReconnect(Remote.PeerId))
        {
            Interlocked.Increment(ref _suppressedReconnects);
            return false;
        }

        long gen;
        lock (_stateGate)
        {
            if (_connectionGeneration == 0)
                _connectionGeneration = 1;
            gen = _connectionGeneration;
        }

        Interlocked.Increment(ref _dialAttempts);
        var channel = await _dialer.DialAsync(Local, Remote.PeerId, gen, ct).ConfigureAwait(false);
        return await AttachChannelAsync(channel, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Attaches an inbound or outbound wire channel. Applies deterministic tie-breaking:
    /// higher <c>ConnectionGeneration</c> wins; on equal generation, higher ordinal
    /// <c>(PeerId, Incarnation)</c> of the initiator wins. Superseded channels are closed cleanly.
    /// </summary>
    public async ValueTask<bool> AttachChannelAsync(IPeerWireChannel channel, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(channel);
        ThrowIfDisposed();

        if (channel.Remote.PeerId != Remote.PeerId)
            throw new ArgumentException($"Channel remote '{channel.Remote.PeerId}' does not match transport remote '{Remote.PeerId}'.", nameof(channel));

        var candidateInitiator = PeerTieBreaker.GetInitiator(channel);
        ChannelSession? displacedSession = null;
        CancellationTokenSource? oldReconnectCts = null;
        ChannelSession newSession;
        CancellationToken sessionToken;
        List<TaskCompletionSource>? waitersToRelease = null;
        long activeGen;

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            bool accepted;
            lock (_stateGate)
            {
                if (ReferenceEquals(_activeChannel, channel))
                    return true;

                // Treat a closed active channel as replaceable by any generation >= current.
                bool activeAlive = _activeChannel is { IsClosed: false };
                if (activeAlive)
                {
                    accepted = PeerTieBreaker.CandidateWins(
                        _connectionGeneration,
                        _activeInitiator,
                        channel.ConnectionGeneration,
                        candidateInitiator);
                }
                else
                {
                    accepted = channel.ConnectionGeneration >= _connectionGeneration;
                }

                if (!accepted)
                {
                    Interlocked.Increment(ref _closedDuplicates);
                    activeGen = _connectionGeneration;
                    newSession = null!;
                    sessionToken = CancellationToken.None;
                }
                else
                {
                    displacedSession = _activeSession;
                    if (_activeChannel is not null)
                        Interlocked.Increment(ref _closedDuplicates);

                    oldReconnectCts = _reconnectCts;
                    _reconnectCts = null;

                    if (channel.ConnectionGeneration > _connectionGeneration)
                        _connectionGeneration = channel.ConnectionGeneration;
                    activeGen = _connectionGeneration;

                    SwitchRemoteIncarnationLocked(channel.Remote, out waitersToRelease);
                    var lifetimeCts = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
                    newSession = new ChannelSession(channel, activeGen, lifetimeCts);
                    sessionToken = lifetimeCts.Token;
                    _activeChannel = channel;
                    _activeSession = newSession;
                    _activeInitiator = candidateInitiator;
                }
            }
        }
        finally
        {
            _lifecycleGate.Release();
        }

        if (waitersToRelease is not null)
        {
            foreach (var waiter in waitersToRelease)
                waiter.TrySetResult();
        }

        if (newSession is null)
        {
            await SafeCloseAsync(channel, "superseded_by_tie_break", ct).ConfigureAwait(false);
            return false;
        }

        if (oldReconnectCts is not null)
        {
            TryCancelAndDispose(oldReconnectCts);
        }

        // Cancel, drain, and close the displaced session OUTSIDE _lifecycleGate so CloseAsync /
        // InvalidateTransportAsync can never deadlock and the old receive loop finishes before the
        // replacement receive loop starts (prevents reconnect duplicate delivery).
        if (displacedSession is not null)
        {
            displacedSession.RequestCancel();
            if (displacedSession.ReceiveTask is { } oldReceiveTask)
                await IgnoreCancellationAsync(oldReceiveTask).ConfigureAwait(false);
            await SafeCloseAsync(displacedSession.Channel, "superseded_by_new_connection", CancellationToken.None).ConfigureAwait(false);
            displacedSession.DisposeCts();
        }

        // Check if CloseAsync / InvalidateTransportAsync / another AttachChannelAsync already superseded us.
        if (sessionToken.IsCancellationRequested || !IsActiveSession(newSession))
        {
            await CleanupSessionAsync(newSession, "superseded_during_init").ConfigureAwait(false);
            return false;
        }

        try
        {
            // Handshake wire I/O executes OUTSIDE _lifecycleGate with a bounded timeout linked to the
            // per-channel lifetime token (never the reconnect-loop token we just cancelled above) so
            // CloseAsync/InvalidateTransportAsync cancels it immediately.
            using var handshakeTimeoutCts = new CancellationTokenSource(_options.HandshakeTimeout, _timeProvider);
            using var handshakeCts = CancellationTokenSource.CreateLinkedTokenSource(sessionToken, handshakeTimeoutCts.Token);
            var initCt = handshakeCts.Token;

            var (tp, _) = PeerTraceContext.CaptureCurrent();
            var hello = PeerWireFrame.CreateHello(Local, activeGen, traceParent: tp);
            try
            {
                await channel.SendFrameAsync(hello, initCt).ConfigureAwait(false);
            }
            catch (Exception) when (channel.IsClosed)
            {
                // Channel closed concurrently by remote tie-break; receive loop will observe closure cleanly.
            }

            bool startReceive;
            lock (_stateGate)
            {
                startReceive = ReferenceEquals(_activeSession, newSession) && !sessionToken.IsCancellationRequested;
                if (startReceive)
                    newSession.ReceiveTask = Task.Run(() => RunReceiveLoopAsync(newSession, sessionToken), CancellationToken.None);
            }

            if (!startReceive)
            {
                await CleanupSessionAsync(newSession, "superseded_during_init").ConfigureAwait(false);
                return false;
            }

            // Retransmit all in-flight unacked frames in order under the new generation.
            await RetransmitPendingAsync(channel, activeGen, initCt).ConfigureAwait(false);
            return IsActiveSession(newSession);
        }
        catch (OperationCanceledException) when (sessionToken.IsCancellationRequested && !ct.IsCancellationRequested && !_disposeCts.IsCancellationRequested)
        {
            // Cancelled cleanly by CloseAsync, InvalidateTransportAsync, or a superseding AttachChannelAsync.
            await CleanupSessionAsync(newSession, "init_cancelled").ConfigureAwait(false);
            return false;
        }
        catch
        {
            await CleanupSessionAsync(newSession, "init_failed").ConfigureAwait(false);
            throw;
        }
    }

    /// <summary>
    /// Invalidates the current transport (e.g. <c>memory_not_restored</c> or NetBird IP change),
    /// bumps <see cref="ConnectionGeneration"/> so stale-generation inbound frames are dropped immediately,
    /// closes the old channel, and optionally dials a replacement transport (retransmitting unacked frames).
    /// </summary>
    public async ValueTask<long> InvalidateTransportAsync(
        string? reason = null,
        bool reconnect = true,
        CancellationToken ct = default)
    {
        ThrowIfDisposed();

        // Pre-cancel any active handshake/receive/reconnect BEFORE waiting on _lifecycleGate.
        ChannelSession? preSession;
        CancellationTokenSource? preReconnect;
        lock (_stateGate)
        {
            preSession = _activeSession;
            preReconnect = _reconnectCts;
        }
        preSession?.RequestCancel();
        TryCancel(preReconnect);

        ChannelSession? oldSession;
        CancellationTokenSource? oldReconnectCts;
        long newGen;

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            lock (_stateGate)
            {
                _connectionGeneration = checked(_connectionGeneration + 1);
                newGen = _connectionGeneration;
                oldSession = _activeSession;
                _activeSession = null;
                _activeChannel = null;
                _activeInitiator = null;
                oldReconnectCts = _reconnectCts;
                _reconnectCts = null;
            }
        }
        finally
        {
            _lifecycleGate.Release();
        }

        if (oldReconnectCts is not null)
            TryCancelAndDispose(oldReconnectCts);

        if (oldSession is not null)
        {
            oldSession.RequestCancel();
            if (oldSession.ReceiveTask is { } oldReceiveTask)
                await IgnoreCancellationAsync(oldReceiveTask).ConfigureAwait(false);
            await SafeCloseAsync(oldSession.Channel, reason ?? "transport_invalidated", ct).ConfigureAwait(false);
            oldSession.DisposeCts();
        }

        if (reconnect)
        {
            if (_stateChecker.SuppressesReconnect(Remote.PeerId))
            {
                Interlocked.Increment(ref _suppressedReconnects);
            }
            else
            {
                Interlocked.Increment(ref _dialAttempts);
                var channel = await _dialer.DialAsync(Local, Remote.PeerId, newGen, ct).ConfigureAwait(false);
                await AttachChannelAsync(channel, ct).ConfigureAwait(false);
            }
        }

        return newGen;
    }

    /// <summary>
    /// Cancels any active reconnect loop immediately when the peer transitions to a suppressed state.
    /// </summary>
    public void NotifyPeerStateChanged()
    {
        if (!_stateChecker.SuppressesReconnect(Remote.PeerId))
            return;

        CancellationTokenSource? cts;
        lock (_stateGate)
        {
            cts = _reconnectCts;
            _reconnectCts = null;
        }

        if (cts is not null)
        {
            Interlocked.Increment(ref _suppressedReconnects);
            TryCancelAndDispose(cts);
        }
    }

    public ValueTask SendAsync(PeerEnvelope envelope, CancellationToken ct) =>
        SendWithHeadersAsync(envelope, headers: null, ct);

    public async ValueTask SendWithHeadersAsync(
        PeerEnvelope envelope,
        IReadOnlyDictionary<string, string>? headers,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        ThrowIfDisposed();

        var (traceParent, traceState) = PeerTraceContext.CaptureCurrent();

        PeerWireFrame frame;
        ChannelSession? session;
        CancellationToken channelLifetimeCt;

        while (true)
        {
            TaskCompletionSource? waiter = null;
            lock (_stateGate)
            {
                ct.ThrowIfCancellationRequested();
                ThrowIfDisposed();

                var state = _streams[envelope.Stream];
                if (state.Pending.Count >= _options.MaxPendingFramesPerStream)
                {
                    waiter = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    state.SpaceWaiters.Add(waiter);
                }
                else
                {
                    if (_connectionGeneration == 0)
                        _connectionGeneration = 1;

                    long seq = checked(state.NextSendSeq++);
                    long gen = _connectionGeneration;
                    long ack = state.ContiguousReceivedSeq;

                    frame = PeerWireFrame.FromEnvelope(
                        envelope,
                        connectionGeneration: gen,
                        seq: seq,
                        ack: ack,
                        sender: Local,
                        traceParent: traceParent,
                        traceState: traceState,
                        headers: headers);

                    state.Pending[seq] = frame;
                    session = _activeSession;
                    channelLifetimeCt = session is not null ? session.LifetimeCts.Token : CancellationToken.None;
                    break;
                }
            }

            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, _disposeCts.Token);
            try
            {
                await waiter.Task.WaitAsync(linked.Token).ConfigureAwait(false);
            }
            catch
            {
                lock (_stateGate)
                    _streams[envelope.Stream].SpaceWaiters.Remove(waiter);
                throw;
            }
        }

        Interlocked.Increment(ref _sentFrames);

        if (session is { Channel.IsClosed: false })
        {
            var channel = session.Channel;
            Task sendTask;
            try
            {
                // Transmit admitted frame using the channel's own lifetime token so caller cancellation
                // cannot leave an unsent sequence gap on an open channel.
                sendTask = channel.SendFrameAsync(frame, channelLifetimeCt).AsTask();
            }
            catch (Exception)
            {
                await InvalidateBrokenSessionAsync(session, "send_failed").ConfigureAwait(false);
                if (channel.IsClosed || !IsActiveSession(session))
                    return;
                throw;
            }

            if (sendTask.IsCompletedSuccessfully)
                return;

            try
            {
                await sendTask.WaitAsync(ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested && !channelLifetimeCt.IsCancellationRequested)
            {
                // Observe any eventual fault on sendTask; if it is still incomplete when the caller
                // gives up, tear down the channel so reconnect triggers retransmission with no gap.
                _ = sendTask.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
                if (!sendTask.IsCompletedSuccessfully)
                    await InvalidateBrokenSessionAsync(session, "send_cancelled_after_admission").ConfigureAwait(false);
                throw;
            }
            catch (Exception)
            {
                await InvalidateBrokenSessionAsync(session, "send_failed").ConfigureAwait(false);
                if (channel.IsClosed || !IsActiveSession(session))
                    return;
                throw;
            }
        }
    }

    public async IAsyncEnumerable<PeerEnvelope> ReceiveAsync([EnumeratorCancellation] CancellationToken ct)
    {
        var readers = new ChannelReader<PeerEnvelope>[StreamOrder.Length];
        for (int i = 0; i < StreamOrder.Length; i++)
            readers[i] = _streamInboundEnvelopes[StreamOrder[i]].Reader;

        int start = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();

            bool yielded = false;
            for (int i = 0; i < readers.Length; i++)
            {
                int idx = (start + i) % readers.Length;
                if (readers[idx].TryRead(out var item))
                {
                    start = (idx + 1) % readers.Length;
                    yield return item;
                    yielded = true;
                    break;
                }
            }

            if (yielded)
                continue;

            using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            var waits = new List<Task<bool>>(readers.Length);
            foreach (var reader in readers)
            {
                if (!reader.Completion.IsCompleted)
                    waits.Add(reader.WaitToReadAsync(waitCts.Token).AsTask());
            }

            if (waits.Count == 0)
                yield break;

            var completed = await Task.WhenAny(waits).ConfigureAwait(false);
            await waitCts.CancelAsync().ConfigureAwait(false);
            foreach (var task in waits)
            {
                if (task != completed)
                    _ = task.ContinueWith(static t => _ = t.Exception, TaskContinuationOptions.OnlyOnFaulted);
            }

            if (!ct.IsCancellationRequested && completed.IsCompletedSuccessfully)
                continue;

            ct.ThrowIfCancellationRequested();
        }
    }

    /// <summary>
    /// Reads inbound envelopes for a single <see cref="PeerStream"/> without competing with or discarding
    /// envelopes queued on other streams.
    /// </summary>
    public async IAsyncEnumerable<PeerEnvelope> ReceiveStreamAsync(
        PeerStream stream,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        if (!_streamInboundEnvelopes.TryGetValue(stream, out var channel))
            throw new ArgumentOutOfRangeException(nameof(stream), stream, "Unsupported peer stream.");

        await foreach (var envelope in channel.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            yield return envelope;
    }

    /// <summary>
    /// Reads full wire frames including W3C <c>traceparent</c>, <c>tracestate</c>, and metadata headers.
    /// </summary>
    public async IAsyncEnumerable<PeerWireFrame> ReceiveWireFramesAsync([EnumeratorCancellation] CancellationToken ct)
    {
        await foreach (var frame in _inboundWireFrames.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            yield return frame;
    }

    /// <summary>
    /// Computes exponential backoff delay (250 ms → 30 s cap by default) with bounded jitter.
    /// </summary>
    public TimeSpan ComputeReconnectDelay(int attemptIndex)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(attemptIndex);
        double baseMs = _options.InitialReconnectDelay.TotalMilliseconds;
        double capMs = _options.MaxReconnectDelay.TotalMilliseconds;
        double rawMs = attemptIndex >= 30
            ? capMs
            : Math.Min(capMs, baseMs * Math.Pow(2, attemptIndex));

        double jitterRatio = Math.Clamp(_options.BackoffJitterRatio, 0.0, 1.0);
        if (jitterRatio > 0)
        {
            double sample = (_options.JitterSource ?? (() => Random.Shared.NextDouble()))();
            double factor = 1.0 + ((sample * 2.0) - 1.0) * jitterRatio;
            rawMs = Math.Clamp(rawMs * factor, 0.0, capMs);
        }

        return TimeSpan.FromMilliseconds(rawMs);
    }

    public async ValueTask CloseAsync(string? reason = null, CancellationToken ct = default)
    {
        // Pre-cancel any in-flight handshake or receive loop BEFORE acquiring _lifecycleGate
        // so CloseAsync can never deadlock behind a stalled Hello or retransmission.
        ChannelSession? preSession;
        CancellationTokenSource? preReconnect;
        lock (_stateGate)
        {
            preSession = _activeSession;
            preReconnect = _reconnectCts;
        }
        preSession?.RequestCancel();
        TryCancel(preReconnect);

        ChannelSession? session;
        CancellationTokenSource? reconnectCts;

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            lock (_stateGate)
            {
                session = _activeSession;
                _activeSession = null;
                _activeChannel = null;
                _activeInitiator = null;
                reconnectCts = _reconnectCts;
                _reconnectCts = null;
            }
        }
        finally
        {
            _lifecycleGate.Release();
        }

        if (reconnectCts is not null)
            TryCancelAndDispose(reconnectCts);

        if (session is not null)
        {
            session.RequestCancel();
            if (session.ReceiveTask is { } receiveTask)
                await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);
            await SafeCloseAsync(session.Channel, reason ?? "clean_close", ct).ConfigureAwait(false);
            session.DisposeCts();
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        await _disposeCts.CancelAsync().ConfigureAwait(false);

        ChannelSession? session;
        CancellationTokenSource? reconnectCts;
        Task? reconnectTask;
        List<TaskCompletionSource> waiters = [];

        lock (_stateGate)
        {
            session = _activeSession;
            _activeSession = null;
            _activeChannel = null;
            _activeInitiator = null;
            reconnectCts = _reconnectCts;
            _reconnectCts = null;
            reconnectTask = _reconnectTask;
            _reconnectTask = null;

            foreach (var state in _streams.Values)
            {
                waiters.AddRange(state.SpaceWaiters);
                state.SpaceWaiters.Clear();
            }
        }

        session?.RequestCancel();
        if (reconnectCts is not null)
            TryCancelAndDispose(reconnectCts);

        foreach (var waiter in waiters)
            waiter.TrySetCanceled(_disposeCts.Token);

        foreach (var ch in _streamInboundEnvelopes.Values)
            ch.Writer.TryComplete();
        _inboundWireFrames.Writer.TryComplete();

        if (session is not null)
        {
            await SafeCloseAsync(session.Channel, "disposed", CancellationToken.None).ConfigureAwait(false);
            if (session.ReceiveTask is { } receiveTask)
                await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);
            session.DisposeCts();
        }

        if (reconnectTask is not null)
            await IgnoreCancellationAsync(reconnectTask).ConfigureAwait(false);

        foreach (var state in _streams.Values)
            state.ReceiveDeliveryGate.Dispose();

        _disposeCts.Dispose();
        _lifecycleGate.Dispose();
    }

    private async Task RetransmitPendingAsync(IPeerWireChannel channel, long newGeneration, CancellationToken ct)
    {
        List<PeerWireFrame> toResend = [];
        lock (_stateGate)
        {
            foreach (var (stream, state) in _streams)
            {
                long ack = state.ContiguousReceivedSeq;
                foreach (var kvp in state.Pending)
                {
                    toResend.Add(kvp.Value with
                    {
                        ConnectionGeneration = newGeneration,
                        Ack = ack,
                        Stream = stream
                    });
                }
            }
        }

        foreach (var frame in toResend)
        {
            if (channel.IsClosed)
                break;

            try
            {
                await channel.SendFrameAsync(frame, ct).ConfigureAwait(false);
                Interlocked.Increment(ref _retransmittedFrames);
            }
            catch (Exception) when (channel.IsClosed)
            {
                break;
            }
        }
    }

    private async Task RunReceiveLoopAsync(ChannelSession session, CancellationToken ct)
    {
        var channel = session.Channel;
        bool closedByRemote = false;
        try
        {
            await foreach (var frame in channel.ReadFramesAsync(ct).ConfigureAwait(false))
            {
                if (!IsActiveSession(session))
                    return;

                long currentGen = Volatile.Read(ref _connectionGeneration);
                if (frame.ConnectionGeneration < currentGen || channel.ConnectionGeneration < currentGen)
                {
                    Interlocked.Increment(ref _droppedStaleGenerationFrames);
                    continue;
                }

                // Honor piggybacked cumulative acks only from the active remote incarnation.
                PeerIncarnationId activeRemoteIncarnation;
                lock (_stateGate)
                    activeRemoteIncarnation = _remote.Incarnation;

                if (frame.Kind is PeerWireFrameKind.Ack or PeerWireFrameKind.Data &&
                    frame.Sender.Incarnation != activeRemoteIncarnation)
                {
                    Interlocked.Increment(ref _droppedStaleGenerationFrames);
                    continue;
                }

                if (frame.Ack > 0 && frame.Kind is PeerWireFrameKind.Ack or PeerWireFrameKind.Data)
                    ProcessAck(frame.Stream, frame.Ack);

                switch (frame.Kind)
                {
                    case PeerWireFrameKind.Hello:
                        List<TaskCompletionSource>? waitersToRelease = null;
                        lock (_stateGate)
                        {
                            if (ReferenceEquals(_activeSession, session) && frame.ConnectionGeneration >= _connectionGeneration)
                                SwitchRemoteIncarnationLocked(frame.Sender, out waitersToRelease);
                        }

                        if (waitersToRelease is not null)
                        {
                            foreach (var waiter in waitersToRelease)
                                waiter.TrySetResult();
                        }
                        break;

                    case PeerWireFrameKind.Ack:
                        break;

                    case PeerWireFrameKind.Data:
                        await HandleInboundDataAsync(session, frame, ct).ConfigureAwait(false);
                        break;

                    case PeerWireFrameKind.Close:
                        var closeReason = frame.Payload.IsEmpty
                            ? string.Empty
                            : System.Text.Encoding.UTF8.GetString(frame.Payload.Span);
                        bool intentionalClose = closeReason is
                            "superseded_by_tie_break" or
                            "superseded_by_new_connection" or
                            "clean_close" or
                            "remote_close_ack" or
                            "disposed";
                        closedByRemote = !intentionalClose;
                        await SafeCloseAsync(channel, "remote_close_ack", CancellationToken.None).ConfigureAwait(false);
                        return;
                }
            }

            closedByRemote = true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested || _disposeCts.IsCancellationRequested)
        {
            // Expected when superseded or disposed.
        }
        catch (Exception)
        {
            closedByRemote = true;
        }
        finally
        {
            bool shouldReconnect = false;
            CancellationTokenSource? reconnectCts = null;

            if (closedByRemote && !_disposeCts.IsCancellationRequested)
            {
                lock (_stateGate)
                {
                    if (ReferenceEquals(_activeSession, session))
                    {
                        _activeSession = null;
                        _activeChannel = null;
                        _activeInitiator = null;
                        if (_options.AutoReconnect)
                        {
                            if (_stateChecker.SuppressesReconnect(_remote.PeerId))
                            {
                                Interlocked.Increment(ref _suppressedReconnects);
                            }
                            else if (_reconnectCts is null)
                            {
                                reconnectCts = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
                                _reconnectCts = reconnectCts;
                                shouldReconnect = true;
                            }
                        }
                    }
                }
            }

            if (shouldReconnect && reconnectCts is not null)
                _reconnectTask = Task.Run(() => RunReconnectLoopAsync(reconnectCts.Token), CancellationToken.None);
        }
    }

    private async Task HandleInboundDataAsync(ChannelSession session, PeerWireFrame frame, CancellationToken ct)
    {
        var channel = session.Channel;
        StreamState state;
        lock (_stateGate)
            state = _streams[frame.Stream];

        // Serialize dedupe check, delivery enqueue, and dedupe recording per stream so a displaced
        // receive loop can never enqueue an envelope without recording dedupe while its replacement
        // accepts the retransmission.
        await state.ReceiveDeliveryGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PeerIncarnationId remoteIncarnation;
            PeerDedupeWindow dedupe;
            lock (_stateGate)
            {
                if (!ReferenceEquals(_activeSession, session))
                    return;

                if (frame.ConnectionGeneration < _connectionGeneration || channel.ConnectionGeneration < _connectionGeneration)
                {
                    Interlocked.Increment(ref _droppedStaleGenerationFrames);
                    return;
                }

                remoteIncarnation = _remote.Incarnation;
                dedupe = _dedupe;
            }

            if (frame.Sender.Incarnation != remoteIncarnation)
            {
                Interlocked.Increment(ref _droppedStaleGenerationFrames);
                return;
            }

            bool alreadySeen;
            lock (_stateGate)
            {
                alreadySeen = dedupe.Contains(
                    frame.Sender,
                    frame.ConnectionGeneration,
                    frame.Stream,
                    frame.Seq,
                    frame.DedupeKey);
            }

            bool isNew;
            if (!alreadySeen)
            {
                // Accept into the per-stream delivery channel BEFORE committing dedupe or advancing ACKs.
                // If delivery enqueueing fails or is cancelled on connection replacement, neither dedupe nor ACK moves.
                var envelope = frame.ToEnvelope();
                await _streamInboundEnvelopes[frame.Stream].Writer.WriteAsync(envelope, ct).ConfigureAwait(false);

                lock (_stateGate)
                {
                    if (_remote.Incarnation != remoteIncarnation || !ReferenceEquals(dedupe, _dedupe))
                        return;

                    // Once WriteAsync returned successfully, record dedupe immediately (even if this
                    // session was concurrently superseded) so a replacement session will never re-deliver it.
                    isNew = dedupe.TryRecord(
                        frame.Sender,
                        frame.ConnectionGeneration,
                        frame.Stream,
                        frame.Seq,
                        frame.DedupeKey);
                }
            }
            else
            {
                isNew = false;
            }

            long ackSeq;
            lock (_stateGate)
            {
                if (_remote.Incarnation != remoteIncarnation || !ReferenceEquals(_activeSession, session))
                    return;

                // Advance stream sequence tracking even for deduplicated frames (e.g., a retry carrying a
                // previously seen DedupeKey on a new Seq) so the sender's Ack advances and never stalls.
                if (frame.Seq == state.ContiguousReceivedSeq + 1)
                {
                    state.ContiguousReceivedSeq = frame.Seq;
                    while (state.OutOfOrderReceived.Remove(state.ContiguousReceivedSeq + 1))
                        state.ContiguousReceivedSeq++;
                }
                else if (frame.Seq > state.ContiguousReceivedSeq + 1)
                {
                    state.OutOfOrderReceived.Add(frame.Seq);
                }

                ackSeq = state.ContiguousReceivedSeq;
            }

            // Always send an Ack (even for duplicates) so the sender clears its pending window and advances.
            long activeGen = Volatile.Read(ref _connectionGeneration);
            if (!channel.IsClosed)
            {
                var ackFrame = PeerWireFrame.CreateAck(Local, activeGen, frame.Stream, ackSeq, frame.AuthorityTerm);
                try
                {
                    await channel.SendFrameAsync(ackFrame, ct).ConfigureAwait(false);
                }
                catch (Exception) when (channel.IsClosed)
                {
                    // Will be retried after reconnect.
                }
            }

            if (!isNew)
            {
                Interlocked.Increment(ref _droppedDuplicateFrames);
                return;
            }

            if (frame.TraceParent is not null)
            {
                Volatile.Write(ref _lastReceivedTraceParent, frame.TraceParent);
                RecordTraceParent(frame.DedupeKey, frame.TraceParent);
            }

            Interlocked.Increment(ref _receivedFrames);
            // Non-blocking diagnostic fan-out: an undrained wire-frame consumer must never stall receive/ACK loops.
            _inboundWireFrames.Writer.TryWrite(frame);
        }
        finally
        {
            state.ReceiveDeliveryGate.Release();
        }
    }

    private bool SwitchRemoteIncarnationLocked(
        PeerIncarnation newRemote,
        out List<TaskCompletionSource>? waitersToRelease)
    {
        waitersToRelease = null;
        if (newRemote.Incarnation == _remote.Incarnation)
        {
            _remote = newRemote;
            return false;
        }

        _remote = newRemote;
        _dedupe = new PeerDedupeWindow(_options.DedupeWindowSize);
        _traceParentsByDedupeKey.Clear();
        _traceKeyFifo.Clear();
        Volatile.Write(ref _lastReceivedTraceParent, null);

        foreach (var state in _streams.Values)
        {
            state.Pending.Clear();
            state.OutOfOrderReceived.Clear();
            state.NextSendSeq = 1;
            state.LastAckedSeq = 0;
            state.ContiguousReceivedSeq = 0;

            if (state.SpaceWaiters.Count > 0)
            {
                waitersToRelease ??= [];
                waitersToRelease.AddRange(state.SpaceWaiters);
                state.SpaceWaiters.Clear();
            }
        }

        return true;
    }

    private void RecordTraceParent(RequestId dedupeKey, string traceParent)
    {
        if (dedupeKey == default)
            return;

        _traceParentsByDedupeKey[dedupeKey] = traceParent;
        lock (_stateGate)
        {
            _traceKeyFifo.Enqueue(dedupeKey);
            while (_traceKeyFifo.Count > _options.DedupeWindowSize)
            {
                var evicted = _traceKeyFifo.Dequeue();
                _traceParentsByDedupeKey.TryRemove(evicted, out _);
            }
        }
    }

    private void ProcessAck(PeerStream stream, long ackSeq)
    {
        List<TaskCompletionSource>? waitersToRelease = null;
        long newlyAcked = 0;

        lock (_stateGate)
        {
            var state = _streams[stream];
            if (ackSeq <= state.LastAckedSeq)
                return;

            state.LastAckedSeq = ackSeq;
            while (state.Pending.Count > 0)
            {
                var firstKey = state.Pending.Keys.First();
                if (firstKey > ackSeq)
                    break;
                state.Pending.Remove(firstKey);
                newlyAcked++;
            }

            if (state.Pending.Count < _options.MaxPendingFramesPerStream && state.SpaceWaiters.Count > 0)
            {
                waitersToRelease = [.. state.SpaceWaiters];
                state.SpaceWaiters.Clear();
            }
        }

        if (newlyAcked > 0)
            Interlocked.Add(ref _ackedFrames, newlyAcked);

        if (waitersToRelease is not null)
        {
            foreach (var waiter in waitersToRelease)
                waiter.TrySetResult();
        }
    }

    private async Task RunReconnectLoopAsync(CancellationToken ct)
    {
        int attempt = 0;
        while (!ct.IsCancellationRequested)
        {
            if (_stateChecker.SuppressesReconnect(Remote.PeerId))
            {
                Interlocked.Increment(ref _suppressedReconnects);
                return;
            }

            if (_options.MaxReconnectAttempts > 0 && attempt >= _options.MaxReconnectAttempts)
                return;

            var delay = ComputeReconnectDelay(attempt);
            attempt++;

            try
            {
                if (delay > TimeSpan.Zero)
                    await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }

            if (_stateChecker.SuppressesReconnect(Remote.PeerId))
            {
                Interlocked.Increment(ref _suppressedReconnects);
                return;
            }

            if (HasActiveConnection)
                return;

            long nextGen;
            lock (_stateGate)
            {
                _connectionGeneration = checked(_connectionGeneration + 1);
                nextGen = _connectionGeneration;
            }

            try
            {
                Interlocked.Increment(ref _dialAttempts);
                var channel = await _dialer.DialAsync(Local, Remote.PeerId, nextGen, ct).ConfigureAwait(false);
                if (await AttachChannelAsync(channel, ct).ConfigureAwait(false))
                    return;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception)
            {
                // Continue exponential backoff while peer remains Active.
            }
        }
    }

    private bool IsActiveSession(ChannelSession session)
    {
        lock (_stateGate)
            return ReferenceEquals(_activeSession, session);
    }

    private async ValueTask CleanupSessionAsync(ChannelSession session, string reason)
    {
        bool wasActive;
        lock (_stateGate)
        {
            wasActive = ReferenceEquals(_activeSession, session);
            if (wasActive)
            {
                _activeSession = null;
                _activeChannel = null;
                _activeInitiator = null;
            }
        }

        session.RequestCancel();
        if (session.ReceiveTask is { } receiveTask)
            await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);

        if (wasActive)
            await SafeCloseAsync(session.Channel, reason, CancellationToken.None).ConfigureAwait(false);

        session.DisposeCts();
    }

    private async ValueTask InvalidateBrokenSessionAsync(ChannelSession session, string reason)
    {
        bool shouldReconnect = false;
        CancellationTokenSource? reconnectCts = null;
        bool wasActive;

        lock (_stateGate)
        {
            wasActive = ReferenceEquals(_activeSession, session);
            if (wasActive)
            {
                _activeSession = null;
                _activeChannel = null;
                _activeInitiator = null;
                if (_options.AutoReconnect && !_disposeCts.IsCancellationRequested)
                {
                    if (_stateChecker.SuppressesReconnect(_remote.PeerId))
                    {
                        Interlocked.Increment(ref _suppressedReconnects);
                    }
                    else if (_reconnectCts is null)
                    {
                        reconnectCts = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
                        _reconnectCts = reconnectCts;
                        shouldReconnect = true;
                    }
                }
            }
        }

        if (!wasActive)
            return;

        session.RequestCancel();
        await SafeCloseAsync(session.Channel, reason, CancellationToken.None).ConfigureAwait(false);
        if (session.ReceiveTask is { } receiveTask)
            await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);
        session.DisposeCts();

        if (shouldReconnect && reconnectCts is not null)
            _reconnectTask = Task.Run(() => RunReconnectLoopAsync(reconnectCts.Token), CancellationToken.None);
    }

    private static void TryCancel(CancellationTokenSource? cts)
    {
        if (cts is null)
            return;
        try
        {
            cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private static void TryCancelAndDispose(CancellationTokenSource cts)
    {
        TryCancel(cts);
        try
        {
            cts.Dispose();
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private async ValueTask SafeCloseAsync(IPeerWireChannel channel, string reason, CancellationToken ct)
    {
        try
        {
            using var timeoutCts = new CancellationTokenSource(_options.CloseHandshakeTimeout, _timeProvider);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);
            await channel.CloseAsync(reason, linkedCts.Token).ConfigureAwait(false);
        }
        catch (Exception)
        {
            // Best-effort close handshake.
        }
        finally
        {
            await channel.DisposeAsync().ConfigureAwait(false);
        }
    }

    private static async Task IgnoreCancellationAsync(Task task)
    {
        try
        {
            await task.ConfigureAwait(false);
        }
        catch (Exception)
        {
            // Swallow background shutdown faults.
        }
    }

    private void ThrowIfDisposed() =>
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
}
