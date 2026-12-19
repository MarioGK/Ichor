using System.Collections.Concurrent;
using System.Globalization;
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
    private const string ReceiveWindowHeader = "noe-receive-window";
    private const string ReplayWindowHeader = "noe-replay-window";
    private static readonly TimeSpan ReplayCooldown = TimeSpan.FromMilliseconds(250);

    private sealed class StreamState
    {
        public readonly Queue<PeerWireFrame> Pending = new();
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
        public int SendWindow;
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
    private readonly int _sendWindow;
    private readonly int _receiveWindow;
    private PeerDedupeWindow _dedupe;

    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly Lock _stateGate = new();
    private readonly StreamState[] _streamStates = [new(), new(), new()];

    private readonly Dictionary<PeerStream, Channel<PeerEnvelope>> _streamInboundEnvelopes;
    private readonly Channel<PeerWireFrame> _inboundWireFrames;
    private readonly ConcurrentDictionary<RequestId, string> _traceParentsByDedupeKey = new();
    private readonly Queue<RequestId> _traceKeyFifo = new();

    private readonly CancellationTokenSource _disposeCts = new();

    private TaskCompletionSource? _inboundWaiter;

    private PeerIncarnation _remote;
    private long _connectionGeneration;
    private long _detachVersion;
    private IPeerWireChannel? _activeChannel;
    private ChannelSession? _activeSession;
    private PeerIncarnation? _activeInitiator;
    private readonly HashSet<Task> _closingReceivers = [];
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
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.ReceiveWindowSize);

        _receiveWindow = _options.ReceiveWindowSize;
        _sendWindow = Math.Min(_options.MaxPendingFramesPerStream, _receiveWindow);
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
        var state = GetStreamState(stream);
        lock (_stateGate)
            return state.NextSendSeq - 1;
    }

    public long LastAckedSeq(PeerStream stream)
    {
        var state = GetStreamState(stream);
        lock (_stateGate)
            return state.LastAckedSeq;
    }

    public int PendingFrameCount(PeerStream stream)
    {
        var state = GetStreamState(stream);
        lock (_stateGate)
            return state.Pending.Count;
    }

    public int PendingTotalFrameCount
    {
        get
        {
            lock (_stateGate)
            {
                int total = 0;
                foreach (var state in _streamStates)
                    total += state.Pending.Count;
                return total;
            }
        }
    }

    private StreamState GetStreamState(PeerStream stream)
    {
        int index = (int)stream;
        if ((uint)index >= (uint)_streamStates.Length)
            throw new KeyNotFoundException($"Unsupported peer stream '{stream}'.");
        return _streamStates[index];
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

        long gen, version;
        lock (_stateGate)
        {
            if (_connectionGeneration == 0)
                _connectionGeneration = 1;
            gen = _connectionGeneration;
            version = _detachVersion;
        }

        return await DialAndAttachAsync(gen, version, ct).ConfigureAwait(false);
    }

    private async ValueTask<bool> DialAndAttachAsync(
        long generation, long version, CancellationToken ct, CancellationTokenSource? loopCts = null)
    {
        IPeerWireChannel? channel = null;
        bool attached = false;
        try
        {
            Interlocked.Increment(ref _dialAttempts);
            channel = await _dialer.DialAsync(Local, Remote.PeerId, generation, ct).ConfigureAwait(false);
            attached = await AttachChannelCoreAsync(channel, version, ct, loopCts).ConfigureAwait(false);
            return attached;
        }
        finally
        {
            // A dial may ignore cancellation and return after disposal, before attachment
            // can take ownership of the new endpoint or clean it up.
            if (!attached && channel is { IsClosed: false })
                await SafeCloseAsync(channel, "dial_abandoned", CancellationToken.None).ConfigureAwait(false);

            // An explicit dial owns recovery until a session takes over. A later close or
            // invalidation supersedes it, including when the dial itself was cancelled.
            if (!attached && loopCts is null)
            {
                lock (_stateGate)
                {
                    if (_detachVersion == version && _activeChannel is not { IsClosed: false })
                        ReconnectIfPendingLocked();
                }
            }
        }
    }

    /// <summary>
    /// Attaches an inbound or outbound wire channel. Applies deterministic tie-breaking:
    /// higher <c>ConnectionGeneration</c> wins; on equal generation, higher ordinal
    /// <c>(PeerId, Incarnation)</c> of the initiator wins. Superseded channels are closed cleanly.
    /// </summary>
    public ValueTask<bool> AttachChannelAsync(IPeerWireChannel channel, CancellationToken ct = default) =>
        AttachChannelCoreAsync(channel, Volatile.Read(ref _detachVersion), ct);

    private bool IsCurrentDialLocked(long version, CancellationTokenSource? loopCts) =>
        _detachVersion == version && (loopCts is null || ReferenceEquals(_reconnectCts, loopCts));

    private async ValueTask<bool> AttachChannelCoreAsync(
        IPeerWireChannel channel, long version, CancellationToken ct, CancellationTokenSource? loopCts = null)
    {
        ArgumentNullException.ThrowIfNull(channel);
        ThrowIfDisposed();

        if (channel.Remote.PeerId != Remote.PeerId)
            throw new ArgumentException($"Channel remote '{channel.Remote.PeerId}' does not match transport remote '{Remote.PeerId}'.", nameof(channel));

        var candidateInitiator = PeerTieBreaker.GetInitiator(channel);
        ChannelSession? displacedSession = null;
        ChannelSession newSession;
        CancellationToken sessionToken;
        List<TaskCompletionSource>? waitersToRelease = null;
        long activeGen;

        try
        {
            await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            bool active;
            lock (_stateGate)
            {
                active = ReferenceEquals(_activeChannel, channel);
                if (IsCurrentDialLocked(version, loopCts) && _activeChannel is not { IsClosed: false })
                    ReconnectIfPendingLocked();
            }
            if (!active)
                await SafeCloseAsync(channel, "init_cancelled", CancellationToken.None).ConfigureAwait(false);
            throw;
        }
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

                if (!accepted || !IsCurrentDialLocked(version, loopCts))
                {
                    if (!activeAlive && IsCurrentDialLocked(version, loopCts))
                        ReconnectIfPendingLocked();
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

                    if (channel.ConnectionGeneration > _connectionGeneration)
                        _connectionGeneration = channel.ConnectionGeneration;
                    activeGen = _connectionGeneration;

                    SwitchRemoteIncarnationLocked(channel.Remote, out waitersToRelease);
                    var lifetimeCts = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
                    newSession = new ChannelSession(channel, activeGen, lifetimeCts) { SendWindow = _sendWindow };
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

        try
        {
            // Drain the displaced receive loop outside the lifecycle gate. Its transport
            // is already retired, so a disposal failure must not strand the new session.
            if (displacedSession is not null)
            {
                try
                {
                    displacedSession.RequestCancel();
                    if (displacedSession.ReceiveTask is { } oldReceiveTask)
                        await IgnoreCancellationAsync(oldReceiveTask).ConfigureAwait(false);
                    await SafeCloseAsync(displacedSession.Channel, "superseded_by_new_connection", CancellationToken.None).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not (OutOfMemoryException or AccessViolationException))
                {
                    // A retired channel cannot participate in replacement initialization.
                }
                finally
                {
                    displacedSession.DisposeCts();
                }
            }

            if (sessionToken.IsCancellationRequested || !IsActiveSession(newSession))
            {
                await CleanupSessionAsync(newSession, "superseded_during_init", version, loopCts).ConfigureAwait(false);
                return false;
            }

            // Handshake wire I/O executes OUTSIDE _lifecycleGate with a bounded timeout linked to the
            // per-channel lifetime token so closing or invalidating cancels it immediately.
            using var handshakeTimeoutCts = new CancellationTokenSource(_options.HandshakeTimeout, _timeProvider);
            using var handshakeCts = CancellationTokenSource.CreateLinkedTokenSource(sessionToken, handshakeTimeoutCts.Token, ct);
            var initCt = handshakeCts.Token;

            var (tp, _) = PeerTraceContext.CaptureCurrent();
            var hello = PeerWireFrame.CreateHello(Local, activeGen, traceParent: tp);
            var headers = hello.Headers?.ToDictionary(StringComparer.OrdinalIgnoreCase) ??
                new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            headers[ReceiveWindowHeader] = _receiveWindow.ToString(CultureInfo.InvariantCulture);
            hello = hello with { Headers = headers };
            try
            {
                await channel.SendFrameAsync(hello, initCt).ConfigureAwait(false);
            }
            catch (Exception) when (channel.IsClosed)
            {
                // Channel closed concurrently by remote tie-break; receive loop will observe closure cleanly.
            }

            initCt.ThrowIfCancellationRequested();
            bool startReceive;
            lock (_stateGate)
            {
                startReceive = ReferenceEquals(_activeSession, newSession) && !sessionToken.IsCancellationRequested;
                if (startReceive)
                    newSession.ReceiveTask = Task.Run(() => RunReceiveLoopAsync(newSession, sessionToken), CancellationToken.None);
            }

            if (!startReceive)
            {
                await CleanupSessionAsync(newSession, "superseded_during_init", version, loopCts).ConfigureAwait(false);
                return false;
            }

            // Retransmit all in-flight unacked frames in order under the new generation.
            await RetransmitPendingAsync(newSession, initCt).ConfigureAwait(false);
            // Keep the retry loop alive through Hello and replay. A failed initialization
            // must leave it available for the next backoff attempt.
            initCt.ThrowIfCancellationRequested();
            CancellationTokenSource? completedReconnect = null;
            bool initialized;
            lock (_stateGate)
            {
                initialized = ReferenceEquals(_activeSession, newSession) && IsCurrentDialLocked(version, loopCts) &&
                    !sessionToken.IsCancellationRequested && !channel.IsClosed;
                if (initialized)
                {
                    completedReconnect = _reconnectCts;
                    _reconnectCts = null;
                }
            }
            if (!initialized)
            {
                await CleanupSessionAsync(newSession, "closed_during_init", version, loopCts).ConfigureAwait(false);
                return false;
            }
            if (completedReconnect is not null)
                TryCancelAndDispose(completedReconnect);
            return true;
        }
        catch (OperationCanceledException) when (sessionToken.IsCancellationRequested && !ct.IsCancellationRequested && !_disposeCts.IsCancellationRequested)
        {
            // Cancelled cleanly by CloseAsync, InvalidateTransportAsync, or a superseding AttachChannelAsync.
            await CleanupSessionAsync(newSession, "init_cancelled", version, loopCts).ConfigureAwait(false);
            return false;
        }
        catch
        {
            await CleanupSessionAsync(newSession, "init_failed", version, loopCts).ConfigureAwait(false);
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

        var (newGen, version) = await DetachSessionAsync(reason ?? "transport_invalidated", invalidate: true, ct).ConfigureAwait(false);

        if (reconnect)
        {
            if (_stateChecker.SuppressesReconnect(Remote.PeerId))
            {
                Interlocked.Increment(ref _suppressedReconnects);
            }
            else
            {
                await DialAndAttachAsync(newGen, version, ct).ConfigureAwait(false);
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

        var state = GetStreamState(envelope.Stream);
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

                if (state.Pending.Count >= (_activeSession?.SendWindow ?? _sendWindow))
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

                    state.Pending.Enqueue(frame);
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
                    state.SpaceWaiters.Remove(waiter);
                throw;
            }
        }

        Interlocked.Increment(ref _sentFrames);

        if (session is { Channel.IsClosed: false })
        {
            var channel = session.Channel;
            ValueTask sendValueTask;
            try
            {
                // Transmit admitted frame using the channel's own lifetime token so caller cancellation
                // cannot leave an unsent sequence gap on an open channel.
                sendValueTask = channel.SendFrameAsync(frame, channelLifetimeCt);
            }
            catch (Exception)
            {
                await InvalidateBrokenSessionAsync(session, "send_failed").ConfigureAwait(false);
                if (channel.IsClosed || !IsActiveSession(session))
                    return;
                throw;
            }

            // Fast path: avoid AsTask() allocation when the wire send completes synchronously.
            if (sendValueTask.IsCompletedSuccessfully)
            {
                sendValueTask.GetAwaiter().GetResult();
                return;
            }

            Task sendTask = sendValueTask.AsTask();
            try
            {
                if (ct.CanBeCanceled)
                    await sendTask.WaitAsync(ct).ConfigureAwait(false);
                else
                    await sendTask.ConfigureAwait(false);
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
        var r0 = _streamInboundEnvelopes[StreamOrder[0]].Reader;
        var r1 = _streamInboundEnvelopes[StreamOrder[1]].Reader;
        var r2 = _streamInboundEnvelopes[StreamOrder[2]].Reader;

        int start = 0;
        while (true)
        {
            ct.ThrowIfCancellationRequested();

            // Fast path: drain already-buffered envelopes synchronously without locking or allocating waiters.
            if (TryReadRoundRobin(r0, r1, r2, ref start, out var item))
            {
                yield return item;
                continue;
            }

            if (r0.Completion.IsCompleted && r1.Completion.IsCompleted && r2.Completion.IsCompleted)
                yield break;

            Task? waitTask = null;
            bool hasItem = false;
            bool allCompleted = false;
            lock (_stateGate)
            {
                if (TryReadRoundRobin(r0, r1, r2, ref start, out item))
                {
                    hasItem = true;
                }
                else if (r0.Completion.IsCompleted && r1.Completion.IsCompleted && r2.Completion.IsCompleted)
                {
                    allCompleted = true;
                }
                else
                {
                    _inboundWaiter ??= new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    waitTask = _inboundWaiter.Task;
                }
            }

            if (hasItem)
            {
                yield return item;
                continue;
            }

            if (allCompleted)
                yield break;

            if (ct.CanBeCanceled)
                await waitTask!.WaitAsync(ct).ConfigureAwait(false);
            else
                await waitTask!.ConfigureAwait(false);
        }
    }

    private static bool TryReadRoundRobin(
        ChannelReader<PeerEnvelope> r0,
        ChannelReader<PeerEnvelope> r1,
        ChannelReader<PeerEnvelope> r2,
        ref int start,
        out PeerEnvelope item)
    {
        for (int i = 0; i < 3; i++)
        {
            int idx = start + i;
            if (idx >= 3)
                idx -= 3;

            var reader = idx switch
            {
                0 => r0,
                1 => r1,
                _ => r2
            };

            if (reader.TryRead(out item!))
            {
                start = idx + 1;
                if (start >= 3)
                    start = 0;
                return true;
            }
        }

        item = null!;
        return false;
    }

    /// <summary>
    /// Reads inbound envelopes for a single <see cref="PeerStream"/> without competing with or discarding
    /// envelopes queued on other streams.
    /// </summary>
    public IAsyncEnumerable<PeerEnvelope> ReceiveStreamAsync(
        PeerStream stream,
        CancellationToken ct = default)
    {
        if (!_streamInboundEnvelopes.TryGetValue(stream, out var channel))
            throw new ArgumentOutOfRangeException(nameof(stream), stream, "Unsupported peer stream.");

        return channel.Reader.ReadAllAsync(ct);
    }

    /// <summary>
    /// Reads full wire frames including W3C <c>traceparent</c>, <c>tracestate</c>, and metadata headers.
    /// </summary>
    public IAsyncEnumerable<PeerWireFrame> ReceiveWireFramesAsync(CancellationToken ct) =>
        _inboundWireFrames.Reader.ReadAllAsync(ct);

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
        await DetachSessionAsync(reason ?? "clean_close", invalidate: false, ct).ConfigureAwait(false);
    }

    private async ValueTask<(long Generation, long Version)> DetachSessionAsync(string reason, bool invalidate, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ChannelSession? session;
        CancellationTokenSource? reconnectCts;
        long generation, version;

        // Handshakes run outside this gate. Detach before cancelling, and finish cleanup
        // even if the caller cancels after we start changing the session.
        await _lifecycleGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            lock (_stateGate)
            {
                if (invalidate)
                    _connectionGeneration = checked(_connectionGeneration + 1);
                generation = _connectionGeneration;
                version = ++_detachVersion;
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
            try
            {
                session.RequestCancel();
                if (session.ReceiveTask is { } receiveTask)
                    await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);
                await SafeCloseAsync(session.Channel, reason, CancellationToken.None).ConfigureAwait(false);
            }
            finally
            {
                session.DisposeCts();
            }
        }

        return (generation, version);
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;

        await _disposeCts.CancelAsync().ConfigureAwait(false);

        ChannelSession? session;
        CancellationTokenSource? reconnectCts;
        Task? reconnectTask;
        Task[] closingReceivers;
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
            closingReceivers = [.. _closingReceivers];

            foreach (var state in _streamStates)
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

        TaskCompletionSource? inboundWaiter;
        lock (_stateGate)
        {
            inboundWaiter = _inboundWaiter;
            _inboundWaiter = null;
        }
        inboundWaiter?.TrySetResult();

        if (session is not null)
        {
            await SafeCloseAsync(session.Channel, "disposed", CancellationToken.None).ConfigureAwait(false);
            if (session.ReceiveTask is { } receiveTask)
                await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);
            session.DisposeCts();
        }

        if (reconnectTask is not null)
            await IgnoreCancellationAsync(reconnectTask).ConfigureAwait(false);

        foreach (var receiver in closingReceivers)
            await IgnoreCancellationAsync(receiver).ConfigureAwait(false);

        foreach (var state in _streamStates)
            state.ReceiveDeliveryGate.Dispose();

        _disposeCts.Dispose();
        _lifecycleGate.Dispose();
    }

    private static bool TryReadWindow(PeerWireFrame frame, string header, out int window)
    {
        window = 0;
        return frame.Headers is not null && frame.Headers.TryGetValue(header, out var value) &&
            int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out window) && window > 0;
    }

    private async Task RetransmitPendingAsync(ChannelSession session, CancellationToken ct,
        PeerStream? onlyStream = null, long afterSeq = 0)
    {
        var channel = session.Channel;
        List<PeerWireFrame> toResend = [];
        lock (_stateGate)
        {
            if (!ReferenceEquals(_activeSession, session))
                return;
            for (int i = 0; i < _streamStates.Length; i++)
            {
                var stream = (PeerStream)i;
                if (onlyStream is not null && stream != onlyStream)
                    continue;
                var state = _streamStates[i];
                foreach (var frame in state.Pending)
                {
                    if (frame.Seq - state.LastAckedSeq > session.SendWindow)
                        break;
                    if (frame.Seq > afterSeq)
                        toResend.Add(frame with { ConnectionGeneration = session.Generation, Ack = state.ContiguousReceivedSeq });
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
        // Only this receive loop handles replay requests. A new session gets a fresh
        // history, even if the connection generation did not change.
        Dictionary<PeerStream, (long Watermark, long Timestamp)> replays = [];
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

                long? deferred = null;
                if (frame.Ack > 0 && frame.Kind is PeerWireFrameKind.Ack or PeerWireFrameKind.Data)
                    deferred = ProcessAck(session, frame.Sender.Incarnation, frame.Stream, frame.Ack);

                if (frame.Kind == PeerWireFrameKind.Ack && TryReadWindow(frame, ReplayWindowHeader, out int replayWindow))
                {
                    long watermark;
                    lock (_stateGate)
                    {
                        if (!ReferenceEquals(_activeSession, session))
                            return;
                        session.SendWindow = Math.Min(session.SendWindow, replayWindow);
                        watermark = GetStreamState(frame.Stream).LastAckedSeq;
                    }
                    // A burst beyond the advertised window can request the same gap once
                    // per frame. Allow immediate progress and retries after a lost replay.
                    if (replays.TryGetValue(frame.Stream, out var last) && last.Watermark == watermark &&
                        _timeProvider.GetElapsedTime(last.Timestamp) < ReplayCooldown)
                        continue;
                    await RetransmitPendingAsync(session, ct, frame.Stream).ConfigureAwait(false);
                    replays[frame.Stream] = (watermark, _timeProvider.GetTimestamp());
                }
                else if (deferred is { } after)
                {
                    await RetransmitPendingAsync(session, ct, frame.Stream, after).ConfigureAwait(false);
                }

                switch (frame.Kind)
                {
                    case PeerWireFrameKind.Hello:
                        List<TaskCompletionSource>? waitersToRelease = null;
                        lock (_stateGate)
                        {
                            if (ReferenceEquals(_activeSession, session) && frame.ConnectionGeneration >= _connectionGeneration)
                            {
                                if (TryReadWindow(frame, ReceiveWindowHeader, out int window))
                                    session.SendWindow = Math.Min(session.SendWindow, window);
                                if (SwitchRemoteIncarnationLocked(frame.Sender, out waitersToRelease))
                                    replays.Clear();
                            }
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
                        await InvalidateBrokenSessionAsync(session, "remote_close_ack", fromReceiveLoop: true,
                            reconnect: !intentionalClose).ConfigureAwait(false);
                        return;
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested || _disposeCts.IsCancellationRequested)
        {
            // Expected when superseded or disposed.
            return;
        }
        catch (Exception)
        {
            // A read or replay write can fail while the underlying channel is still open.
        }
        await InvalidateBrokenSessionAsync(session, "receive_failed", fromReceiveLoop: true).ConfigureAwait(false);
    }

    private async ValueTask HandleInboundDataAsync(ChannelSession session, PeerWireFrame frame, CancellationToken ct)
    {
        var channel = session.Channel;
        var state = GetStreamState(frame.Stream);

        // Serialize dedupe check, delivery enqueue, and dedupe recording per stream so a displaced
        // receive loop can never enqueue an envelope without recording dedupe while its replacement
        // accepts the retransmission.
        ct.ThrowIfCancellationRequested();
        if (!state.ReceiveDeliveryGate.Wait(0))
            await state.ReceiveDeliveryGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            PeerIncarnationId remoteIncarnation;
            PeerDedupeWindow dedupe;
            bool alreadySeen;
            long? replayAck = null;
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
                if (frame.Sender.Incarnation != remoteIncarnation)
                {
                    Interlocked.Increment(ref _droppedStaleGenerationFrames);
                    return;
                }

                if (frame.Seq <= 0)
                    return;
                if (frame.Seq - state.ContiguousReceivedSeq > _receiveWindow)
                    replayAck = state.ContiguousReceivedSeq;

                // Sequence delivery survives reconnects and eviction of the bounded key cache.
                dedupe = _dedupe;
                alreadySeen = frame.Seq <= state.ContiguousReceivedSeq ||
                    (state.OutOfOrderReceived.Count > 0 && state.OutOfOrderReceived.Contains(frame.Seq)) ||
                    dedupe.Contains(frame.Sender, frame.ConnectionGeneration, frame.Stream, frame.Seq, frame.DedupeKey);
            }

            if (replayAck is { } watermark)
            {
                // A pre-Hello burst can exceed a smaller peer's window. Request ordered
                // replay starting at the gap, even when the cumulative ACK is still zero.
                var nack = PeerWireFrame.CreateAck(Local, session.Generation, frame.Stream, watermark, frame.AuthorityTerm) with
                {
                    Headers = new Dictionary<string, string> { [ReplayWindowHeader] = _receiveWindow.ToString(CultureInfo.InvariantCulture) }
                };
                await channel.SendFrameAsync(nack, ct).ConfigureAwait(false);
                return;
            }

            // Wait for capacity without blocking lifecycle changes. This stream's delivery
            // gate serializes writers, so the slot stays available until TryWrite below.
            var delivery = _streamInboundEnvelopes[frame.Stream].Writer;
            if (!alreadySeen && !await delivery.WaitToWriteAsync(ct).ConfigureAwait(false))
                return;

            long ackSeq;
            bool sendAck;
            TaskCompletionSource? inboundWaiter = null;
            lock (_stateGate)
            {
                if (_remote.Incarnation != remoteIncarnation || !ReferenceEquals(dedupe, _dedupe))
                    return;

                // Enqueue, dedupe and sequence publication belong to the incarnation. A
                // same-incarnation takeover may only suppress the old channel's ACK.
                if (!alreadySeen)
                {
                    if (!delivery.TryWrite(frame.ToEnvelope()))
                        return;
                    inboundWaiter = _inboundWaiter;
                    if (inboundWaiter is not null)
                        _inboundWaiter = null;
                    dedupe.TryRecord(frame.Sender, frame.ConnectionGeneration, frame.Stream, frame.Seq, frame.DedupeKey);
                }

                // Advance stream sequence tracking even for deduplicated frames (e.g., a retry carrying a
                // previously seen DedupeKey on a new Seq) so the sender's Ack advances and never stalls.
                if (frame.Seq == state.ContiguousReceivedSeq + 1)
                {
                    state.ContiguousReceivedSeq = frame.Seq;
                    while (state.OutOfOrderReceived.Count > 0 && state.OutOfOrderReceived.Remove(state.ContiguousReceivedSeq + 1))
                        state.ContiguousReceivedSeq++;
                }
                else if (frame.Seq > state.ContiguousReceivedSeq + 1)
                {
                    state.OutOfOrderReceived.Add(frame.Seq);
                }

                ackSeq = state.ContiguousReceivedSeq;
                sendAck = ReferenceEquals(_activeSession, session);
            }

            if (!alreadySeen)
            {
                if (frame.TraceParent is not null)
                {
                    Volatile.Write(ref _lastReceivedTraceParent, frame.TraceParent);
                    RecordTraceParent(frame.DedupeKey, frame.TraceParent);
                }

                Interlocked.Increment(ref _receivedFrames);
            }

            inboundWaiter?.TrySetResult();

            // Re-ack duplicates on the active session so the sender can clear its window.
            if (sendAck && !channel.IsClosed)
            {
                var ackFrame = PeerWireFrame.CreateAck(Local, session.Generation, frame.Stream, ackSeq, frame.AuthorityTerm);
                try
                {
                    await channel.SendFrameAsync(ackFrame, ct).ConfigureAwait(false);
                }
                catch (Exception) when (channel.IsClosed)
                {
                    // Will be retried after reconnect.
                }
            }

            if (alreadySeen)
            {
                Interlocked.Increment(ref _droppedDuplicateFrames);
                return;
            }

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

        foreach (var state in _streamStates)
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

    private long? ProcessAck(ChannelSession session, PeerIncarnationId incarnation, PeerStream stream, long ackSeq)
    {
        List<TaskCompletionSource>? waitersToRelease = null;
        long newlyAcked = 0;
        long? deferred = null;

        lock (_stateGate)
        {
            if (!ReferenceEquals(_activeSession, session) || _remote.Incarnation != incarnation)
                return null;

            var state = GetStreamState(stream);
            if (ackSeq <= state.LastAckedSeq || ackSeq >= state.NextSendSeq)
                return null;

            // Pending frames admitted before Hello (or while offline) may exceed the
            // negotiated window. Replay only the range this cumulative ACK just opened.
            if (state.Pending.Count > session.SendWindow)
                deferred = state.LastAckedSeq + session.SendWindow;
            state.LastAckedSeq = ackSeq;
            while (state.Pending.TryPeek(out var head) && head.Seq <= ackSeq)
            {
                state.Pending.Dequeue();
                newlyAcked++;
            }

            if (state.Pending.Count < session.SendWindow && state.SpaceWaiters.Count > 0)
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
        return deferred;
    }

    private async Task RunReconnectLoopAsync(long loopVersion, CancellationTokenSource loopCts, CancellationToken ct)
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

            lock (_stateGate)
            {
                if (!IsCurrentDialLocked(loopVersion, loopCts))
                    return;
            }
            var delay = ComputeReconnectDelay(attempt);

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

            long nextGen;
            lock (_stateGate)
            {
                if (ct.IsCancellationRequested || !IsCurrentDialLocked(loopVersion, loopCts))
                    return;
                // An inbound candidate is still initializing. Successful initialization
                // cancels this loop, failure must leave another dial possible.
                if (_activeChannel is { IsClosed: false })
                    continue;
                attempt++;
                _connectionGeneration = checked(_connectionGeneration + 1);
                nextGen = _connectionGeneration;
            }

            try
            {
                if (await DialAndAttachAsync(nextGen, loopVersion, ct, loopCts).ConfigureAwait(false))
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

    private async ValueTask CleanupSessionAsync(
        ChannelSession session, string reason, long version, CancellationTokenSource? loopCts)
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
                if (IsCurrentDialLocked(version, loopCts))
                    ReconnectIfPendingLocked();
            }
        }

        session.RequestCancel();
        if (session.ReceiveTask is { } receiveTask)
            await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);

        if (wasActive)
            await SafeCloseAsync(session.Channel, reason, CancellationToken.None).ConfigureAwait(false);

        session.DisposeCts();
    }

    private async ValueTask InvalidateBrokenSessionAsync(
        ChannelSession session, string reason, bool fromReceiveLoop = false, bool reconnect = true)
    {
        lock (_stateGate)
        {
            if (!ReferenceEquals(_activeSession, session))
                return;

            _activeSession = null;
            _activeChannel = null;
            _activeInitiator = null;
            // Once detached, DisposeAsync can only find a pending close through
            // the receive task. The receive loop itself must never await that task.
            if (fromReceiveLoop)
                _closingReceivers.Add(session.ReceiveTask!);
            if (reconnect)
                StartReconnectLocked();
        }

        try
        {
            session.RequestCancel();
            await SafeCloseAsync(session.Channel, reason, CancellationToken.None).ConfigureAwait(false);
            if (!fromReceiveLoop && session.ReceiveTask is { } receiveTask)
                await IgnoreCancellationAsync(receiveTask).ConfigureAwait(false);
        }
        finally
        {
            session.DisposeCts();
            if (fromReceiveLoop)
            {
                lock (_stateGate)
                    _closingReceivers.Remove(session.ReceiveTask!);
            }
        }
    }

    private void ReconnectIfPendingLocked()
    {
        foreach (var state in _streamStates)
        {
            if (state.Pending.Count != 0)
            {
                StartReconnectLocked();
                return;
            }
        }
    }

    private void StartReconnectLocked()
    {
        if (!_options.AutoReconnect || _disposeCts.IsCancellationRequested)
            return;
        if (_reconnectCts is not null)
        {
            if (_reconnectTask is { IsCompleted: false })
                return;
            _reconnectCts.Dispose();
            _reconnectCts = null;
        }

        if (_stateChecker.SuppressesReconnect(_remote.PeerId))
        {
            Interlocked.Increment(ref _suppressedReconnects);
            return;
        }

        // Detach clears the source under this gate before cancellation runs. A stale
        // loop must never pick up the version of the close that superseded it.
        long version = _detachVersion;
        var source = _reconnectCts = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
        var token = source.Token;
        _reconnectTask = Task.Run(() => RunReconnectLoopAsync(version, source, token), CancellationToken.None);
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
