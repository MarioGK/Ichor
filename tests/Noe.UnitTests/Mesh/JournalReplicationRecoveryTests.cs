using System.Reflection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Mesh.Replication;
using Noe.Primitives;

namespace Noe.UnitTests.Mesh;

public sealed partial class PeerTransportAndReplicationTests
{
    // Run real request and response envelopes synchronously around a controlled reply boundary.
    private sealed class ReplyTransport(PeerIncarnation local, PeerIncarnation remote) : IPeerTransport
    {
        public PeerIncarnation Local => local;
        public PeerIncarnation Remote => remote;
        public long ConnectionGeneration => 1;
        public long LastAckedSeq(PeerStream stream) => 0;
        public Func<PeerEnvelope, CancellationToken, ValueTask> Send { get; set; } = null!;
        public ValueTask SendAsync(PeerEnvelope envelope, CancellationToken ct) => Send(envelope, ct);
        public IAsyncEnumerable<PeerEnvelope> ReceiveAsync(CancellationToken ct) => throw new NotSupportedException();
        public ValueTask DisposeAsync() => ValueTask.CompletedTask;
    }

    private static (ReplyTransport Outbound, ReplyTransport Inbound) ConnectReplicators(
        JournalAttachmentReplicator origin, JournalAttachmentReplicator replica)
    {
        var left = Peer(origin.LocalPeerId.Value, "0000000000000011");
        var right = Peer(replica.LocalPeerId.Value, "0000000000000022");
        var outbound = new ReplyTransport(left, right);
        var inbound = new ReplyTransport(right, left);
        outbound.Send = (request, ct) => replica.HandleEnvelopeAsync(request, inbound, ct);
        inbound.Send = (reply, ct) => origin.HandleEnvelopeAsync(reply, outbound, ct);
        return (outbound, inbound);
    }

    [Theory]
    [InlineData("current")]
    [InlineData("frozen")]
    [InlineData("transfer")]
    [InlineData("epoch")]
    [InlineData("generation")]
    [InlineData("append")]
    public async Task EmptyEvacuation_RechecksLocalSqliteOwnershipAndTipAfterQuery(string change)
    {
        var storage = new JournalStorageOptions { DataDirectory = _tempRoot };
        await using var writer = new MainSqliteWriterActor(Path.Combine(_tempRoot, "empty.db"), new CommitNotifier());
        var refs = new SqliteJournalReferenceStore(writer);
        await refs.EnsureSchemaAsync();
        await ExecuteProjectionSqlAsync(writer, OwnerSchema);
        var store = new ThreadJournalStore(storage, refs);
        using var origin = new JournalAttachmentReplicator(Owner.OwnerPeerId, store, new AttachmentCasStore(storage),
            refs, ownershipResolver: Resolver, journalWriter: writer);
        var (destination, cas, remoteRefs) = CreateNodeStorage("empty-remote");
        using var replica = new JournalAttachmentReplicator(Replica, destination, cas, remoteRefs, ownershipResolver: Resolver);
        var (outbound, inbound) = ConnectReplicators(origin, replica);
        var reply = inbound.Send;
        inbound.Send = async (envelope, ct) =>
        {
            switch (change)
            {
                case "frozen":
                    await ExecuteProjectionSqlAsync(writer, "UPDATE thread_owners SET frozen = 1");
                    break;
                case "transfer":
                    await ExecuteProjectionSqlAsync(writer, "INSERT INTO thread_transfers VALUES ('move', 'mesh-thread', 'destination_prepared')");
                    break;
                case "epoch":
                    await ExecuteProjectionSqlAsync(writer, "UPDATE thread_owners SET owner_epoch = 3");
                    break;
                case "generation":
                    origin.RegisterExpectedGeneration(Owner.ThreadId, Generation.Next());
                    break;
                case "append":
                    await store.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1", ct: ct);
                    break;
            }
            await reply(envelope, ct);
        };
        var thread = new EvacuationThreadEntry(Owner.ThreadId, new ProjectId("project"), false,
            Generation, 0, JournalFrame.GenesisPrevSha256, [], [], false);
        var manifest = new EvacuationManifest(new SandboxId("sandbox"), new SandboxExternalId("sandbox"), Generation,
            Owner.OwnerEpoch, [thread], [], [], [], Sha256Digest.Compute("manifest"), DateTimeOffset.UtcNow);
        var result = await origin.FlushAllForEvacuationAsync(Owner.OwnerPeerId, manifest, outbound);
        Assert.Equal(change == "current", result.IsComplete);
        if (change == "current")
        {
            Assert.Equal(0, Assert.Single(result.ThreadAcks).ByteLength);
            return;
        }

        Assert.Empty(result.ThreadAcks);
        Assert.Equal(change is "append" or "generation" ? NoeErrorCode.Conflict : NoeErrorCode.StaleEpoch,
            result.ThreadErrors[Owner.ThreadId].Code);
    }

    [Fact]
    public async Task MalformedMarker_RejectsOnlyAffectedJournalAndKeepsPumpAlive()
    {
        var other = Owner with { ThreadId = new ThreadId("healthy") };
        var (source, sourceCas, sourceRefs) = CreateNodeStorage("pump-source");
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var healthy = await source.AppendAsync(other.ThreadId, Generation, other.OwnerEpoch, "2");
        var (destination, cas, refs) = CreateNodeStorage("pump-destination");
        string marker = destination.GetJournalPath(Owner.ThreadId, Generation) + ".pending";
        Directory.CreateDirectory(Path.GetDirectoryName(marker)!);
        await File.WriteAllTextAsync(marker, "broken");
        using var origin = new JournalAttachmentReplicator(Owner.OwnerPeerId, source, sourceCas, sourceRefs);
        using var replica = new JournalAttachmentReplicator(Replica, destination, cas, refs, ownershipResolver:
            new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [Owner.ThreadId] = Owner, [other.ThreadId] = other }));
        var (network, sender, receiver) = CreateTransports();
        await using var disposeSender = sender;
        await using var disposeReceiver = receiver;
        var (client, server) = network.CreateChannelPair(sender.Local, receiver.Local, 1);
        Assert.True(await sender.AttachChannelAsync(client));
        Assert.True(await receiver.AttachChannelAsync(server));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var pumps = Task.WhenAll(origin.RunPumpAsync(sender, stop.Token), replica.RunPumpAsync(receiver, stop.Token));
        try
        {
            var bad = await origin.ReplicateThreadAsync(Owner, Generation, sender, ct: stop.Token);
            Assert.Equal(NoeErrorCode.ValidationFailed, bad.Error?.Code);
            Assert.Equal("broken", await File.ReadAllTextAsync(marker, stop.Token));
            Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation, stop.Token));
            Assert.True((await origin.ReplicateThreadAsync(other, Generation, sender, ct: stop.Token)).IsSuccess);
            Assert.Equal(healthy.Reference, await refs.GetReferenceAsync(other.ThreadId, Generation, stop.Token));
        }
        finally
        {
            await stop.CancelAsync();
            await IgnoreCancel(pumps);
        }
    }

    [Theory]
    [InlineData("cancel")]
    [InlineData("fail")]
    [InlineData("superseded")]
    public async Task FailedProgressReply_ReleasesOnlyItsOwnStagingReservation(string failure)
    {
        var (source, sourceCas, sourceRefs) = CreateNodeStorage("progress-source");
        var first = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var last = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "2");
        var prefix = await ReadFrameAsync(source, end: first.Reference.ByteEnd);
        var tail = await ReadFrameAsync(source, first.Reference.ByteEnd);
        var (destination, cas, refs) = CreateNodeStorage("progress-destination");
        var options = new JournalReplicationOptions { MaxChunkBytes = prefix.Bytes.Length, MaxConcurrentHistoricalTransfers = 1 };
        using var origin = new JournalAttachmentReplicator(Owner.OwnerPeerId, source, sourceCas, sourceRefs, options);
        var other = Owner with { ThreadId = new ThreadId("other") };
        using var replica = new JournalAttachmentReplicator(Replica, destination, cas, refs, options, ownershipResolver:
            new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [Owner.ThreadId] = Owner, [other.ThreadId] = other }));
        var boundary = new CommittedHistoricalBoundary(last.Reference.ByteEnd, last.Reference.Sha256, Owner.OwnerEpoch);
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation, boundary);
        replica.RegisterHistoricalBoundary(other.ThreadId, Generation, boundary);
        var (outbound, inbound) = ConnectReplicators(origin, replica);
        var send = inbound.Send;
        int replies = 0;
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        inbound.Send = async (reply, ct) =>
        {
            if (++replies == 1)
            {
                await send(reply, ct);
                return;
            }
            Assert.Equal(NoeErrorCode.BudgetExceeded, (await replica.PutChunkAsync(prefix with { Ownership = other }, true, ct)).Error?.Code);
            if (failure == "superseded")
                Assert.Equal(NoeErrorCode.Conflict, (await replica.PutChunkAsync(prefix, true, ct)).Error?.Code);
            if (failure == "cancel")
            {
                await stop.CancelAsync();
                ct.ThrowIfCancellationRequested();
            }
            throw new IOException("Progress reply failed");
        };
        var request = origin.ReplicateThreadAsync(Owner, Generation, outbound, ct: stop.Token, historicalBoundary: boundary).AsTask();
        if (failure == "cancel")
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
        else
            Assert.Equal(NoeErrorCode.AuthorityUnavailable, (await request).Error?.Code);
        Assert.Equal(2, replies);
        if (failure == "superseded")
            Assert.True((await replica.PutChunkAsync(tail, true)).IsSuccess);
        else
            Assert.Equal(NoeErrorCode.Conflict, (await replica.PutChunkAsync(prefix with { Ownership = other }, true)).Error?.Code);
    }

    [Fact]
    public async Task IdleStaging_ExpiresWithoutTrafficAndDisposesTimerOnShutdown()
    {
        var (source, _, _) = CreateNodeStorage("idle-source");
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var prefix = await ReadFrameAsync(source);
        var (store, cas, refs) = CreateNodeStorage("idle-destination");
        var clock = new FakeTimeProvider();
        var options = new JournalReplicationOptions { HistoricalStagingTtl = TimeSpan.FromSeconds(2) };
        using var replica = new JournalAttachmentReplicator(Replica, store, cas, refs, options, clock, Resolver);
        var history = typeof(JournalAttachmentReplicator).GetField("_history", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(replica)!;
        object? Field(string name) => history.GetType().GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(history);
        var boundary = new CommittedHistoricalBoundary(1024, JournalFrame.GenesisPrevSha256, Owner.OwnerEpoch);
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation, boundary);
        Assert.Equal(NoeErrorCode.Conflict, (await replica.PutChunkAsync(prefix, true)).Error?.Code);
        var timer = Assert.IsAssignableFrom<ITimer>(Field("_timer"));
        clock.Advance(TimeSpan.FromSeconds(1));
        replica.RegisterHistoricalBoundary(new ThreadId("later"), Generation, boundary);
        Assert.Same(timer, Field("_timer"));
        Assert.Equal(1024L, Field("_reserved"));
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(0L, Field("_reserved"));
        Assert.Same(timer, Field("_timer"));
        clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Null(Field("_timer"));
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation, boundary);
        Assert.Equal(NoeErrorCode.Conflict, (await replica.PutChunkAsync(prefix, true)).Error?.Code);
        replica.Dispose();
        Assert.Null(Field("_timer"));
        Assert.Equal(0L, Field("_reserved"));
    }
}
