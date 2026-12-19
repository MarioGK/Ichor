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

public sealed partial class PeerTransportAndReplicationTests : IDisposable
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
        // When B rejects bIn first, the shared in-memory pair closes aOut before A attaches aIn,
        // so either one or both peers record the duplicate close depending on scheduling order.
        Assert.True(txA.Snapshot.ClosedDuplicates + txB.Snapshot.ClosedDuplicates >= 1);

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
        var dstResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = ownership });
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, repOpts);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, repOpts, ownershipResolver: dstResolver);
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

        var dstResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = ownership });
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: dstResolver);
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
        var dstResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership>
        {
            [thread1] = new(thread1, sandbox.PeerId, epoch),
            [thread2] = new(thread2, sandbox.PeerId, epoch)
        });
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, timeProvider: time);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, timeProvider: time, ownershipResolver: dstResolver);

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

    [Fact]
    public async Task RdurB11_EqualLengthDivergentDigest_IsRejectedFailClosedAndNotCertified()
    {
        var sandbox = Peer("sandbox-b11", "0000000000000001");
        var anchor = Peer("anchor-b11", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-b11");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-b11");

        var threadId = new ThreadId("thread-b11");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);

        // Append equal-length but different JSON payloads on source and destination.
        var srcAppend = await srcStore.AppendAsync(threadId, gen, epoch, """{"payload":"AAAA"}""");
        var dstAppend = await dstStore.AppendAsync(threadId, gen, epoch, """{"payload":"BBBB"}""");
        Assert.Equal(srcAppend.Reference.ByteEnd, dstAppend.Reference.ByteEnd);
        Assert.NotEqual(srcAppend.Reference.Sha256, dstAppend.Reference.Sha256);

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);

        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var dstResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = ownership });
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: dstResolver);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));

        try
        {
            var repResult = await srcRep.ReplicateThreadAsync(ownership, gen, txS);
            Assert.False(repResult.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, repResult.Error.Code);

            var explicitRemote = await srcRep.ReplicateThreadAsync(ownership, gen, txS,
                expectedTerminalDigest: dstAppend.Reference.Sha256);
            Assert.False(explicitRemote.IsSuccess);
            Assert.Equal(NoeErrorCode.Conflict, explicitRemote.Error.Code);

            var manifest = new EvacuationManifest(
                SandboxId: new SandboxId("sbx-b11"),
                ExternalId: new SandboxExternalId("sbxb11"),
                SandboxGeneration: gen,
                OwnerEpoch: epoch,
                Threads:
                [
                    new EvacuationThreadEntry(
                        threadId,
                        new ProjectId("proj-b11"),
                        IsArchived: false,
                        gen,
                        srcAppend.Reference.ByteEnd,
                        srcAppend.Reference.Sha256,
                        [],
                        [],
                        false)
                ],
                ScratchDirectories: [],
                RetainedArtifactDigests: [],
                UserApprovedExclusions: [],
                ManifestDigest: Sha256Digest.Compute("evac-b11"),
                CreatedAtUtc: DateTimeOffset.UtcNow);

            var evacResult = await srcRep.FlushAllForEvacuationAsync(sandbox.PeerId, manifest, txS, new AuthorityTerm(1));
            Assert.False(evacResult.EvacuationAck.AllTransfersCertain);
            Assert.False(evacResult.IsComplete);
            Assert.True(evacResult.ThreadErrors.ContainsKey(threadId));
            Assert.Empty(evacResult.EvacuationAck.AcknowledgedThreads);
            Assert.Equal(srcAppend.Reference.ByteEnd, evacResult.RemainingUnackedBytes);
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task RdurH16_ReceiveAsync_1000MessagesWithoutReadingWireFrames_NeverStalls()
    {
        var peerA = Peer("peer-h16-a", "0000000000000001");
        var peerB = Peer("peer-h16-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions
        {
            AutoReconnect = false,
            InboundQueueCapacity = 8,
            MaxPendingFramesPerStream = 64
        };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (client, server) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        Assert.True(await txA.AttachChannelAsync(client));
        Assert.True(await txB.AttachChannelAsync(server));

        const int totalMessages = 1000;
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));

        var receiveTask = Task.Run(async () =>
        {
            int received = 0;
            await foreach (var env in txB.ReceiveAsync(cts.Token))
            {
                Assert.Equal($"msg-{received}", Encoding.UTF8.GetString(env.Payload.Span));
                received++;
                if (received == totalMessages)
                    break;
            }

            return received;
        }, cts.Token);

        for (int i = 0; i < totalMessages; i++)
            await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, $"msg-{i}"), cts.Token);

        Assert.Equal(totalMessages, await receiveTask);
        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Rpc) == totalMessages);
        Assert.Equal(0, txA.PendingFrameCount(PeerStream.Rpc));
    }

    [Fact]
    public async Task RdurH17_CancelledDelivery_DoesNotCommitDedupeOrAdvanceAck()
    {
        var peerA = Peer("peer-h17-a", "0000000000000001");
        var peerB = Peer("peer-h17-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var opts = new PeerTransportOptions
        {
            AutoReconnect = false,
            InboundQueueCapacity = 1
        };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (client1, server1) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        Assert.True(await txA.AttachChannelAsync(client1));
        Assert.True(await txB.AttachChannelAsync(server1));

        var key1 = RequestId.New();
        var key2 = RequestId.New();

        // Fill capacity with frame 1 (accepted & ACKed).
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Oplog, "first", key1), CancellationToken.None);
        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Oplog) == 1 && txB.Snapshot.ReceivedFrames == 1);

        // Send frame 2 while delivery channel is full so receiver blocks in WriteAsync.
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Oplog, "second", key2), CancellationToken.None);
        await Task.Delay(50);
        Assert.Equal(1, txA.LastAckedSeq(PeerStream.Oplog));
        Assert.Equal(1, txB.Snapshot.ReceivedFrames);

        // Replace channel on receiver: cancels frame 2's blocked delivery write.
        var (client2, server2) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 2);
        Assert.True(await txB.AttachChannelAsync(server2));
        Assert.True(await txA.AttachChannelAsync(client2));

        // Now drain both frames: frame 2 must NOT have been deduped away and must arrive intact.
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var enumB = txB.ReceiveStreamAsync(PeerStream.Oplog, cts.Token).GetAsyncEnumerator();
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("first", Encoding.UTF8.GetString(enumB.Current.Payload.Span));
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("second", Encoding.UTF8.GetString(enumB.Current.Payload.Span));
        Assert.Equal(key2, enumB.Current.DedupeKey);

        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Oplog) == 2);
        Assert.Equal(2, txB.Snapshot.ReceivedFrames);
        Assert.Equal(0, txA.PendingFrameCount(PeerStream.Oplog));
    }

    [Fact]
    public async Task RdurH18_ReconnectLoop_CancellationAwareChannel_CompletesHelloAndStartsReceiveLoop()
    {
        var peerA = Peer("peer-h18-a", "0000000000000001");
        var peerB = Peer("peer-h18-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var innerDialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        var helloSent = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var wrappedDialerA = new CancellationCheckingDialer(innerDialerA, ch =>
            new CancellationCheckingChannel(ch, frame =>
            {
                if (frame.Kind == PeerWireFrameKind.Hello && ch.ConnectionGeneration >= 2)
                    helloSent.TrySetResult();
            }));

        var opts = new PeerTransportOptions
        {
            AutoReconnect = true,
            InitialReconnectDelay = TimeSpan.FromMilliseconds(20),
            MaxReconnectDelay = TimeSpan.FromMilliseconds(50),
            BackoffJitterRatio = 0.0,
            MaxReconnectAttempts = 5
        };

        await using var txA = new LogicalPeerTransport(peerA, peerB, wrappedDialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        network.SetInboundHandler(peerB.PeerId, ch => new ValueTask(txB.AttachChannelAsync(ch).AsTask()));

        Assert.True(await txA.ConnectAsync());

        // Drop the active channel unexpectedly so txA triggers RunReconnectLoopAsync.
        var (forceClient, forceServer) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        await forceClient.CloseAsync("network_reset");
        await forceServer.DisposeAsync();
        await txB.CloseAsync("network_reset");

        // Wait for reconnect loop to dial gen >= 2, send Hello with non-cancelled token, and deliver traffic.
        await helloSent.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await WaitUntilAsync(() => txA.HasActiveConnection && txA.ConnectionGeneration >= 2);

        await txB.SendAsync(MakeEnvelope(peerB, txB.ConnectionGeneration, PeerStream.Rpc, "after-reconnect"), CancellationToken.None);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var enumA = txA.ReceiveStreamAsync(PeerStream.Rpc, cts.Token).GetAsyncEnumerator();
        Assert.True(await enumA.MoveNextAsync());
        Assert.Equal("after-reconnect", Encoding.UTF8.GetString(enumA.Current.Payload.Span));
    }

    [Fact]
    public async Task RdurH19_RemoteIncarnationChange_ResetsStreamSeqDedupeAndAckState()
    {
        var peerA = Peer("peer-h19-a", "0000000000000001");
        var peerBV1 = Peer("peer-h19-b", "0000000000000010");
        var peerBV2 = Peer("peer-h19-b", "0000000000000020");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerBV1 = network.RegisterNode(peerBV1);
        var dialerBV2 = network.RegisterNode(peerBV2);

        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var regA = new LogicalPeerTransportRegistry(peerA, dialerA, options: opts);
        await using var txBV1 = new LogicalPeerTransport(peerBV1, peerA, dialerBV1, options: opts);

        var (c1, s1) = network.CreateChannelPair(peerBV1, peerA, connectionGeneration: 1);
        Assert.True(await txBV1.AttachChannelAsync(c1));
        Assert.True(await regA.AcceptInboundAsync(s1));

        var txA = regA.GetOrCreate(peerBV1);
        var reusedKey = RequestId.New();

        // Advance seqs on incarnation 1 (send 3 frames from BV1 -> A, and 1 unacked frame from A -> BV1).
        await txBV1.SendAsync(MakeEnvelope(peerBV1, 1, PeerStream.Oplog, "v1-1", reusedKey), CancellationToken.None);
        await txBV1.SendAsync(MakeEnvelope(peerBV1, 1, PeerStream.Oplog, "v1-2"), CancellationToken.None);
        await txBV1.SendAsync(MakeEnvelope(peerBV1, 1, PeerStream.Oplog, "v1-3"), CancellationToken.None);
        await WaitUntilAsync(() => txBV1.LastAckedSeq(PeerStream.Oplog) == 3);

        // Queue a pending frame from A -> BV1 so we also verify pending state is reset.
        network.Faults.DropPredicate = (from, _, frame) =>
            from == peerA.PeerId && frame.Kind == PeerWireFrameKind.Data;
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Oplog, "stale-outbound"), CancellationToken.None);
        Assert.Equal(1, txA.PendingFrameCount(PeerStream.Oplog));
        network.Faults.DropPredicate = null;

        // Remote peer restarts with a NEW PeerIncarnationId (peerBV2) and reconnects.
        await using var txBV2 = new LogicalPeerTransport(peerBV2, peerA, dialerBV2, options: opts);
        var (c2, s2) = network.CreateChannelPair(peerBV2, peerA, connectionGeneration: 2);
        Assert.True(await txBV2.AttachChannelAsync(c2));
        Assert.True(await regA.AcceptInboundAsync(s2));

        Assert.Equal(peerBV2.Incarnation, txA.Remote.Incarnation);
        Assert.Equal(0, txA.PendingFrameCount(PeerStream.Oplog));
        Assert.Equal(0, txA.LastSentSeq(PeerStream.Oplog));
        Assert.Equal(0, txA.LastAckedSeq(PeerStream.Oplog));

        // Frame seq=1 with even the same DedupeKey from incarnation 2 must be accepted and ACKed as seq=1 (not 3!).
        await txBV2.SendAsync(MakeEnvelope(peerBV2, 2, PeerStream.Oplog, "v2-fresh", reusedKey), CancellationToken.None);
        await WaitUntilAsync(() => txBV2.LastAckedSeq(PeerStream.Oplog) == 1);
        Assert.Equal(1, txBV2.LastAckedSeq(PeerStream.Oplog));

        // Drain the 3 v1 envelopes plus the 1 v2 envelope.
        var payloads = new List<string>();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        await using var enumA = txA.ReceiveStreamAsync(PeerStream.Oplog, cts.Token).GetAsyncEnumerator();
        for (int i = 0; i < 4; i++)
        {
            Assert.True(await enumA.MoveNextAsync());
            payloads.Add(Encoding.UTF8.GetString(enumA.Current.Payload.Span));
        }

        Assert.Equal(["v1-1", "v1-2", "v1-3", "v2-fresh"], payloads);
    }

    [Fact]
    public async Task RdurH20_IncomingReplication_FencesAgainstLocalAuthoritativeOwnership()
    {
        var formerOwner = Peer("former-owner", "0000000000000001");
        var currentOwner = Peer("current-owner", "0000000000000002");
        var anchor = Peer("anchor-h20", "0000000000000003");

        var (formerStore, _, _) = CreateNodeStorage("former-h20");
        var (currentStore, _, _) = CreateNodeStorage("current-h20");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-h20");

        var threadId = new ThreadId("thread-h20");
        var sameGen = new JournalGeneration(1);

        var formerTip = await formerStore.AppendAsync(threadId, sameGen, new OwnerEpoch(1), """{"writer":"former"}""");
        var staleChunk = await formerStore.ReadChunkAsync(threadId, sameGen, 0, maxBytes: 4096);

        await currentStore.AppendAsync(threadId, sameGen, new OwnerEpoch(2), """{"writer":"current"}""");
        var freshChunk = await currentStore.ReadChunkAsync(threadId, sameGen, 0, maxBytes: 4096);

        var resolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership>
        {
            [threadId] = new(threadId, currentOwner.PeerId, new OwnerEpoch(2))
        });

        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: resolver);
        dstRep.RegisterExpectedGeneration(threadId, sameGen);

        // Stale epoch on the SAME generation is rejected fail-closed.
        var staleFrame = new JournalChunkFrame(
            new ThreadOwnership(threadId, formerOwner.PeerId, new OwnerEpoch(1)),
            sameGen,
            0,
            staleChunk.Bytes,
            staleChunk.ChunkDigest);
        var staleRes = await dstRep.PutChunkAsync(staleFrame, CancellationToken.None);
        Assert.False(staleRes.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, staleRes.Error.Code);

        // Wrong owner peer even when claiming the current epoch is rejected fail-closed.
        var spoofedOwnerFrame = new JournalChunkFrame(
            new ThreadOwnership(threadId, formerOwner.PeerId, new OwnerEpoch(2)),
            sameGen,
            0,
            freshChunk.Bytes,
            freshChunk.ChunkDigest);
        var spoofedRes = await dstRep.PutChunkAsync(spoofedOwnerFrame, CancellationToken.None);
        Assert.False(spoofedRes.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, spoofedRes.Error.Code);

        // Frame payload carrying stale epoch 1 even under current owner header is rejected fail-closed.
        var stalePayloadFrame = new JournalChunkFrame(
            new ThreadOwnership(threadId, currentOwner.PeerId, new OwnerEpoch(2)),
            sameGen,
            0,
            staleChunk.Bytes,
            staleChunk.ChunkDigest);
        var stalePayloadRes = await dstRep.PutChunkAsync(stalePayloadFrame, CancellationToken.None);
        Assert.False(stalePayloadRes.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, stalePayloadRes.Error.Code);

        // Current authoritative owner succeeds.
        var validFrame = new JournalChunkFrame(
            new ThreadOwnership(threadId, currentOwner.PeerId, new OwnerEpoch(2)),
            sameGen,
            0,
            freshChunk.Bytes,
            freshChunk.ChunkDigest);
        var validRes = await dstRep.PutChunkAsync(validFrame, CancellationToken.None);
        Assert.True(validRes.IsSuccess);

        // Historical recovery accepts old epochs only within the registered committed prefix.
        var (histDstStore, histDstCas, histDstRefs) = CreateNodeStorage("dst-h20-hist");
        var histRep = new JournalAttachmentReplicator(anchor.PeerId, histDstStore, histDstCas, histDstRefs, ownershipResolver: resolver);
        histRep.RegisterExpectedGeneration(threadId, sameGen);
        var unregistered = await histRep.PutChunkAsync(staleFrame, isHistoricalRecovery: true);
        Assert.False(unregistered.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, unregistered.Error.Code);
        Assert.Null(await histDstRefs.GetReferenceAsync(threadId, sameGen));

        histRep.RegisterHistoricalBoundary(threadId, sameGen,
            new CommittedHistoricalBoundary(formerTip.Reference.ByteEnd, formerTip.Reference.Sha256, new OwnerEpoch(1)));
        var histRes = await histRep.PutChunkAsync(staleFrame, isHistoricalRecovery: true, CancellationToken.None);
        Assert.True(histRes.IsSuccess);
    }

    [Fact]
    public async Task RdurM10_JournalPump_LeavesNonJournalStreamFramesIntact()
    {
        var sandbox = Peer("sandbox-m10", "0000000000000001");
        var anchor = Peer("anchor-m10", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-m10");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-m10");

        var threadId = new ThreadId("thread-m10");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);

        await srcStore.AppendAsync(threadId, gen, epoch, """{"msg":"journal-payload"}""");

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);

        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var dstResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = ownership });
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: dstResolver);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));

        try
        {
            // Send Oplog and Rpc frames BEFORE journal replication runs.
            await txS.SendAsync(MakeEnvelope(sandbox, 1, PeerStream.Oplog, "oplog-must-survive"), CancellationToken.None);
            await txS.SendAsync(MakeEnvelope(sandbox, 1, PeerStream.Rpc, "rpc-must-survive"), CancellationToken.None);

            var repResult = await srcRep.ReplicateThreadAsync(ownership, gen, txS);
            Assert.True(repResult.IsSuccess);

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await using var oplogEnum = txA.ReceiveStreamAsync(PeerStream.Oplog, cts.Token).GetAsyncEnumerator();
            Assert.True(await oplogEnum.MoveNextAsync());
            Assert.Equal("oplog-must-survive", Encoding.UTF8.GetString(oplogEnum.Current.Payload.Span));

            await using var rpcEnum = txA.ReceiveStreamAsync(PeerStream.Rpc, cts.Token).GetAsyncEnumerator();
            Assert.True(await rpcEnum.MoveNextAsync());
            Assert.Equal("rpc-must-survive", Encoding.UTF8.GetString(rpcEnum.Current.Payload.Span));
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task RdurM9_BlockedSendAsync_TimesOutViaLinkedRpcTimeout()
    {
        var sandbox = Peer("sandbox-m9", "0000000000000001");
        var anchor = Peer("anchor-m9", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-m9");
        var threadId = new ThreadId("thread-m9");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);
        await srcStore.AppendAsync(threadId, gen, epoch, """{"msg":"blocked-send"}""");

        var sendEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var sendCancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var transport = new BlockedSendTransport(sandbox, anchor, sendEntered, sendCancelled);
        var options = new JournalReplicationOptions { RequestTimeout = TimeSpan.FromMilliseconds(100) };
        var replicator = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, options: options);

        var result = await replicator.ReplicateThreadAsync(ownership, gen, transport, ct: CancellationToken.None)
            .AsTask()
            .WaitAsync(TimeSpan.FromSeconds(5));

        Assert.True(sendEntered.Task.IsCompleted);
        Assert.True(sendCancelled.Task.IsCompleted);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.AuthorityUnavailable, result.Error!.Code);
        Assert.Contains("timed out", result.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task RegitcH5_MissingOrUnknownOwnership_FailsClosed_AndTipRpcValidatesOwnership()
    {
        var sender = Peer("sender-h5", "0000000000000001");
        var owner = Peer("owner-h5", "0000000000000002");
        var anchor = Peer("anchor-h5", "0000000000000003");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-h5");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-h5");

        var threadId = new ThreadId("thread-h5");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(2);
        var claimed = new ThreadOwnership(threadId, sender.PeerId, epoch);
        var authoritative = new ThreadOwnership(threadId, owner.PeerId, epoch);

        await srcStore.AppendAsync(threadId, gen, epoch, """{"msg":"h5"}""");
        var chunk = await srcStore.ReadChunkAsync(threadId, gen, 0, maxBytes: 4096);
        var frame = new JournalChunkFrame(claimed, gen, 0, chunk.Bytes, chunk.ChunkDigest);

        // 1. Missing resolver fails closed by default.
        var noResolverRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs);
        var missingRes = await noResolverRep.PutChunkAsync(frame, CancellationToken.None);
        Assert.False(missingRes.IsSuccess);
        Assert.Equal(NoeErrorCode.AuthorityUnavailable, missingRes.Error.Code);

        // 2. Resolver returning null/unknown fails closed by default.
        var unknownResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership>());
        var unknownRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: unknownResolver);
        var unknownRes = await unknownRep.PutChunkAsync(frame, CancellationToken.None);
        Assert.False(unknownRes.IsSuccess);
        Assert.Equal(NoeErrorCode.AuthorityUnavailable, unknownRes.Error.Code);

        // 3. Tip RPC validates ownership against authoritative resolver instead of echoing claimed ownership.
        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sender);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sender, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sender, dialerA, options: opts);
        var (client, server) = network.CreateChannelPair(sender, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var srcRep = new JournalAttachmentReplicator(sender.PeerId, srcStore, srcCas, srcRefs);
        var authResolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = authoritative });
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: authResolver);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));
        try
        {
            var spoofedTipRep = await srcRep.ReplicateThreadAsync(claimed, gen, txS);
            Assert.False(spoofedTipRep.IsSuccess);
            Assert.Equal(NoeErrorCode.StaleEpoch, spoofedTipRep.Error.Code);
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }

        // 4. Ownership changes after pre-verification but before the durable reference commit.
        var (flipStore, flipCas, flipRefs) = CreateNodeStorage("dst-h5-flip");
        var flipResolver = new FlippingOwnershipResolver(
            authoritative,
            new ThreadOwnership(threadId, sender.PeerId, new OwnerEpoch(3)),
            flipAfterCall: 2);
        var flipRep = new JournalAttachmentReplicator(anchor.PeerId, flipStore, flipCas, flipRefs, ownershipResolver: flipResolver);
        var flipFrame = new JournalChunkFrame(authoritative, gen, 0, chunk.Bytes, chunk.ChunkDigest);
        var flipRes = await flipRep.PutChunkAsync(flipFrame, CancellationToken.None);
        Assert.False(flipRes.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, flipRes.Error.Code);
        Assert.Null(await flipRefs.GetReferenceAsync(threadId, gen));
        Assert.Equal(0, new FileInfo(flipStore.GetJournalPath(threadId, gen)).Length);
        Assert.Null((await flipStore.RecoverAsync(threadId, gen)).FinalReference);

        // 5. Explicit legacy/test mode allows null resolver when opted in.
        var (legStore, legCas, legRefs) = CreateNodeStorage("dst-h5-legacy");
        var legacyRep = new JournalAttachmentReplicator(
            anchor.PeerId,
            legStore,
            legCas,
            legRefs,
            new JournalReplicationOptions { RequireAuthoritativeOwnership = false });
        Assert.True((await legacyRep.PutChunkAsync(frame, CancellationToken.None)).IsSuccess);
    }

    [Fact]
    public async Task RegitcH6_MixedEpochCatchUp_WithCommittedHistoricalBoundary_AcceptsPrefixAndFencesSuffix()
    {
        var owner2 = Peer("owner2-h6", "0000000000000002");
        var anchor = Peer("anchor-h6", "0000000000000003");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-h6");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-h6");

        var threadId = new ThreadId("thread-h6");
        var gen = new JournalGeneration(1);
        var epoch1 = new OwnerEpoch(1);
        var epoch2 = new OwnerEpoch(2);
        var currentOwnership = new ThreadOwnership(threadId, owner2.PeerId, epoch2);

        // Write epoch-1 prefix (up to transfer boundary), then epoch-2 suffix.
        var p1 = await srcStore.AppendAsync(threadId, gen, epoch1, """{"phase":"pre-transfer-1"}""");
        var p2 = await srcStore.AppendAsync(threadId, gen, epoch1, """{"phase":"pre-transfer-2"}""");
        var boundary = new CommittedHistoricalBoundary(p2.Reference.ByteEnd, p2.Reference.Sha256, epoch1);
        await srcStore.AppendAsync(threadId, gen, epoch2, """{"phase":"post-transfer-1"}""");

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(owner2);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(owner2, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, owner2, dialerA, options: opts);
        var (client, server) = network.CreateChannelPair(owner2, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var resolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = currentOwnership });
        var chunkOptions = new JournalReplicationOptions();
        var srcRep = new JournalAttachmentReplicator(owner2.PeerId, srcStore, srcCas, srcRefs, chunkOptions);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, ownershipResolver: resolver);
        dstRep.RegisterExpectedGeneration(threadId, gen);
        dstRep.RegisterHistoricalBoundary(threadId, gen, boundary);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));
        try
        {
            // Without historical boundary, live RPC rejects epoch-1 prefix.
            var rejectedLive = await srcRep.ReplicateThreadAsync(currentOwnership, gen, txS);
            Assert.False(rejectedLive.IsSuccess);
            Assert.Equal(NoeErrorCode.ValidationFailed, rejectedLive.Error.Code);

            // With matching committed historical boundary, epoch-1 prefix AND epoch-2 suffix both replicate!
            // Force two historical RPCs before the suffix. The first response only reports staging.
            chunkOptions.MaxChunkBytes = (int)p1.Reference.ByteEnd;
            var okRes = await srcRep.ReplicateThreadAsync(currentOwnership, gen, txS, historicalBoundary: boundary);
            Assert.True(okRes.IsSuccess);
            Assert.Equal(await srcRefs.GetReferenceAsync(threadId, gen), await dstRefs.GetReferenceAsync(threadId, gen));
            Assert.Equal(3, okRes.Value.ChunksSent);
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }

        // Verify suffix past boundary still strictly rejects epoch-1 frames on a replica caught up to boundary.
        var (suffixDstStore, suffixDstCas, suffixDstRefs) = CreateNodeStorage("suffix-dst-h6");
        var suffixDstRep = new JournalAttachmentReplicator(anchor.PeerId, suffixDstStore, suffixDstCas, suffixDstRefs, ownershipResolver: resolver);
        suffixDstRep.RegisterExpectedGeneration(threadId, gen);
        suffixDstRep.RegisterHistoricalBoundary(threadId, gen, boundary);
        var validPrefixChunk = await srcStore.ReadChunkAsync(threadId, gen, 0, maxBytes: (int)boundary.ByteEnd, upToByteEnd: boundary.ByteEnd);
        Assert.True((await suffixDstRep.PutChunkAsync(
            new JournalChunkFrame(currentOwnership, gen, 0, validPrefixChunk.Bytes, validPrefixChunk.ChunkDigest),
            isHistoricalRecovery: true,
            CancellationToken.None)).IsSuccess);

        var (badSrcStore, _, _) = CreateNodeStorage("bad-src-h6");
        await badSrcStore.AppendAsync(threadId, gen, epoch1, """{"phase":"pre-transfer-1"}""");
        await badSrcStore.AppendAsync(threadId, gen, epoch1, """{"phase":"pre-transfer-2"}""");
        var badSuffix = await badSrcStore.AppendAsync(threadId, gen, epoch1, """{"phase":"forged-epoch1-suffix"}""");
        var badSuffixChunk = await badSrcStore.ReadChunkAsync(threadId, gen, boundary.ByteEnd, maxBytes: 4096);
        var badSuffixFrame = new JournalChunkFrame(currentOwnership, gen, boundary.ByteEnd, badSuffixChunk.Bytes, badSuffixChunk.ChunkDigest);
        var beyond = await suffixDstRep.PutChunkAsync(badSuffixFrame, isHistoricalRecovery: true);
        Assert.False(beyond.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, beyond.Error.Code);
        Assert.Equal(p2.Reference, await suffixDstRefs.GetReferenceAsync(threadId, gen));
        var badSuffixRes = await suffixDstRep.PutChunkAsync(badSuffixFrame, CancellationToken.None);
        Assert.False(badSuffixRes.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, badSuffixRes.Error.Code);

        // Verify wrong terminal digest at boundary is rejected BEFORE appending.
        var (wrongDstStore, wrongDstCas, wrongDstRefs) = CreateNodeStorage("wrong-dst-h6");
        var wrongBoundary = boundary with { ExpectedDigest = p1.Reference.Sha256 };
        var wrongDstRep = new JournalAttachmentReplicator(anchor.PeerId, wrongDstStore, wrongDstCas, wrongDstRefs, ownershipResolver: resolver);
        wrongDstRep.RegisterHistoricalBoundary(threadId, gen, wrongBoundary);
        var prefixChunk = await srcStore.ReadChunkAsync(threadId, gen, 0, maxBytes: (int)boundary.ByteEnd, upToByteEnd: boundary.ByteEnd);
        var wrongPrefixRes = await wrongDstRep.PutChunkAsync(
            new JournalChunkFrame(currentOwnership, gen, 0, prefixChunk.Bytes, prefixChunk.ChunkDigest),
            isHistoricalRecovery: true,
            CancellationToken.None);
        Assert.False(wrongPrefixRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, wrongPrefixRes.Error.Code);
        Assert.Null(await wrongDstRefs.GetReferenceAsync(threadId, gen));
        Assert.True(badSuffix.Reference.ByteEnd > boundary.ByteEnd);
    }

    [Fact]
    public async Task RegitcH7_ExplicitBoundBeyondCommittedRef_IsRejectedBeforeReadingOrResolvingDigest()
    {
        var sandbox = Peer("sandbox-h7", "0000000000000001");
        var anchor = Peer("anchor-h7", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-h7");
        var (otherStore, _, _) = CreateNodeStorage("other-h7");

        var threadId = new ThreadId("thread-h7");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);

        var committed = await srcStore.AppendAsync(threadId, gen, epoch, """{"state":"committed"}""");

        // Append a valid complete frame to a separate journal and splice it onto disk WITHOUT committing its ref,
        // simulating a crash between file flush and reference commit.
        await otherStore.AppendAsync(threadId, gen, epoch, """{"state":"committed"}""");
        var orphanAppend = await otherStore.AppendAsync(threadId, gen, epoch, """{"state":"uncommitted-orphan"}""");
        var orphanChunk = await otherStore.ReadChunkAsync(
            threadId,
            gen,
            committed.Reference.ByteEnd,
            maxBytes: 4096,
            upToByteEnd: orphanAppend.Reference.ByteEnd);
        var journalPath = srcStore.GetJournalPath(threadId, gen);
        await using (var fs = new FileStream(journalPath, FileMode.Append, FileAccess.Write, FileShare.None))
        {
            await fs.WriteAsync(orphanChunk.Bytes);
            fs.Flush(flushToDisk: true);
        }

        var transport = new BlockedSendTransport(
            sandbox,
            anchor,
            new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously),
            new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs);

        var res = await srcRep.ReplicateThreadAsync(
            ownership,
            gen,
            transport,
            upToByteEnd: orphanAppend.Reference.ByteEnd,
            ct: CancellationToken.None);

        Assert.False(res.IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, res.Error.Code);
        Assert.Contains("exceeds committed reference", res.Error.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task RegitcH8_CorruptExistingCasBlob_IsDetectedAndAtomicallyReplaced()
    {
        var sandbox = Peer("sandbox-h8", "0000000000000001");
        var anchor = Peer("anchor-h8", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-h8");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-h8");

        var payload = Encoding.UTF8.GetBytes("authoritative-clean-attachment-payload-bytes");
        StagedAttachment staged;
        using (var ms = new MemoryStream(payload))
            staged = await srcCas.StageAsync(ms);
        using (var ms = new MemoryStream(payload))
            await dstCas.StageAsync(ms);

        // Truncate/corrupt the destination CAS file in place.
        var dstPath = dstCas.GetObjectPath(staged.Digest);
        await File.WriteAllBytesAsync(dstPath, Encoding.UTF8.GetBytes("truncated!"));

        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs);

        // HasAttachment must detect corruption and return false.
        Assert.False(dstRep.HasAttachment(staged.Digest));

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);
        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));
        try
        {
            var ownership = new ThreadOwnership(new ThreadId("thread-h8"), sandbox.PeerId, new OwnerEpoch(1));
            var manifest = new AttachmentManifest(ownership, new JournalGeneration(1), staged.ByteLength, staged.Digest);

            var repRes = await srcRep.ReplicateAttachmentAsync(manifest, txS);
            Assert.True(repRes.IsSuccess);
            Assert.False(repRes.Value.SkippedAlreadyPresent);

            Assert.True(dstRep.HasAttachment(staged.Digest));
            var integrity = await dstCas.VerifyIntegrityAsync(staged.Digest);
            Assert.True(integrity.IsValid);
            Assert.Equal(payload, await File.ReadAllBytesAsync(dstPath));
            Assert.Empty(Directory.GetFiles(Path.GetDirectoryName(dstPath)!, "*.tmp"));
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task RegitcH9_CancelledSendOnOneFrameWindow_DoesNotStallChannel_AndUnregistersWaiters()
    {
        var peerA = Peer("peer-h9-a", "0000000000000001");
        var peerB = Peer("peer-h9-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var innerDialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);

        using var cancelFirst = new CancellationTokenSource();
        var opts = new PeerTransportOptions
        {
            AutoReconnect = false,
            MaxPendingFramesPerStream = 1
        };

        await using var txA = new LogicalPeerTransport(peerA, peerB, innerDialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (rawClient, server) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        var cancellingClient = new CancellationCheckingChannel(rawClient, frame =>
        {
            // Cancel caller's token right before the admitted frame reaches the wire.
            if (frame.Kind == PeerWireFrameKind.Data && frame.Seq == 1)
                cancelFirst.Cancel();
        });

        Assert.True(await txA.AttachChannelAsync(cancellingClient));
        Assert.True(await txB.AttachChannelAsync(server));

        // Send seq 1 while cancelling its caller token mid-send: the admitted frame MUST still
        // transmit using the channel lifetime token so the 1-frame window does NOT stall.
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "msg-1"), cancelFirst.Token);
        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Rpc) == 1 && txA.PendingFrameCount(PeerStream.Rpc) == 0);
        Assert.True(txA.HasActiveConnection);

        // Seq 2 must flow cleanly on the same open channel.
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "msg-2"), CancellationToken.None);
        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Rpc) == 2 && txA.PendingFrameCount(PeerStream.Rpc) == 0);

        // Verify cancelled window-space waiter is removed cleanly when window is full.
        network.Faults.DropPredicate = (_, _, f) => f.Kind == PeerWireFrameKind.Ack;
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "fill-window"), CancellationToken.None);
        Assert.Equal(1, txA.PendingFrameCount(PeerStream.Rpc));

        using var waiterCts = new CancellationTokenSource(TimeSpan.FromMilliseconds(50));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Rpc, "cancelled-waiter"), waiterCts.Token).AsTask());

        network.Faults.DropPredicate = null;
        await txA.InvalidateTransportAsync("clear", reconnect: false);
        var (client2, server2) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 2);
        Assert.True(await txA.AttachChannelAsync(client2));
        Assert.True(await txB.AttachChannelAsync(server2));
        await WaitUntilAsync(() => txA.PendingFrameCount(PeerStream.Rpc) == 0);
        Assert.Equal(3, txA.LastAckedSeq(PeerStream.Rpc));
    }

    [Fact]
    public async Task RegitcH10_CloseAsync_CancelsStalledHelloHandshake_WithoutDeadlocking()
    {
        var peerA = Peer("peer-h10-a", "0000000000000001");
        var peerB = Peer("peer-h10-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var opts = new PeerTransportOptions
        {
            AutoReconnect = false,
            HandshakeTimeout = TimeSpan.FromSeconds(30)
        };
        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);

        var (rawClient, rawServer) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        var helloEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var helloCancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var stalledClient = new StalledHelloChannel(rawClient, helloEntered, helloCancelled);

        var attachTask = txA.AttachChannelAsync(stalledClient).AsTask();
        await helloEntered.Task.WaitAsync(TimeSpan.FromSeconds(3));

        // CloseAsync must cancel the stalled Hello and complete immediately without deadlocking on _lifecycleGate.
        await txA.CloseAsync("shutdown").AsTask().WaitAsync(TimeSpan.FromSeconds(3));
        await helloCancelled.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.False(await attachTask.WaitAsync(TimeSpan.FromSeconds(3)));
        Assert.False(txA.HasActiveConnection);

        await rawServer.DisposeAsync();
    }

    [Fact]
    public async Task RegitcH11_ReconnectDisplacedReceiveLoop_NeverDeliversDuplicates()
    {
        var peerA = Peer("peer-h11-a", "0000000000000001");
        var peerB = Peer("peer-h11-b", "0000000000000002");

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(peerA);
        var dialerB = network.RegisterNode(peerB);
        var opts = new PeerTransportOptions
        {
            AutoReconnect = false,
            InboundQueueCapacity = 1
        };

        await using var txA = new LogicalPeerTransport(peerA, peerB, dialerA, options: opts);
        await using var txB = new LogicalPeerTransport(peerB, peerA, dialerB, options: opts);

        var (c1, s1) = network.CreateChannelPair(peerA, peerB, connectionGeneration: 1);
        Assert.True(await txA.AttachChannelAsync(c1));
        Assert.True(await txB.AttachChannelAsync(s1));

        var stableKey = RequestId.New();
        // Fill receiver's 1-slot queue with frame 1.
        await txA.SendAsync(MakeEnvelope(peerA, 1, PeerStream.Oplog, "one", stableKey), CancellationToken.None);
        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Oplog) == 1);

        // Repeatedly replace channels while retransmitting and reading concurrently; each message must arrive once.
        for (int gen = 2; gen <= 6; gen++)
        {
            var (cn, sn) = network.CreateChannelPair(peerA, peerB, connectionGeneration: gen);
            await Task.WhenAll(
                txB.AttachChannelAsync(sn).AsTask(),
                txA.AttachChannelAsync(cn).AsTask());
        }

        // Send a second distinct frame on gen 6.
        var key2 = RequestId.New();
        await txA.SendAsync(MakeEnvelope(peerA, 6, PeerStream.Oplog, "two", key2), CancellationToken.None);

        var received = new List<RequestId>();
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var reader = txB.ReceiveStreamAsync(PeerStream.Oplog, cts.Token).GetAsyncEnumerator();
        Assert.True(await reader.MoveNextAsync());
        received.Add(reader.Current.DedupeKey);
        Assert.True(await reader.MoveNextAsync());
        received.Add(reader.Current.DedupeKey);

        Assert.Equal([stableKey, key2], received);
        await WaitUntilAsync(() => txA.LastAckedSeq(PeerStream.Oplog) == 2);
        Assert.Equal(2, txB.Snapshot.ReceivedFrames);
    }

    [Fact]
    public async Task RegitcM3_SingleOversizedValidFrameAbove256KiB_ReplicatesCleanly()
    {
        var sandbox = Peer("sandbox-m3", "0000000000000001");
        var anchor = Peer("anchor-m3", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-m3");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-m3");

        var threadId = new ThreadId("thread-m3");
        var gen = new JournalGeneration(1);
        var epoch = new OwnerEpoch(1);
        var ownership = new ThreadOwnership(threadId, sandbox.PeerId, epoch);

        var largeText = new string('L', 300 * 1024);
        await srcStore.AppendAsync(threadId, gen, epoch, $$"""{"blob":"{{largeText}}"}""");

        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);
        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var repOpts = new JournalReplicationOptions { MaxChunkBytes = JournalReplicationOptions.DefaultMaxChunkBytes };
        var resolver = new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [threadId] = ownership });
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, repOpts);
        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, repOpts, ownershipResolver: resolver);

        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));
        try
        {
            var res = await srcRep.ReplicateThreadAsync(ownership, gen, txS);
            Assert.True(res.IsSuccess);
            Assert.Equal(1, res.Value.ChunksSent);
            Assert.Equal(await srcRefs.GetReferenceAsync(threadId, gen), await dstRefs.GetReferenceAsync(threadId, gen));
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    [Fact]
    public async Task RegitcM4_EmptyEvacuation_ChecksRemoteAnchorReachability()
    {
        var sandbox = Peer("sandbox-m4", "0000000000000001");
        var anchor = Peer("anchor-m4", "0000000000000002");

        var (srcStore, srcCas, srcRefs) = CreateNodeStorage("src-m4");
        var (dstStore, dstCas, dstRefs) = CreateNodeStorage("dst-m4");

        var emptyThreadManifest = new EvacuationManifest(
            SandboxId: new SandboxId("sbx-m4"),
            ExternalId: new SandboxExternalId("sbxm4"),
            SandboxGeneration: new JournalGeneration(1),
            OwnerEpoch: new OwnerEpoch(1),
            Threads: [],
            ScratchDirectories: [],
            RetainedArtifactDigests: [],
            UserApprovedExclusions: [],
            ManifestDigest: Sha256Digest.Compute("evac-empty-m4"),
            CreatedAtUtc: DateTimeOffset.UtcNow);

        var repOpts = new JournalReplicationOptions { RequestTimeout = TimeSpan.FromMilliseconds(100) };
        var srcRep = new JournalAttachmentReplicator(sandbox.PeerId, srcStore, srcCas, srcRefs, repOpts);

        // 1. Unreachable anchor -> AnchorReachable MUST be false.
        var unreachableTx = new BlockedSendTransport(
            sandbox,
            anchor,
            new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously),
            new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously));
        var unreachableRes = await srcRep.FlushAllForEvacuationAsync(sandbox.PeerId, emptyThreadManifest, unreachableTx, new AuthorityTerm(1));
        Assert.False(unreachableRes.EvacuationAck.AnchorReachable);
        Assert.False(unreachableRes.EvacuationAck.AllTransfersCertain);
        Assert.False(unreachableRes.IsComplete);

        // 2. Reachable anchor -> AnchorReachable is true after lightweight RPC.
        var network = new InMemoryPeerWireNetwork();
        var dialerS = network.RegisterNode(sandbox);
        var dialerA = network.RegisterNode(anchor);
        var opts = new PeerTransportOptions { AutoReconnect = false };
        await using var txS = new LogicalPeerTransport(sandbox, anchor, dialerS, options: opts);
        await using var txA = new LogicalPeerTransport(anchor, sandbox, dialerA, options: opts);
        var (client, server) = network.CreateChannelPair(sandbox, anchor, connectionGeneration: 1);
        Assert.True(await txS.AttachChannelAsync(client));
        Assert.True(await txA.AttachChannelAsync(server));

        var dstRep = new JournalAttachmentReplicator(anchor.PeerId, dstStore, dstCas, dstRefs, repOpts);
        using var pumpCts = new CancellationTokenSource();
        var pumpS = Task.Run(() => srcRep.RunPumpAsync(txS, pumpCts.Token));
        var pumpA = Task.Run(() => dstRep.RunPumpAsync(txA, pumpCts.Token));
        try
        {
            var reachableRes = await srcRep.FlushAllForEvacuationAsync(sandbox.PeerId, emptyThreadManifest, txS, new AuthorityTerm(1));
            Assert.True(reachableRes.EvacuationAck.AnchorReachable);
            Assert.True(reachableRes.EvacuationAck.AllTransfersCertain);
            Assert.True(reachableRes.IsComplete);
        }
        finally
        {
            await pumpCts.CancelAsync();
            await Task.WhenAll(IgnoreCancel(pumpS), IgnoreCancel(pumpA));
        }
    }

    private sealed class BlockedSendTransport(
        PeerIncarnation local,
        PeerIncarnation remote,
        TaskCompletionSource sendEntered,
        TaskCompletionSource sendCancelled) : IPeerTransport
    {
        public PeerIncarnation Local => local;
        public PeerIncarnation Remote => remote;
        public long ConnectionGeneration => 1;
        public long LastAckedSeq(PeerStream stream) => 0;

        public async ValueTask SendAsync(PeerEnvelope envelope, CancellationToken ct)
        {
            sendEntered.TrySetResult();
            try
            {
                await Task.Delay(Timeout.Infinite, ct);
            }
            catch (OperationCanceledException)
            {
                sendCancelled.TrySetResult();
                throw;
            }
        }

        public async IAsyncEnumerable<PeerEnvelope> ReceiveAsync(
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            await Task.Delay(Timeout.Infinite, ct);
            yield break;
        }

        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private sealed class FlippingOwnershipResolver(
        ThreadOwnership initial,
        ThreadOwnership afterFlip,
        int flipAfterCall) : IAuthoritativeThreadOwnershipResolver
    {
        private int _calls;

        public ValueTask<ThreadOwnership?> GetAuthoritativeOwnershipAsync(ThreadId threadId, CancellationToken ct = default)
        {
            int n = Interlocked.Increment(ref _calls);
            return ValueTask.FromResult<ThreadOwnership?>(n <= flipAfterCall ? initial : afterFlip);
        }
    }

    private sealed class StalledHelloChannel(
        IPeerWireChannel inner,
        TaskCompletionSource helloEntered,
        TaskCompletionSource helloCancelled) : IPeerWireChannel
    {
        public PeerIncarnation Local => inner.Local;
        public PeerIncarnation Remote => inner.Remote;
        public long ConnectionGeneration => inner.ConnectionGeneration;
        public bool IsInitiator => inner.IsInitiator;
        public bool IsClosed => inner.IsClosed;

        public async ValueTask SendFrameAsync(PeerWireFrame frame, CancellationToken ct)
        {
            if (frame.Kind == PeerWireFrameKind.Hello)
            {
                helloEntered.TrySetResult();
                try
                {
                    await Task.Delay(Timeout.Infinite, ct);
                }
                catch (OperationCanceledException)
                {
                    helloCancelled.TrySetResult();
                    throw;
                }
            }

            await inner.SendFrameAsync(frame, ct);
        }

        public IAsyncEnumerable<PeerWireFrame> ReadFramesAsync(CancellationToken ct) => inner.ReadFramesAsync(ct);
        public ValueTask CloseAsync(string? reason = null, CancellationToken ct = default) => inner.CloseAsync(reason, ct);
        public ValueTask DisposeAsync() => inner.DisposeAsync();
    }

    private sealed class StubOwnershipResolver(IReadOnlyDictionary<ThreadId, ThreadOwnership> records)
        : IAuthoritativeThreadOwnershipResolver
    {
        public ValueTask<ThreadOwnership?> GetAuthoritativeOwnershipAsync(ThreadId threadId, CancellationToken ct = default) =>
            ValueTask.FromResult(records.TryGetValue(threadId, out var ownership) ? ownership : null);
    }

    private sealed class CancellationCheckingDialer(IPeerWireDialer inner, Func<IPeerWireChannel, IPeerWireChannel> wrap)
        : IPeerWireDialer
    {
        public async ValueTask<IPeerWireChannel> DialAsync(
            PeerIncarnation local,
            PeerId remotePeerId,
            long connectionGeneration,
            CancellationToken ct)
        {
            var channel = await inner.DialAsync(local, remotePeerId, connectionGeneration, ct);
            return wrap(channel);
        }
    }

    private sealed class CancellationCheckingChannel(IPeerWireChannel inner, Action<PeerWireFrame> onSend,
        bool failDispose = false, Func<CancellationToken, Task>? beforeClose = null)
        : IPeerWireChannel
    {
        public PeerIncarnation Local => inner.Local;
        public PeerIncarnation Remote => inner.Remote;
        public long ConnectionGeneration => inner.ConnectionGeneration;
        public bool IsInitiator => inner.IsInitiator;
        public bool IsClosed => inner.IsClosed;

        public ValueTask SendFrameAsync(PeerWireFrame frame, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            onSend(frame);
            return inner.SendFrameAsync(frame, ct);
        }

        public IAsyncEnumerable<PeerWireFrame> ReadFramesAsync(CancellationToken ct) => inner.ReadFramesAsync(ct);
        public async ValueTask CloseAsync(string? reason = null, CancellationToken ct = default)
        {
            if (beforeClose is not null)
                await beforeClose(ct);
            await inner.CloseAsync(reason, ct);
        }
        public async ValueTask DisposeAsync()
        {
            await inner.DisposeAsync();
            if (failDispose)
                throw new IOException("Displaced channel disposal failed.");
        }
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
