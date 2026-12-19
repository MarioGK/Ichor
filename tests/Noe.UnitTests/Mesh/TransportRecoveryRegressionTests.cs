using System.Reflection;
using System.Threading.Channels;
using Microsoft.Extensions.Time.Testing;
using Noe.Contracts.Mesh;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.UnitTests.Mesh;

public sealed partial class PeerTransportAndReplicationTests
{
    [Theory]
    [InlineData("dial")]
    [InlineData("hello")]
    [InlineData("inbound")]
    public async Task FailedReplacement_ReconnectsAndReplaysWithoutExistingRetryLoop(string failure)
    {
        var local = Peer("retry-local", "0000000000000011");
        var remote = Peer("retry-remote", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        var dialer = new CancellationCheckingDialer(network.RegisterNode(local), channel =>
            new CancellationCheckingChannel(channel, frame =>
            {
                if (failure == "hello" && frame.Kind == PeerWireFrameKind.Hello && frame.ConnectionGeneration == 2)
                    throw new IOException("Hello failed.");
            }));
        var options = new PeerTransportOptions
        {
            InitialReconnectDelay = TimeSpan.FromMilliseconds(20),
            MaxReconnectDelay = TimeSpan.FromMilliseconds(50),
            BackoffJitterRatio = 0
        };
        await using var sender = new LogicalPeerTransport(local, remote, dialer, options: options);
        await using var receiver = new LogicalPeerTransport(remote, local, network.RegisterNode(remote),
            options: new PeerTransportOptions { AutoReconnect = false });
        network.SetInboundHandler(remote.PeerId, channel => new ValueTask(receiver.AttachChannelAsync(channel).AsTask()));
        network.Faults.DropPredicate = (_, _, frame) => frame.Kind == PeerWireFrameKind.Data && frame.ConnectionGeneration == 1;
        Assert.True(await sender.ConnectAsync());
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "pending"), CancellationToken.None);
        Assert.Equal(1, sender.PendingTotalFrameCount);

        if (failure == "inbound")
        {
            var (outbound, inbound) = network.CreateChannelPair(remote, local, 2);
            await using var disposeOutbound = outbound;
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var stop = new CancellationTokenSource();
            var takeover = sender.AttachChannelAsync(new StalledHelloChannel(inbound, entered, cancelled), stop.Token).AsTask();
            await entered.Task.WaitAsync(TimeSpan.FromSeconds(3));
            await stop.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => takeover.WaitAsync(TimeSpan.FromSeconds(3)));
            Assert.True(cancelled.Task.IsCompleted);
        }
        else
        {
            if (failure == "dial")
                network.Partition(local.PeerId, remote.PeerId);
            await Assert.ThrowsAsync<IOException>(() => sender.InvalidateTransportAsync().AsTask());
            network.HealAll();
        }

        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 1 && receiver.Snapshot.ReceivedFrames == 1);
        Assert.True(sender.ConnectionGeneration >= 3);
        Assert.Equal(0, sender.PendingTotalFrameCount);
    }

    [Fact]
    public async Task ExplicitClose_SupersedesOutstandingReplacementDial()
    {
        var local = Peer("close-local", "0000000000000011");
        var remote = Peer("close-remote", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        network.RegisterNode(remote, async channel =>
        {
            if (channel.ConnectionGeneration == 2)
            {
                started.SetResult();
                await release.Task;
            }
        });
        await using var sender = new LogicalPeerTransport(local, remote, network.RegisterNode(local));
        Assert.True(await sender.ConnectAsync());
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "pending"), CancellationToken.None);
        var replacement = sender.InvalidateTransportAsync().AsTask();
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await sender.CloseAsync();
        release.SetResult();
        await replacement.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(sender.HasActiveConnection);
        Assert.Equal(0, network.ActiveDuplexLinks);
        Assert.Equal(1, sender.PendingTotalFrameCount);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task CloseOrDispose_DiscardsAnInProgressAutomaticReconnect(bool dispose)
    {
        var local = Peer("closing", "0000000000000011");
        var remote = Peer("late", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        network.RegisterNode(remote, async _ =>
        {
            started.TrySetResult();
            await resume.Task.WaitAsync(stop.Token);
        });
        await using var sender = new LogicalPeerTransport(local, remote, network.RegisterNode(local),
            options: new PeerTransportOptions { InitialReconnectDelay = TimeSpan.FromMilliseconds(50) });
        var (client, server) = network.CreateChannelPair(local, remote, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "pending"), stop.Token);
        await server.CloseAsync("network_reset");
        await started.Task.WaitAsync(stop.Token);
        Assert.Equal(2, network.ActiveChannelEndpoints);
        Task completed;
        if (dispose)
        {
            completed = sender.DisposeAsync().AsTask();
            Assert.False(completed.IsCompleted);
        }
        else
        {
            completed = Assert.IsAssignableFrom<Task>(typeof(LogicalPeerTransport)
                .GetField("_reconnectTask", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(sender));
            await sender.CloseAsync();
        }
        resume.SetResult();
        await completed.WaitAsync(stop.Token);
        Assert.False(sender.HasActiveConnection);
        Assert.Equal(1, network.TotalDials);
        Assert.Equal(0, network.ActiveChannelEndpoints);
        Assert.Equal(1, sender.PendingTotalFrameCount);
    }

    private static PeerWireFrame ReplayRequest(PeerIncarnation sender, long ack) =>
        PeerWireFrame.CreateAck(sender, 1, PeerStream.Rpc, ack) with
        {
            Headers = new Dictionary<string, string> { ["noe-replay-window"] = "2" }
        };

    [Fact]
    public async Task RequestedReplay_WriteFailureClosesBothEndpointsAndPreservesPending()
    {
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        var closing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int attempts = 0;
        Assert.True(await sender.AttachChannelAsync(new CancellationCheckingChannel(client, frame =>
        {
            if (frame.Kind == PeerWireFrameKind.Data && Interlocked.Increment(ref attempts) == 2)
                throw new IOException("Replay write failed.");
        }, beforeClose: ct =>
        {
            closing.TrySetResult();
            return resume.Task.WaitAsync(ct);
        })));
        await sender.SendAsync(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "pending"), CancellationToken.None);
        await server.SendFrameAsync(ReplayRequest(receiver.Local, 0), CancellationToken.None);
        await closing.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.False(sender.HasActiveConnection);
        Assert.Equal(2, attempts);
        Assert.Equal(1, sender.PendingTotalFrameCount);
        var disposal = sender.DisposeAsync().AsTask();
        Assert.False(disposal.IsCompleted);
        resume.SetResult();
        await disposal.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(client.IsClosed);
        Assert.True(server.IsClosed);
        Assert.Equal(0, network.ActiveChannelEndpoints);
    }

    [Fact]
    public async Task RequestedReplay_AllowsNewGapImmediatelyAndSameGapAfterCooldown()
    {
        var local = Peer("retry-a", "0000000000000011");
        var remote = Peer("retry-b", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        var clock = new FakeTimeProvider();
        await using var sender = new LogicalPeerTransport(local, remote, network.RegisterNode(local),
            options: new PeerTransportOptions { AutoReconnect = false }, timeProvider: clock);
        var (client, server) = network.CreateChannelPair(local, remote, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "first"), stop.Token);
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "second"), stop.Token);
        await server.SendFrameAsync(ReplayRequest(remote, 0), stop.Token);
        await server.SendFrameAsync(ReplayRequest(remote, 0), stop.Token);
        await server.SendFrameAsync(ReplayRequest(remote, 1), stop.Token);
        await server.SendFrameAsync(PeerWireFrame.FromEnvelope(MakeEnvelope(remote, 1, PeerStream.Rpc, "barrier")), stop.Token);
        await WaitUntilAsync(() => sender.Snapshot.ReceivedFrames == 1);
        Assert.Equal(3, sender.Snapshot.RetransmittedFrames);

        clock.Advance(TimeSpan.FromSeconds(1));
        await server.SendFrameAsync(ReplayRequest(remote, 1), stop.Token);
        await WaitUntilAsync(() => sender.Snapshot.RetransmittedFrames == 4);
    }

    [Fact]
    public async Task DisplacedDisposeFailure_ReplacementSendsHelloReplaysAndReceives()
    {
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        await using var disposeServer = server;
        Assert.True(await sender.AttachChannelAsync(new CancellationCheckingChannel(client, _ => { }, failDispose: true)));
        await sender.SendAsync(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "pending"), CancellationToken.None);
        var (next, remote) = network.CreateChannelPair(sender.Local, receiver.Local, 2);
        bool hello = false;
        Assert.True(await sender.AttachChannelAsync(new CancellationCheckingChannel(next, frame =>
            hello |= frame.Kind == PeerWireFrameKind.Hello)));
        Assert.True(hello);
        Assert.True(await receiver.AttachChannelAsync(remote));
        await receiver.SendAsync(MakeEnvelope(receiver.Local, 2, PeerStream.Rpc, "reply"), CancellationToken.None);
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 1 && receiver.LastAckedSeq(PeerStream.Rpc) == 1);
        Assert.Equal(1, sender.Snapshot.RetransmittedFrames);
        Assert.Equal(1, sender.Snapshot.ReceivedFrames);
        Assert.Equal(1, receiver.Snapshot.ReceivedFrames);
    }

    [Theory]
    [InlineData(1, 8)]
    [InlineData(8, 1)]
    public async Task ReceiveWindow_ClampsAdmissionsToBothLocalAndAdvertisedLimits(int localWindow, int remoteWindow)
    {
        var local = Peer("small-a", "0000000000000011");
        var remote = Peer("small-b", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        await using var sender = new LogicalPeerTransport(local, remote, network.RegisterNode(local),
            options: new PeerTransportOptions { AutoReconnect = false, ReceiveWindowSize = localWindow });
        await using var receiver = new LogicalPeerTransport(remote, local, network.RegisterNode(remote),
            options: new PeerTransportOptions { AutoReconnect = false, ReceiveWindowSize = remoteWindow });
        var (client, server) = network.CreateChannelPair(local, remote, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        Assert.True(await receiver.AttachChannelAsync(server));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await receiver.SendAsync(MakeEnvelope(remote, 1, PeerStream.Oplog, "after-hello"), stop.Token);
        await WaitUntilAsync(() => sender.Snapshot.ReceivedFrames == 1);
        network.Faults.DropPredicate = (_, _, frame) => frame.Kind == PeerWireFrameKind.Ack && frame.Stream == PeerStream.Rpc;
        await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "first"), stop.Token);
        var blocked = sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, "second"), stop.Token).AsTask();
        Assert.False(blocked.IsCompleted);
        Assert.Equal(1, sender.PendingTotalFrameCount);
        await WaitUntilAsync(() => receiver.Snapshot.ReceivedFrames == 1);
        network.Faults.DropPredicate = null;
        await server.SendFrameAsync(PeerWireFrame.CreateAck(remote, 1, PeerStream.Rpc, 1), stop.Token);
        await blocked.WaitAsync(stop.Token);
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 2);
    }

    [Fact]
    public async Task ReceiveWindow_DelayedFirstOf256FramesDoesNotReplayWindowForEveryGapNotification()
    {
        var local = Peer("burst-a", "0000000000000011");
        var remote = Peer("burst-b", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        await using var sender = new LogicalPeerTransport(local, remote, network.RegisterNode(local),
            options: new PeerTransportOptions { AutoReconnect = false }, timeProvider: new FakeTimeProvider());
        await using var receiver = new LogicalPeerTransport(remote, local, network.RegisterNode(remote),
            options: new PeerTransportOptions { AutoReconnect = false, ReceiveWindowSize = 128 });
        var (client, server) = network.CreateChannelPair(local, remote, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        PeerWireFrame? delayed = null;
        network.Faults.DropPredicate = (_, _, frame) =>
        {
            if (frame.Kind != PeerWireFrameKind.Data || frame.Seq != 1 || delayed is not null)
                return false;
            delayed = frame;
            return true;
        };
        // Queue a pre-Hello burst so the sender has not yet learned the smaller receive window.
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        for (int index = 1; index <= 256; index++)
            await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, $"frame-{index}"), stop.Token);
        Assert.True(await receiver.AttachChannelAsync(server));
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 256);
        Assert.NotNull(delayed);
        await client.SendFrameAsync(delayed, stop.Token);
        await WaitUntilAsync(() => receiver.Snapshot.DroppedDuplicateFrames == 128);
        Assert.Equal(256, receiver.Snapshot.ReceivedFrames);
        // One replay of the first window, then the deferred second window when ACK 128 arrives.
        Assert.Equal(256, sender.Snapshot.RetransmittedFrames);
        Assert.Equal(0, sender.PendingTotalFrameCount);
    }

    [Fact]
    public async Task ReceiveWindow_PreHelloGapRequestsBoundedReplayWithoutDisconnect()
    {
        var local = Peer("burst-a", "0000000000000011");
        var remote = Peer("burst-b", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        await using var sender = new LogicalPeerTransport(local, remote, network.RegisterNode(local),
            options: new PeerTransportOptions { AutoReconnect = false });
        await using var receiver = new LogicalPeerTransport(remote, local, network.RegisterNode(remote),
            options: new PeerTransportOptions { AutoReconnect = false, ReceiveWindowSize = 2 });
        int first = 0;
        network.Faults.DropPredicate = (_, _, frame) => frame.Kind == PeerWireFrameKind.Hello ||
            (frame.Kind == PeerWireFrameKind.Data && frame.Seq == 1 && Interlocked.Increment(ref first) == 1);
        var (client, server) = network.CreateChannelPair(local, remote, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        for (int index = 1; index <= 5; index++)
            await sender.SendAsync(MakeEnvelope(local, 1, PeerStream.Rpc, $"frame-{index}"), stop.Token);
        Assert.True(await receiver.AttachChannelAsync(server));
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 5);
        Assert.Equal(5, receiver.Snapshot.ReceivedFrames);
        Assert.True(sender.Snapshot.RetransmittedFrames >= 4);
        Assert.Equal(0, sender.PendingTotalFrameCount);
        Assert.True(sender.HasActiveConnection);
        Assert.Equal(1, sender.ConnectionGeneration);
    }

    [Fact]
    public async Task SameIncarnationTakeoverAtEnqueue_PreservesOutOfOrderWatermarkAfterKeyEviction()
    {
        var (network, sender, receiver) = CreateTransports(dedupeWindow: 1);
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        var (replacement, takeover) = network.CreateChannelPair(sender.Local, receiver.Local, 2);
        await using var disposeClient = client;
        await using var disposeReplacement = replacement;
        var queues = (Dictionary<PeerStream, Channel<PeerEnvelope>>)typeof(LogicalPeerTransport)
            .GetField("_streamInboundEnvelopes", BindingFlags.NonPublic | BindingFlags.Instance)!.GetValue(receiver)!;
        var attached = new TaskCompletionSource<Task<bool>>(TaskCreationOptions.RunContinuationsAsynchronously);
        // Start the replacement immediately after enqueue, before the old receive loop can
        // record delivery. The replacement waits for that loop to finish before reading.
        queues[PeerStream.Rpc] = new AfterWriteChannel(queues[PeerStream.Rpc],
            () => attached.SetResult(receiver.AttachChannelAsync(takeover).AsTask()));
        Assert.True(await receiver.AttachChannelAsync(server));
        var second = PeerWireFrame.FromEnvelope(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "second", seq: 2));
        await client.SendFrameAsync(second, CancellationToken.None);
        Assert.True(await attached.Task.Unwrap().WaitAsync(TimeSpan.FromSeconds(5)));

        var first = PeerWireFrame.FromEnvelope(MakeEnvelope(sender.Local, 2, PeerStream.Rpc, "first"));
        await replacement.SendFrameAsync(first, CancellationToken.None);
        await replacement.SendFrameAsync(second with { ConnectionGeneration = 2 }, CancellationToken.None);
        await replacement.SendFrameAsync(PeerWireFrame.FromEnvelope(
            MakeEnvelope(sender.Local, 2, PeerStream.Rpc, "sentinel", seq: 3)), CancellationToken.None);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var reader = queues[PeerStream.Rpc].Reader;
        Assert.Equal(2, (await reader.ReadAsync(stop.Token)).Seq);
        Assert.Equal(1, (await reader.ReadAsync(stop.Token)).Seq);
        Assert.Equal(3, (await reader.ReadAsync(stop.Token)).Seq);
        Assert.Equal(1, receiver.Snapshot.DroppedDuplicateFrames);
    }

    private sealed class AfterWriteChannel : Channel<PeerEnvelope>
    {
        public AfterWriteChannel(Channel<PeerEnvelope> inner, Action afterWrite)
        {
            Reader = inner.Reader;
            Writer = new AfterWriteWriter(inner.Writer, afterWrite);
        }
    }

    private sealed class AfterWriteWriter(ChannelWriter<PeerEnvelope> inner, Action afterWrite) : ChannelWriter<PeerEnvelope>
    {
        private Action? _once = afterWrite;

        public override bool TryWrite(PeerEnvelope item)
        {
            if (!inner.TryWrite(item))
                return false;
            Interlocked.Exchange(ref _once, null)?.Invoke();
            return true;
        }

        public override ValueTask<bool> WaitToWriteAsync(CancellationToken cancellationToken = default) =>
            inner.WaitToWriteAsync(cancellationToken);

        public override bool TryComplete(Exception? error = null) => inner.TryComplete(error);
    }

    [Fact]
    public async Task ReceiveWindow_DropsDistantSequencesBeforeDeliveryAndAcceptsLaterReplay()
    {
        var local = Peer("window-local", "0000000000000011");
        var remote = Peer("window-remote", "0000000000000022");
        var network = new InMemoryPeerWireNetwork();
        await using var receiver = new LogicalPeerTransport(local, remote, network.RegisterNode(local),
            options: new PeerTransportOptions { AutoReconnect = false, ReceiveWindowSize = 2 });
        var (client, server) = network.CreateChannelPair(remote, local, 1);
        await using var disposeClient = client;
        Assert.True(await receiver.AttachChannelAsync(server));
        var third = PeerWireFrame.FromEnvelope(MakeEnvelope(remote, 1, PeerStream.Rpc, "third", seq: 3));
        await client.SendFrameAsync(third, CancellationToken.None);
        await client.SendFrameAsync(third with { Seq = long.MaxValue }, CancellationToken.None);
        await client.SendFrameAsync(PeerWireFrame.FromEnvelope(MakeEnvelope(remote, 1, PeerStream.Rpc, "second", seq: 2)), CancellationToken.None);
        await client.SendFrameAsync(PeerWireFrame.FromEnvelope(MakeEnvelope(remote, 1, PeerStream.Rpc, "first")), CancellationToken.None);
        await client.SendFrameAsync(third, CancellationToken.None);

        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var messages = receiver.ReceiveStreamAsync(PeerStream.Rpc, stop.Token).GetAsyncEnumerator();
        foreach (long expected in new long[] { 2, 1, 3 })
        {
            Assert.True(await messages.MoveNextAsync());
            Assert.Equal(expected, messages.Current.Seq);
        }
    }

    [Fact]
    public async Task FutureAck_CannotClearPendingOrPoisonLaterValidAck()
    {
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        await using var disposeServer = server;
        Assert.True(await sender.AttachChannelAsync(client));
        await sender.SendAsync(MakeEnvelope(sender.Local, 1, PeerStream.Rpc, "pending"), CancellationToken.None);
        await server.SendFrameAsync(PeerWireFrame.CreateAck(receiver.Local, 1, PeerStream.Rpc, 2), CancellationToken.None);
        await server.SendFrameAsync(PeerWireFrame.FromEnvelope(
            MakeEnvelope(receiver.Local, 1, PeerStream.Rpc, "barrier", ack: long.MaxValue)), CancellationToken.None);
        await WaitUntilAsync(() => sender.Snapshot.ReceivedFrames == 1);
        Assert.Equal(0, sender.LastAckedSeq(PeerStream.Rpc));
        Assert.Equal(1, sender.PendingTotalFrameCount);
        await server.SendFrameAsync(PeerWireFrame.CreateAck(receiver.Local, 1, PeerStream.Rpc, 1), CancellationToken.None);
        await WaitUntilAsync(() => sender.LastAckedSeq(PeerStream.Rpc) == 1);
        Assert.Equal(0, sender.PendingTotalFrameCount);
    }
}
