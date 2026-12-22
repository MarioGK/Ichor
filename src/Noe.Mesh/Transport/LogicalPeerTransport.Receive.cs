using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using System.Threading.Channels;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

public sealed partial class LogicalPeerTransport
{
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

    private static bool TryReadWindow(PeerWireFrame frame, string header, out int window)
    {
        window = 0;
        return frame.Headers is not null && frame.Headers.TryGetValue(header, out var value) &&
            int.TryParse(value, NumberStyles.None, CultureInfo.InvariantCulture, out window) && window > 0;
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
                            : Encoding.UTF8.GetString(frame.Payload.Span);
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
}
