using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

public sealed partial class LogicalPeerTransport
{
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
}
