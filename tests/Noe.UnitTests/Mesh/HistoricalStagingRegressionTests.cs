using System.Reflection;
using Microsoft.Extensions.Time.Testing;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Mesh.Replication;
using Noe.Primitives;

namespace Noe.UnitTests.Mesh;

public sealed partial class PeerTransportAndReplicationTests
{
    [Theory]
    [InlineData(1, 2048, "cancel")]
    [InlineData(2, 1024, "invalid")]
    [InlineData(2, 1024, "expire")]
    [InlineData(1, 2048, "replace")]
    public async Task HistoricalStaging_BudgetsAndReleasesAbandonedTransfers(int concurrent, int aggregate, string cleanup)
    {
        var (source, _, _) = CreateNodeStorage("budget-source");
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var frame = await ReadFrameAsync(source);
        var other = Owner with { ThreadId = new ThreadId("second") };
        var second = frame with { Ownership = other };
        var (store, cas, refs) = CreateNodeStorage("budget-replica");
        var clock = new FakeTimeProvider();
        var options = new JournalReplicationOptions
        {
            MaxConcurrentHistoricalTransfers = concurrent,
            MaxHistoricalTransferBytes = 1024,
            MaxHistoricalStagedBytes = aggregate,
            HistoricalStagingTtl = TimeSpan.FromMinutes(1)
        };
        var replica = new JournalAttachmentReplicator(Replica, store, cas, refs, options, clock,
            new StubOwnershipResolver(new Dictionary<ThreadId, ThreadOwnership> { [Owner.ThreadId] = Owner, [other.ThreadId] = other }));
        var boundary = new CommittedHistoricalBoundary(1024, JournalFrame.GenesisPrevSha256, Owner.OwnerEpoch);
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation, boundary with { ByteEnd = 1025 });
        Assert.Equal(NoeErrorCode.BudgetExceeded, (await replica.PutChunkAsync(frame, true)).Error?.Code);
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation, boundary);
        replica.RegisterHistoricalBoundary(other.ThreadId, Generation, boundary);
        Assert.Equal(NoeErrorCode.Conflict, (await replica.PutChunkAsync(frame, true)).Error?.Code);
        Assert.Equal(NoeErrorCode.BudgetExceeded, (await replica.PutChunkAsync(second, true)).Error?.Code);

        switch (cleanup)
        {
            case "cancel":
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
                    replica.PutChunkAsync(frame, true, new CancellationToken(canceled: true)).AsTask());
                break;
            case "invalid":
                var invalid = frame with { Bytes = ReadOnlyMemory<byte>.Empty };
                Assert.Equal(NoeErrorCode.ValidationFailed, (await replica.PutChunkAsync(invalid, true)).Error?.Code);
                break;
            case "expire":
                clock.Advance(options.HistoricalStagingTtl);
                replica.RegisterHistoricalBoundary(other.ThreadId, Generation, boundary);
                Assert.Equal(NoeErrorCode.ValidationFailed, (await replica.PutChunkAsync(frame, true)).Error?.Code);
                break;
            case "replace":
                replica.RegisterExpectedGeneration(Owner.ThreadId, Generation.Next());
                replica.RegisterExpectedGeneration(Owner.ThreadId, Generation);
                Assert.Equal(NoeErrorCode.ValidationFailed, (await replica.PutChunkAsync(frame, true)).Error?.Code);
                break;
        }

        Assert.Equal(NoeErrorCode.Conflict, (await replica.PutChunkAsync(second, true)).Error?.Code);
        Assert.Null(await refs.GetReferenceAsync(Owner.ThreadId, Generation));
        Assert.Null(await refs.GetReferenceAsync(other.ThreadId, Generation));
    }

    [Fact]
    public async Task UnknownThreads_ShareBoundedGatesAndSupersededPinsAreRetired()
    {
        var (source, _, _) = CreateNodeStorage("gates-source");
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var frame = await ReadFrameAsync(source);
        var (store, cas, refs) = CreateNodeStorage("gates-replica");
        var replica = new JournalAttachmentReplicator(Replica, store, cas, refs, ownershipResolver: Resolver);
        var getGate = typeof(JournalAttachmentReplicator).GetMethod("GetThreadGate", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var gates = new HashSet<object>();
        for (int i = 0; i < 2048; i++)
        {
            var unknown = Owner with { ThreadId = new ThreadId($"unknown-{i}") };
            Assert.Equal(NoeErrorCode.AuthorityUnavailable,
                (await replica.PutChunkAsync(frame with { Ownership = unknown }, CancellationToken.None)).Error?.Code);
            gates.Add(getGate.Invoke(replica, [unknown.ThreadId])!);
        }
        Assert.InRange(gates.Count, 1, 256);

        var pin = new CommittedHistoricalBoundary(1024, JournalFrame.GenesisPrevSha256, Owner.OwnerEpoch);
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation, pin);
        replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation.Next(), pin);
        Assert.Equal(NoeErrorCode.ValidationFailed, (await replica.PutChunkAsync(frame, true)).Error?.Code);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task IncomingFrame_RejectsOver16MiBEvenWhenStorageAllowsIt(bool historical)
    {
        const int cap = JournalStorageOptions.DefaultMaxFrameLineBytes;
        var storage = new JournalStorageOptions { DataDirectory = _tempRoot, MaxFrameLineBytes = cap * 2 };
        var refs = new InMemoryJournalReferenceStore();
        var store = new ThreadJournalStore(storage, refs);
        var replica = new JournalAttachmentReplicator(Replica, store, new AttachmentCasStore(storage), refs,
            new JournalReplicationOptions { MaxChunkBytes = cap * 2 }, ownershipResolver: Resolver);
        byte[] oversized = new byte[cap + 1];
        oversized[^1] = (byte)'\n';
        var frame = new JournalChunkFrame(Owner, Generation, 0, oversized, Sha256Digest.Compute(oversized));
        if (historical)
            replica.RegisterHistoricalBoundary(Owner.ThreadId, Generation,
                new CommittedHistoricalBoundary(oversized.Length + 1, frame.FrameDigest, Owner.OwnerEpoch));
        var result = await replica.PutChunkAsync(frame, historical);
        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, result.Error.Code);
        Assert.Contains("16 MiB", result.Error.Message);
        Assert.False(File.Exists(store.GetJournalPath(Owner.ThreadId, Generation)));
    }
}
