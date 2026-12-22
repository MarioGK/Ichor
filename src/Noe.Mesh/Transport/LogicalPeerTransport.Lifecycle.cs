using System.Globalization;
using Noe.Contracts.Mesh;

namespace Noe.Mesh.Transport;

public sealed partial class LogicalPeerTransport
{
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
}
