using System.Diagnostics;
using System.Text;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Mesh.Replication;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.UnitTests.Mesh;

public sealed class PeerTransportAndReplicationTests : IDisposable
{
    private readonly string _tempRoot;

    public PeerTransportAndReplicationTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"noe-n03-n04-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch (IOException)
        {
            // Best-effort temp cleanup.
        }
    }

    private static PeerIncarnation Peer(string id, string incHex) =>
        new(new PeerId(id), new PeerIncarnationId(incHex));

    private static PeerEnvelope MakeEnvelope(
        PeerIncarnation sender,
        long gen,
        PeerStream stream,
        string payload,
        RequestId? dedupeKey = null,
        long seq = 1,
        long ack = 0,
        AuthorityTerm term = default) =>
        new(
            sender,
            term,
            gen,
            stream,
            seq,
            ack,
            dedupeKey ?? RequestId.New(),
            Encoding.UTF8.GetBytes(payload));

    private (ThreadJournalStore Store, AttachmentCasStore Cas, InMemoryJournalReferenceStore Refs) CreateNodeStorage(string name)
    {
        var dir = Path.Combine(_tempRoot, name);
        Directory.CreateDirectory(dir);
        var options = new JournalStorageOptions { DataDirectory = dir };
        var refs = new InMemoryJournalReferenceStore();
        return (new ThreadJournalStore(options, refs), new AttachmentCasStore(options), refs);
    }

    private static async Task WaitUntilAsync(Func<bool> condition, TimeSpan? timeout = null)
    {
        var deadline = DateTime.UtcNow + (timeout ?? TimeSpan.FromSeconds(5));
        while (!condition())
        {
            if (DateTime.UtcNow > deadline)
                throw new TimeoutException("Timed out waiting for condition.");
            await Task.Delay(10);
        }
    }

    [Fact]
    public async Task SimultaneousDualDial_ConvergesToExactlyOneLogicalConnection()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var regA = new LogicalPeerTransportRegistry(peerA, dialerA, options: opts);
        await using var regB = new LogicalPeerTransportRegistry(peerB, dialerB, options: opts);

        var txA = regA.GetOrCreate(peerB);
        var txB = regB.GetOrCreate(peerA);

        // Create both dial pairs simultaneously before either side sees the other's channel.
        var (aOut, bIn) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        var (bOut, aIn) = network.CreateChannelPair(peerB, peerA, connectionGeneration: 1);

        var attachResults = await Task.WhenAll(
            txA.AttachChannelAsync(aOut).AsTask(),
            txB.AttachChannelAsync(bOut).AsTask());

        Assert.All(attachResults, Assert.True);

        // Now cross-deliver both inbound channels simultaneously.
        await Task.WhenAll(
            txB.AttachChannelAsync(bIn).AsTask(),
            txA.AttachChannelAsync(aIn).AsTask());

        // Tie-break winner is higher ordinal (peer-b > peer-a), so B's outbound / A's inbound wins.
        Assert.True(txA.HasActiveConnection);
        Assert.True(txB.HasActiveConnection);
        Assert.Equal(1, network.ActiveDuplexLinks);
        Assert.True(aOut.IsClosed);
        Assert.True(bIn.IsClosed);
        Assert.False(bOut.IsClosed);
        Assert.False(aIn.IsClosed);
        Assert.True(txA.Snapshot.ClosedDuplicates >= 1);
        Assert.True(txB.Snapshot.ClosedDuplicates >= 1);

        // Verify the surviving single link carries traffic cleanly both ways.
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "hello-from-a"), CancellationToken.None);
        await txB.SendAsync(MakeEnvelope(peerB, 1, PeerStream.Rpc, "hello-from-b"), CancellationToken.None);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var enumB = txB.ReceiveAsync(cts.Token).GetAsyncEnumerator();
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("hello-from-a", Encoding.UTF8.GetString(enumB.Current.Payload.Span));

        await using var enumA = txA.ReceiveAsync(cts.Token).GetAsyncEnumerator();
        Assert.True(await enumA.MoveNextAsync());
        Assert.Equal("hello-from-b", Encoding.UTF8.GetString(enumA.Current.Payload.Span));
    }

    [Fact]
    public async Task SimultaneousDualDial_ViaConnectAsync_ConvergesToSingleActiveLink()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var regA = new LogicalPeerTransportRegistry(peerA, dialerA, options: opts);
        await using var regB = new LogicalPeerTransportRegistry(peerB, dialerB, options: opts);

        network.SetInboundHandler(peerA.PeerId, ch => new ValueTask(regA.AcceptInboundAsync(ch).AsTask()));
        network.SetInboundHandler(peerB.PeerId, ch => new ValueTask(regB.AcceptInboundAsync(ch).AsTask()));

        var txA = regA.GetOrCreate(peerB);
        var txB = regB.GetOrCreate(peerA);

        await Task.WhenAll(
            txA.ConnectAsync().AsTask(),
            txB.ConnectAsync().AsTask());

        Assert.True(txA.HasActiveConnection);
        Assert.True(txB.HasActiveConnection);
        Assert.Equal(1, network.ActiveDuplexLinks);
    }

    [Fact]
    public async Task HigherGeneration_InvalidatesStaleTransport_DropsStaleInbound_AndRetransmitsUnacked()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var regA = new LogicalPeerTransportRegistry(peerA, dialerA, options: opts);
        await using var regB = new LogicalPeerTransportRegistry(peerB, dialerB, options: opts);

        network.SetInboundHandler(peerA.PeerId, ch => new ValueTask(regA.AcceptInboundAsync(ch).AsTask()));
        network.SetInboundHandler(peerB.PeerId, ch => new ValueTask(regB.AcceptInboundAsync(ch).AsTask()));

        var txA = regA.GetOrCreate(peerB);
        var txB = regB.GetOrCreate(peerA);
        Assert.True(await txA.ConnectAsync());

        // Drop generation-1 data frames from A->B so A's frame stays unacked in flight.
        network.Faults.DropPredicate = (from, to, frame) =>
            from == peerA.PeerId && to == peerB.PeerId &&
            frame.Kind == PeerWireFrameKind.Data && frame.ConnectionGeneration == 1;

        var key1 = RequestId.New();
        var key2 = RequestId.New();
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Oplog, "msg-1", key1), CancellationToken.None);
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Oplog, "msg-2", key2), CancellationToken.None);
        Assert.Equal(2, txA.PendingFrameCount(PeerStream.Oplog));

        // Keep a manual stale gen-1 channel attached to B before bumping gen 2? Instead bump gen 2 via invalidation.
        var newGen = await regA.InvalidateTransportAsync(peerB.PeerId, "memory_not_restored", reconnect: true);
        Assert.Equal(2, newGen);
        Assert.Equal(2, txA.ConnectionGeneration);
        Assert.Equal(2, txB.ConnectionGeneration);

        // Wait for retransmitted unacked frames to be received & acked on gen 2.
        await WaitUntilAsync(() => txA.PendingFrameCount(PeerStream.Oplog) == 0);
        Assert.True(txA.Snapshot.RetransmittedFrames >= 2);
        Assert.Equal(2, txA.LastAckedSeq(PeerStream.Oplog));

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var enumB = txB.ReceiveAsync(cts.Token).GetAsyncEnumerator();
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("msg-1", Encoding.UTF8.GetString(enumB.Current.Payload.Span));
        Assert.Equal(2, enumB.Current.ConnectionGeneration);
        Assert.Equal(key1, enumB.Current.DedupeKey);

        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("msg-2", Encoding.UTF8.GetString(enumB.Current.Payload.Span));
        Assert.Equal(2, enumB.Current.ConnectionGeneration);
        Assert.Equal(key2, enumB.Current.DedupeKey);

        // Now verify stale-generation channel is rejected & stale frames dropped directly.
        var (staleClient, staleServer) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        Assert.False(await txB.AttachChannelAsync(staleServer));
        Assert.True(staleServer.IsClosed);
        await staleClient.DisposeAsync();
    }

    [Fact]
    public async Task StaleGenerationInboundFrame_OnActiveConnection_IsImmediatelyDropped()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (client, server) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 3);
        Assert.True(await txA.AttachChannelAsync(client));
        Assert.True(await txB.AttachChannelAsync(server));

        // Send a stale gen-2 frame directly across the raw wire channel.
        var staleFrame = PeerWireFrame.FromEnvelope(
            MakeEnvelope(peerA, gen: 2, PeerStream.Rpc, "stale-payload"),
            connectionGeneration: 2,
            seq: 1);
        await client.SendFrameAsync(staleFrame, CancellationToken.None);

        // Follow with a valid gen-3 frame so we know the stale frame was processed first.
        await txA.SendAsync(MakeEnvelope(peerA, gen: 3, PeerStream.Rpc, "fresh-payload"), CancellationToken.None);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var enumB = txB.ReceiveAsync(cts.Token).GetAsyncEnumerator();
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("fresh-payload", Encoding.UTF8.GetString(enumB.Current.Payload.Span));
        Assert.Equal(3, enumB.Current.ConnectionGeneration);
        Assert.Equal(1, txB.Snapshot.DroppedStaleGenerationFrames);
        Assert.Equal(1, txB.Snapshot.ReceivedFrames);
    }

    [Fact]
    public async Task DuplicateInboundFrames_DeliveredOnce_WhileStillAcked()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        // Every Data frame A->B is delivered 3 times (1 original + 2 duplicates).
        network.Faults.DuplicateCount = (from, to, frame) =>
            from == peerA.PeerId && to == peerB.PeerId && frame.Kind == PeerWireFrameKind.Data ? 2 : 0;

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (client, server) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        Assert.True(await txA.AttachChannelAsync(client));
        Assert.True(await txB.AttachChannelAsync(server));

        var stableKey = RequestId.New();
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "only-once", stableKey), CancellationToken.None);
        await WaitUntilAsync(() => txA.PendingFrameCount(PeerStream.Rpc) == 0 && txB.Snapshot.DroppedDuplicateFrames == 2);

        // Also send a second frame with the SAME DedupeKey on a new generation (retry across gen).
        var (client2, server2) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 2);
        Assert.True(await txA.AttachChannelAsync(client2));
        Assert.True(await txB.AttachChannelAsync(server2));
        await txA.SendAsync(MakeEnvelope(peerA, 2, PeerStream.Rpc, "retry-same-dedupe", stableKey), CancellationToken.None);
        await WaitUntilAsync(() => txA.PendingFrameCount(PeerStream.Rpc) == 0 && txB.Snapshot.DroppedDuplicateFrames >= 5);

        // Send a distinct third frame to act as a sentinel.
        await txA.SendAsync(MakeEnvelope(peerA, 2, PeerStream.Rpc, "sentinel"), CancellationToken.None);
        await WaitUntilAsync(() => txB.Snapshot.ReceivedFrames == 2 && txA.PendingFrameCount(PeerStream.Rpc) == 0);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var enumB = txB.ReceiveAsync(cts.Token).GetAsyncEnumerator();
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("only-once", Encoding.UTF8.GetString(enumB.Current.Payload.Span));
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("sentinel", Encoding.UTF8.GetString(enumB.Current.Payload.Span));

        Assert.Equal(2, txB.Snapshot.ReceivedFrames);
        Assert.Equal(3, txA.LastAckedSeq(PeerStream.Rpc));
        Assert.Equal(0, txA.PendingFrameCount(PeerStream.Rpc));
    }

    [Theory]
    [InlineData(PeerConnectionState.Sleeping)]
    [InlineData(PeerConnectionState.Evacuating)]
    [InlineData(PeerConnectionState.Deleted)]
    [InlineData(PeerConnectionState.Revoked)]
    [InlineData(PeerConnectionState.Draining)]
    [InlineData(PeerConnectionState.Deleting)]
    public async Task ReconnectSuppression_ProducesZeroDialAttempts(PeerConnectionState suppressedState)
    {
        var peerA = Peer("anchor", "0000000000000001");
        var peerB = Peer("sandbox-1", "0000000000000002");

        var stateChecker = new InMemoryPeerStateChecker();
        stateChecker.SetPeerState(peerB.PeerId, suppressedState);

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        network.RegisterNode(peerB);

        var time = new FakeTimeProvider();
        var opts = new PeerTransportOptions { AutoReconnect = true };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, stateChecker, opts, time);

        Assert.False(await txA.ConnectAsync());
        await txA.InvalidateTransportAsync("ip_changed", reconnect: true);

        Assert.Equal(0, network.TotalDials);
        Assert.Equal(0, txA.Snapshot.DialAttempts);
        Assert.True(txA.Snapshot.SuppressedReconnects >= 2);
    }

    [Fact]
    public void ExponentialBackoff_StartsAt250Ms_AndCapsAt30Seconds()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");
        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);

        var opts = new PeerTransportOptions
        {
            InitialReconnectDelay = TimeSpan.FromMilliseconds(250),
            MaxReconnectDelay = TimeSpan.FromSeconds(30),
            BackoffJitterRatio = 0.0
        };
        var tx = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);

        Assert.Equal(TimeSpan.FromMilliseconds(250), tx.ComputeReconnectDelay(0));
        Assert.Equal(TimeSpan.FromMilliseconds(500), tx.ComputeReconnectDelay(1));
        Assert.Equal(TimeSpan.FromMilliseconds(1000), tx.ComputeReconnectDelay(2));
        Assert.Equal(TimeSpan.FromSeconds(30), tx.ComputeReconnectDelay(10));
        Assert.Equal(TimeSpan.FromSeconds(30), tx.ComputeReconnectDelay(100));
    }

    [Fact]
    public async Task TraceParent_PropagatesAcrossWireFrameFromCurrentActivity()
    {
        var peerA = Peer("peer-a", "0000000000000001");
        var peerB = Peer("peer-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (client, server) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        Assert.True(await txA.AttachChannelAsync(client));
        Assert.True(await txB.AttachChannelAsync(server));

        using var source = new ActivitySource("Noe.Tests.Mesh");
        using var listener = new ActivityListener
        {
            ShouldListenTo = s => s.Name == "Noe.Tests.Mesh",
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllData
        };
        ActivitySource.AddActivityListener(listener);

        string expectedTraceParent;
        var key = RequestId.New();
        using (var activity = source.StartActivity("send-envelope", ActivityKind.Producer))
        {
            Assert.NotNull(activity);
            activity.SetIdFormat(ActivityIdFormat.W3C);
            Assert.Equal(ActivityIdFormat.W3C, activity.IdFormat);
            expectedTraceParent = activity.Id!;
            await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "traced", key), CancellationToken.None);
        }

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var frames = txB.ReceiveWireFramesAsync(cts.Token).GetAsyncEnumerator();
        Assert.True(await frames.MoveNextAsync());
        Assert.Equal(expectedTraceParent, frames.Current.TraceParent);
        Assert.Equal(expectedTraceParent, frames.Current.Headers![PeerWireFrame.TraceParentHeaderName]);
        Assert.Equal(expectedTraceParent, txB.LastReceivedTraceParent);
        Assert.True(txB.TryGetReceivedTraceParent(key, out var stored));
        Assert.Equal(expectedTraceParent, stored);
    }

    [Fact]
    public async Task JournalReplication_MultiChunkAndIncrementalResume_MatchesSourceStore()
    {
        var sandbox = Peer("sandbox-1", "0000000000000001");
        var anchor = Peer("anchor-1", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst");

        var threadId = new ThreadId("thread-rep-1");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);

        // Append enough frames to force multiple small chunks.
        for (int i = 0; i < 12; i++)
            await srcStore.AppendAsync(threadId, gen, epoch, $$"""{"idx":{{i}},"text":"{{new string('x', 80)}}"}""");

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);

        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var repOpts = new JournalReplicationOptions { MaxChunkBytes = 400 };
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, repOpts);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, repOpts);
        dstRep.RegisterExpectedGeneration(threadId, gen);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));

        try
        {
            var firstResult = await srcRep.ReplicateThreadAsync(ownership, gen, txS);
            Assert.True(firstResult.IsSuccess);
            Assert.True(firstResult.Value.ChunksSent > 1);
            Assert.Equal(0, firstResult.Value.StartOffset);

            var srcTip1 = await srcRefs.GetReferenceAsync(threadId, gen);
            var dstTip1 = await dstRefs.GetReferenceAsync(threadId, gen);
            Assert.NotNull(srcTip1);
            Assert.Equal(srcTip1, dstTip1);
            Assert.Equal(srcTip1.ByteEnd, firstResult.Value.Ack.ByteLength);
            Assert.Equal(srcTip1.Sha256, firstResult.Value.Ack.Sha256);
            Assert.Equal(anchor.PeerId, firstResult.Value.Ack.Replica);

            // Simulate reconnect + new frames appended on source -> incremental resume only transfers the tail.
            await txS.InvalidateTransportAsync("network_flap", reconnect: false);
            var (client2, server2) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 2);
            Assert.True(await txS.AttachChannelAsync(client2));
            Assert.True(await txA.AttachChannelAsync(server2));

            await srcStore.AppendAsync(threadId, gen, epoch, """{"idx":12,"text":"tail-after-reconnect"}""");
            await srcStore.AppendAsync(threadId, gen, epoch, """{"idx":13,"text":"final-frame"}""");

            var resumeResult = await srcRep.ReplicateThreadAsync(ownership, gen, txS);
            Assert.True(resumeResult.IsSuccess);
            Assert.Equal(srcTip1.ByteEnd, resumeResult.Value.StartOffset);
            Assert.True(resumeResult.Value.BytesTransferred > 0);
            Assert.True(resumeResult.Value.BytesTransferred < resumeResult.Value.Ack.ByteLength);

            var srcTip2 = await srcRefs.GetReferenceAsync(threadId, gen);
            var dstTip2 = await dstRefs.GetReferenceAsync(threadId, gen);
            Assert.Equal(srcTip2, dstTip2);

            // OpenReplicaAsync yields exactly the acked byte length.
            await using var replicaStream = await dstRep.OpenReplicaAsync(resumeResult.Value.Ack, CancellationToken.None);
            using var ms = new MemoryStream();
            await replicaStream.CopyToAsync(ms);
            Assert.Equal(resumeResult.Value.Ack.ByteLength, ms.Length);
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task JournalReplication_RejectsTamperedChunkAndGenerationMismatch()
    {
        var sandbox = Peer("sandbox-1", "0000000000000001");
        var anchor = Peer("anchor-1", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-tamper");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-tamper");

        var threadId = new ThreadId("thread-tamper");
        var gen1 = new JournalGeneration(1);
        var gen2 = new JournalGeneration(2);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);

        await srcStore.AppendAsync(threadId, gen1, epoch, """{"msg":"valid"}""");
        var chunk = await srcStore.ReadChunkAsync(threadId, gen1, 0, maxBytes: 4096);

        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs);
        dstRep.RegisterExpectedGeneration(threadId, gen1);

        // 1. Tampered payload with original digest -> rejected fail-closed.
        var tamperedBytes = chunk.Bytes.ToArray();
        tamperedBytes[0] ^= 0x01;
        var tamperedFrame = new JournalChunkFrame(ownership, gen1, 0, tamperedBytes, chunk.ChunkDigest);
        var tamperedRes = await dstRep.PutChunkAsync(tamperedFrame, CancellationToken.None);
        Assert.False(tamperedRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, tamperedRes.Error.Code);
        Assert.Null(await dstRefs.GetReferenceAsync(threadId, gen1));

        // 2. Generation mismatch -> rejected fail-closed.
        await srcStore.AppendAsync(threadId, gen2, epoch, """{"msg":"wrong-gen"}""");
        var gen2Chunk = await srcStore.ReadChunkAsync(threadId, gen2, 0, maxBytes: 4096);
        var gen2Frame = new JournalChunkFrame(ownership, gen2, 0, gen2Chunk.Bytes, gen2Chunk.ChunkDigest);
        var mismatchRes = await dstRep.PutChunkAsync(gen2Frame, CancellationToken.None);
        Assert.False(mismatchRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, mismatchRes.Error.Code);
        Assert.Null(await dstRefs.GetReferenceAsync(threadId, gen2));

        // 3. Valid chunk succeeds after rejections.
        var validFrame = new JournalChunkFrame(ownership, gen1, 0, chunk.Bytes, chunk.ChunkDigest);
        var validRes = await dstRep.PutChunkAsync(validFrame, CancellationToken.None);
        Assert.True(validRes.IsSuccess);
        Assert.Equal(chunk.Bytes.Length, validRes.Value.ByteLength);
    }

    [Fact]
    public async Task AttachmentReplication_SkipsExisting_TransfersMissing_AndRejectsTamperedDigest()
    {
        var sandbox = Peer("sandbox-1", "0000000000000001");
        var anchor = Peer("anchor-1", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-cas");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-cas");

        var existingBytes = Encoding.UTF8.GetBytes("already-present-attachment-blob");
        var missingBytes = Encoding.UTF8.GetBytes("brand-new-missing-attachment-blob");

        StagedAttachment existingStaged;
        StagedAttachment missingStaged;
        using (var ms = new MemoryStream(existingBytes))
            existingStaged = await srcCas.StageAsync(ms);
        using (var ms = new MemoryStream(existingBytes))
            await dstCas.StageAsync(ms); // Pre-populate receiver!
        using (var ms = new MemoryStream(missingBytes))
            missingStaged = await srcCas.StageAsync(ms);

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);

        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));

        try
        {
            var ownership = new ThreadOwnership(new ThreadId("thread-cas"), sandbox.PeerId, new OwnerEpoch(1));
            var existingManifest = new AttachmentManifest(ownership, new JournalGeneration(1), existingStaged.ByteLength, existingStaged.Digest);
            var missingManifest = new AttachmentManifest(ownership, new JournalGeneration(1), missingStaged.ByteLength, missingStaged.Digest);

            var skipRes = await srcRep.ReplicateAttachmentAsync(existingManifest, txS);
            Assert.True(skipRes.IsSuccess);
            Assert.True(skipRes.Value.SkippedAlreadyPresent);

            var copyRes = await srcRep.ReplicateAttachmentAsync(missingManifest, txS);
            Assert.True(copyRes.IsSuccess);
            Assert.False(copyRes.Value.SkippedAlreadyPresent);
            Assert.True(dstCas.Exists(missingStaged.Digest));
            var integrity = await dstCas.VerifyIntegrityAsync(missingStaged.Digest);
            Assert.True(integrity.IsValid);

            // Tampered stream claiming missingStaged.Digest (or a brand-new expected digest) must be rejected
            // AND must NOT pollute the receiver CAS store.
            var tamperedBytes = Encoding.UTF8.GetBytes("malicious-tampered-bytes");
            var tamperedActualDigest = Sha256Digest.Compute(tamperedBytes);
            var forgedDigest = Sha256Digest.Compute(Encoding.UTF8.GetBytes("expected-clean-bytes"));
            var forgedManifest = new AttachmentManifest(ownership, new JournalGeneration(1), tamperedBytes.Length, forgedDigest);

            using var tamperedStream = new MemoryStream(tamperedBytes);
            var badRes = await dstRep.PutAttachmentAsync(forgedManifest, tamperedStream, CancellationToken.None);
            Assert.False(badRes.IsSuccess);
            Assert.Equal(NoeErrorCode.ValidationFailed, badRes.Error.Code);
            Assert.False(dstCas.Exists(forgedDigest));
            Assert.False(dstCas.Exists(tamperedActualDigest));
            Assert.Empty(Directory.Exists(dstCas.TempDirectoryPath) ? Directory.GetFiles(dstCas.TempDirectoryPath) : []);
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task FlushAllForEvacuation_ReturnsCompleteEvacuationAck_AndSkipsExistingAttachments()
    {
        var sandbox = Peer("sandbox-evac", "0000000000000001");
        var anchor = Peer("anchor-evac", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-evac");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-evac");

        var projectId = new ProjectId("proj-1");
        var thread1 = new ThreadId("thread-evac-1");
        var thread2 = new ThreadId("thread-evac-2");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);

        var r1 = await srcStore.AppendAsync(thread1, gen, epoch, """{"evac":1}""");
        var r2 = await srcStore.AppendAsync(thread2, gen, epoch, """{"evac":2}""");

        StagedAttachment att1, att2;
        using (var ms = new MemoryStream(Encoding.UTF8.GetBytes("att-already-on-anchor")))
            att1 = await srcCas.StageAsync(ms);
        using (var ms = new MemoryStream(Encoding.UTF8.GetBytes("att-already-on-anchor")))
            await dstCas.StageAsync(ms);
        using (var ms = new MemoryStream(Encoding.UTF8.GetBytes("att-only-on-sandbox")))
            att2 = await srcCas.StageAsync(ms);

        var manifest = new EvacuationManifest(
            SandboxId: new SandboxId("sbx-1"),
            ExternalId: new SandboxExternalId("sbxext1"),
            SandboxGeneration: gen,
            OwnerEpoch: epoch,
            Threads:
            [
                new EvacuationThreadEntry(thread1, projectId, IsArchived: false, gen, r1.Reference.ByteEnd, r1.Reference.Sha256, [att1.Digest], [], false),
                new EvacuationThreadEntry(thread2, projectId, IsArchived: true, gen, r2.Reference.ByteEnd, r2.Reference.Sha256, [att2.Digest], [], false)
            ],
            ScratchDirectories: [],
            RetainedArtifactDigests: [],
            UserApprovedExclusions: [],
            ManifestDigest: Sha256Digest.Compute("evac-manifest-v1"),
            CreatedAtUtc: DateTimeOffset.UtcNow);

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);

        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 20, 0, 0, TimeSpan.Zero));
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, timeProvider: time);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, timeProvider: time);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));

        try
        {
            var result = await srcRep.FlushAllForEvacuationAsync(sandbox.PeerId, manifest, txS, new AuthorityTerm(5));
            Assert.True(result.IsComplete);
            Assert.Equal(2, result.ThreadAcks.Count);
            Assert.Empty(result.ThreadErrors);
            Assert.Empty(result.MissingAttachments);
            Assert.Equal(0, result.RemainingUnackedBytes);
            Assert.Equal([att1.Digest], result.SkippedAttachments);
            Assert.Equal([att2.Digest], result.ReplicatedAttachments);
            Assert.True(dstCas.Exists(att2.Digest));
            Assert.Equal(time.GetUtcNow(), result.EvacuationAck.AcknowledgedAtUtc);
            Assert.Equal(anchor.PeerId, result.EvacuationAck.ReplicatedToPeerId);

            var replicatedManifest = manifest with
            {
                Threads = [.. manifest.Threads.Select(t => t with { Status = EvacuationItemStatus.Replicated })]
            };
            Assert.True(result.EvacuationAck.IsCompleteFor(replicatedManifest));
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task ServiceCollectionExtensions_RegistersTransportAndReplication()
    {
        var identity = Peer("node-di", "00000000000000aa");
        var network = new InMemoryPeerWireNetwork();
        var dialer = network.RegisterNode(identity);

        var services = new ServiceCollection();
        services.AddSingleton(dialer);
        services.AddNoeJournals(o => o.DataDirectory = Path.Combine(_tempRoot, "di"));
        services.AddNoeMeshTransportAndReplication(
            identity,
            configureTransport: o => o.MaxPendingFramesPerStream = 128,
            configureReplication: o => o.MaxChunkBytes = 128 * 1024);

        await using var provider = services.BuildServiceProvider();
        Assert.NotNull(provider.GetRequiredService<LogicalPeerTransportRegistry>());
        Assert.NotNull(provider.GetRequiredService<IPeerStateChecker>());
        Assert.NotNull(provider.GetRequiredService<IJournalReplicator>());
        Assert.NotNull(provider.GetRequiredService<JournalAttachmentReplicator>());
        Assert.Equal(128, provider.GetRequiredService<PeerTransportOptions>().MaxPendingFramesPerStream);
        Assert.Equal(128 * 1024, provider.GetRequiredService<JournalReplicationOptions>().MaxChunkBytes);
    }

    private static async Task IgnoreCancel(Task task)
    {
        try
        {
            await task;
        }
        catch (OperationCanceledException)
        {
            // Expected on test shutdown.
        }
    }
}
