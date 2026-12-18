using System.Data.Common;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Writers;
using Noe.Mesh.Crdt;
using Noe.Mesh.Oplog;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Mesh;

public sealed class OplogSnapshotTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-oplog-");
    private readonly FakeTimeProvider _time = new();
    private readonly PeerIncarnationTracker _peers = new();
    private readonly PeerIncarnation _anchor;
    private readonly PeerIncarnation _laptop;

    public OplogSnapshotTests()
    {
        _anchor = _peers.Mint(new("anchor")).Origin;
        _laptop = _peers.Mint(new("laptop")).Origin;
    }

    public void Dispose() => _root.Delete(recursive: true);

    private MainSqliteWriterActor Writer() => new(Path.Combine(_root.FullName, "noe.db"), new CommitNotifier());

    private static OplogEntry Entry(PeerIncarnation origin, long seq, OplogMutation? mutation = null, long? ms = null) =>
        new(new(origin, seq), new(ms ?? seq, 0, origin.PeerId.Value), "project", "one", mutation ?? new AddToSet($"tag-{seq}"));

    private static SetField Title(string text) => new("title", JsonSerializer.SerializeToElement(text));

    [Fact]
    public async Task AppendFencesIncarnationsGapsAndEquivocationAndRollsBackTheWholeBatch()
    {
        await using var writer = Writer();
        var store = new SqliteOplogStore(writer, _laptop, _peers);
        var first = Entry(_anchor, 1) with { Ownership = new(new("thread"), _anchor.PeerId, new(3)) };
        Assert.Equal(NoeErrorCode.Conflict, (await store.AppendAsync(Entry(_anchor, 2))).Error?.Code);
        Assert.Equal(1, (await store.AppendAsync(first)).Value.ContiguousSeq);
        Assert.Equal(1, (await store.AppendAsync(first)).Value.ContiguousSeq);
        var different = first with { Mutation = new AddToSet("different") };
        var error = await Assert.ThrowsAsync<OplogEquivocationException>(async () =>
            await store.ApplyAsync(_anchor, [Entry(_anchor, 2), different]));
        Assert.Equal(first.Dot, error.Dot);
        Assert.Equal(first, Assert.Single((await store.ReadPageAsync(new(_anchor, 0), 10)).Entries));
        Assert.Equal(1, store.Cursors.GetVersionVector().Contiguous(_anchor));
        Assert.Equal(NoeErrorCode.ValidationFailed, (await store.ApplyAsync(_anchor, [Entry(_laptop, 1)])).Error?.Code);

        var restored = _peers.Mint(_anchor.PeerId).Origin;
        Assert.Equal(NoeErrorCode.StaleEpoch, (await store.AppendAsync(Entry(_anchor, 2))).Error?.Code);
        Assert.Equal(1, (await store.AppendAsync(Entry(restored, 1))).Value.ContiguousSeq);
        Assert.Equal(2, (await store.GetCursorsAsync()).Count);
    }

    [Fact]
    public async Task GapSurvivesReopenAndDrainsInSequenceOnlyAfterMissingDotArrives()
    {
        var projection = new Projection();
        await using (var writer = Writer())
        {
            var store = new SqliteOplogStore(writer, _laptop, _peers, _time, projection);
            Assert.Null(store.Cursors.GetSyncAge(_anchor.PeerId));
            var result = await store.ApplyAsync(_anchor, [Entry(_anchor, 1), Entry(_anchor, 2), Entry(_anchor, 4)]);
            Assert.Equal(2, result.Value.ContiguousSeq);
            Assert.Equal([1L, 2L], projection.Replayed.Select(d => d.Seq));
            Assert.Empty((await store.ReadPageAsync(new(_anchor, 2), 5)).Entries);
            Assert.False(store.Cursors.GetVersionVector().Contains(new(_anchor, 4)));
            _time.Advance(TimeSpan.FromDays(21));
            await store.ApplyAsync(_anchor, [Entry(_anchor, 4)]);
            Assert.Equal(TimeSpan.FromDays(21), store.Cursors.GetSyncAge(_anchor.PeerId));
        }
        await using (var writer = Writer())
        {
            var store = new SqliteOplogStore(writer, _laptop, _peers, _time, projection);
            await store.InitializeAsync();
            Assert.Equal(2, store.Cursors.GetVersionVector().Contiguous(_anchor));
            Assert.Equal(TimeSpan.FromDays(21), store.Cursors.GetSyncAge(_anchor.PeerId));
            Assert.Equal(4, (await store.ApplyAsync(_anchor, [Entry(_anchor, 3)])).Value.ContiguousSeq);
            Assert.Equal([1L, 2L, 3L, 4L], projection.Replayed.Select(d => d.Seq));
            Assert.Equal(TimeSpan.Zero, store.Cursors.GetSyncAge(_anchor.PeerId));
            Assert.Equal([3L, 4L], (await store.ReadPageAsync(new(_anchor, 2), 5)).Entries.Select(d => d.Dot.Seq));
        }
        await using var reopened = Writer();
        var persisted = new SqliteOplogStore(reopened, _laptop, _peers);
        Assert.Equal(new PeerCursor(_anchor, 4), Assert.Single(await persisted.GetCursorsAsync()));
    }

    [Fact]
    public async Task QuarantinedClockBlocksFollowingEntriesUntilSafeRetry()
    {
        await using var writer = Writer();
        var store = new SqliteOplogStore(writer, _laptop, _peers, _time);
        var future = Entry(_anchor, 1, ms: _time.GetUtcNow().AddMinutes(6).ToUnixTimeMilliseconds());
        var result = await store.ApplyAsync(_anchor, [future, Entry(_anchor, 2)]);
        Assert.Equal(NoeErrorCode.ClockSkewQuarantined, result.Error?.Code);
        Assert.Empty((await store.ReadPageAsync(new(_anchor, 0), 3)).Entries);
        _time.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal(2, (await store.ApplyAsync(_anchor, [future])).Value.ContiguousSeq);
    }

    [Fact]
    public async Task CompactionPrunesOnlyCoveredUnleasedRowsAndRequiresLatestSnapshotBelowTheFloor()
    {
        await using var writer = Writer();
        var store = new SqliteOplogStore(writer, _laptop, _peers, _time);
        var generations = new SnapshotGenerationManager(store);
        await store.ApplyAsync(_anchor, [Entry(_anchor, 1), Entry(_anchor, 2), Entry(_anchor, 4)]);
        var body = "snapshot"u8.ToArray();
        var first = await generations.CreateSnapshotGenerationAsync(body, Sha256Digest.Compute(body));
        Assert.Equal(new PeerCursor(_anchor, 2), Assert.Single(first.Watermarks));
        await store.ApplyAsync(_anchor, [Entry(_anchor, 3)]);
        var second = await generations.CreateSnapshotGenerationAsync(body, Sha256Digest.Compute(body));
        Assert.Equal(2, second.Generation);
        Assert.Equal(new PeerCursor(_anchor, 4), Assert.Single(second.Watermarks));
        await using var lease = await generations.AcquireSyncLeaseAsync(new(_anchor, 1), 2, TimeSpan.FromMinutes(5));
        Assert.Equal(1, await generations.CompactBelowWatermarkAsync(first.SnapshotId));
        Assert.Equal(2, (await generations.GetCompactionWatermarkAsync()).Contiguous(_anchor));
        Assert.Equal(2, Assert.Single((await lease.ReadPageAsync(1, 5)).Entries).Dot.Seq);
        var stale = await store.ReadPageAsync(new(_anchor, 0), 5);
        Assert.Empty(stale.Entries);
        Assert.Equal(second.SnapshotId, stale.RequiredSnapshot?.SnapshotId);
        Assert.Equal([3L, 4L], (await store.ReadPageAsync(new(_anchor, 2), 5)).Entries.Select(e => e.Dot.Seq));
        _time.Advance(TimeSpan.FromMinutes(5));
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await lease.ReadPageAsync(1, 5));
        Assert.Equal(1, await generations.CompactBelowWatermarkAsync(first.SnapshotId));
        Assert.Equal(2, await generations.CompactBelowWatermarkAsync(second.SnapshotId));
        Assert.Equal(0, await generations.CompactBelowWatermarkAsync(first.SnapshotId));
        Assert.Equal(4, (await generations.GetCompactionWatermarkAsync()).Contiguous(_anchor));
        await store.AppendAsync(Entry(_anchor, 1));
        await Assert.ThrowsAsync<OplogEquivocationException>(async () =>
            await store.AppendAsync(Entry(_anchor, 1, new AddToSet("other"))));
        Assert.Equal(0, await generations.CompactBelowWatermarkAsync(second.SnapshotId));
    }

    [Fact]
    public async Task OlderSnapshotCannotPruneEditsMissingFromTheImageServedToStalePeers()
    {
        await using var writer = Writer();
        var projection = new Projection();
        var store = new SqliteOplogStore(writer, _laptop, _peers, _time, projection);
        var generations = new SnapshotGenerationManager(store);
        var localEdit = Entry(_laptop, 1);
        await store.AppendAsync(localEdit);
        var older = await generations.CreateSnapshotGenerationAsync(
            (unit, _) => ValueTask.FromResult<ReadOnlyMemory<byte>>(Projection.Bytes(unit)));
        var installer = new SnapshotInstaller(store, projection, projection);
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(new State(new(), null), NoeJsonConventions.Options);
        var newer = new OplogSnapshotMeta(SnapshotId.New(), 2, Sha256Digest.Compute(body), []);
        Assert.True((await installer.InstallAsync(newer, new MemoryStream(body))).IsSuccess);
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await generations.CompactBelowWatermarkAsync(older.SnapshotId));
        Assert.Equal(localEdit, Assert.Single((await store.ReadPageAsync(new(_laptop, 0), 1)).Entries));

        var merged = await generations.CreateSnapshotGenerationAsync(
            (unit, _) => ValueTask.FromResult<ReadOnlyMemory<byte>>(Projection.Bytes(unit)));
        Assert.Equal(1, await generations.CompactBelowWatermarkAsync(older.SnapshotId));
        Assert.Equal(merged.SnapshotId, (await store.ReadPageAsync(new(_laptop, 0), 1)).RequiredSnapshot?.SnapshotId);
    }

    [Fact]
    public async Task CorruptSnapshotCannotAdvanceTheCompactionFloor()
    {
        await using var writer = Writer();
        var store = new SqliteOplogStore(writer, _laptop, _peers, _time);
        var generations = new SnapshotGenerationManager(store);
        await store.AppendAsync(Entry(_anchor, 1));
        byte[] body = "image"u8.ToArray();
        var meta = await generations.CreateSnapshotGenerationAsync(body, Sha256Digest.Compute(body));
        await writer.ExecuteAsync((unit, _) =>
        {
            using var command = Sql(unit, "UPDATE oplog_snapshot_bodies SET body = X'00'");
            return ValueTask.FromResult(command.ExecuteNonQuery());
        });
        await Assert.ThrowsAsync<InvalidDataException>(async () =>
            await generations.CompactBelowWatermarkAsync(meta.SnapshotId));
        Assert.Empty((await generations.GetCompactionWatermarkAsync()).VersionVector);
        Assert.Single((await store.ReadPageAsync(new(_anchor, 0), 1)).Entries);
    }

    [Fact]
    public async Task OfflineLaptopInstallsVerifiedBaseAndRebasesOnlyUncoveredEditsInHlcOrder()
    {
        var anchorState = new Projection();
        await using var anchor = new InMemoryOplogStore(_anchor, _peers, _time, anchorState);
        var generations = new SnapshotGenerationManager(anchor);
        var shared = Entry(_laptop, 1, new AddToSet("shared"));
        await anchor.ApplyAsync(_laptop, [shared]);
        await anchor.ApplyAsync(_anchor, [
            Entry(_anchor, 1, new AddToSet("anchor-only")),
            Entry(_anchor, 2, Title("online"), 80),
            Entry(_anchor, 3, new RemoveFromSet("shared", [shared.Dot]))]);
        var snapshot = await generations.CreateSnapshotGenerationAsync(
            (unit, _) => ValueTask.FromResult<ReadOnlyMemory<byte>>(Projection.Bytes(unit)));
        await generations.CompactBelowWatermarkAsync(snapshot.SnapshotId);
        var page = await anchor.ReadPageAsync(new(_anchor, 0), 500);
        Assert.NotNull(page.RequiredSnapshot);

        await using var writer = Writer();
        var laptopState = new Projection();
        var laptop = new SqliteOplogStore(writer, _laptop, _peers, _time, laptopState);
        await laptop.AppendAsync(shared);
        _time.Advance(TimeSpan.FromDays(21));
        var edit = Entry(_laptop, 2, Title("offline"), 120);
        var tag = Entry(_laptop, 3, new AddToSet("local"), 100);
        await laptop.AppendAsync(edit);
        await laptop.AppendAsync(tag);
        var pending = Entry(_anchor, 4, new AddToSet("previously-buffered"), 130);
        await laptop.ApplyAsync(_anchor, [pending]);
        laptopState.Replayed.Clear();

        IOplogSnapshotSync sync = new SnapshotInstaller(laptop, laptopState, laptopState);
        using var tampered = new MemoryStream("tampered"u8.ToArray());
        var rejected = await sync.InstallAsync(page.RequiredSnapshot, tampered, default);
        Assert.Equal(NoeErrorCode.ValidationFailed, rejected.Error?.Code);
        Assert.Null(await sync.GetLatestAsync(default));
        Assert.Equal(0, laptopState.Installs);
        Assert.True((await Projection.ReadAsync(writer)).Tags.Contains("shared"));

        using var content = await generations.OpenReadAsync(snapshot.SnapshotId);
        var installed = await sync.InstallAsync(page.RequiredSnapshot, content, default);
        Assert.True(installed.IsSuccess);
        Assert.Empty(installed.Value.RebaseConflicts);
        Assert.Equal([tag.Dot, edit.Dot, pending.Dot], laptopState.Replayed);
        var state = await Projection.ReadAsync(writer);
        Assert.True(state.Tags.Contains("anchor-only"));
        Assert.True(state.Tags.Contains("local"));
        Assert.True(state.Tags.Contains("previously-buffered"));
        Assert.False(state.Tags.Contains("shared"));
        Assert.False(state.Tags.Merge(DottedOrSet<string>.Addition("shared", shared.Dot)).Contains("shared"));
        Assert.Equal("offline", state.Title?.Value);
        Assert.Equal(edit.Hlc, state.Title?.Timestamp);
        Assert.Equal(3, laptop.Cursors.GetVersionVector().Contiguous(_laptop));
        Assert.Equal(4, laptop.Cursors.GetVersionVector().Contiguous(_anchor));
        Assert.Equal([2L, 3L], (await laptop.ReadPageAsync(new(_laptop, 1), 5)).Entries.Select(e => e.Dot.Seq));
        Assert.Equal(snapshot.SnapshotId, (await laptop.ReadPageAsync(new(_anchor, 0), 5)).RequiredSnapshot?.SnapshotId);

        using var retry = await sync.OpenReadAsync(snapshot.SnapshotId, default);
        var stale = await sync.InstallAsync(snapshot with { SnapshotId = SnapshotId.New() }, retry, default);
        Assert.Equal(NoeErrorCode.StaleEpoch, stale.Error?.Code);
        Assert.Equal(1, laptopState.Installs);
    }

    [Fact]
    public async Task FailedReplayRollsBackProjectionGenerationCursorAndCompactionThenConflictsAreRecorded()
    {
        await using var writer = Writer();
        var projection = new Projection();
        var store = new SqliteOplogStore(writer, _laptop, _peers, _time, projection);
        var local = Entry(_laptop, 1, new AddToSet("local"));
        await store.AppendAsync(local);
        var installer = new SnapshotInstaller(store, projection, projection);
        var generations = new SnapshotGenerationManager(store);
        byte[] body = JsonSerializer.SerializeToUtf8Bytes(new State(new DottedOrSet<string>().Add("remote", _anchor), null),
            NoeJsonConventions.Options);
        var snapshot = new OplogSnapshotMeta(SnapshotId.New(), 7, Sha256Digest.Compute(body), [new(_anchor, 1)]);
        projection.ThrowOnReplay = true;
        await Assert.ThrowsAsync<IOException>(async () => await installer.InstallAsync(snapshot, new MemoryStream(body)));
        Assert.Null(await installer.GetLatestAsync());
        Assert.Equal(0, store.Cursors.GetVersionVector().Contiguous(_anchor));
        Assert.Empty((await generations.GetCompactionWatermarkAsync()).VersionVector);
        var afterFailure = await Projection.ReadAsync(writer);
        Assert.True(afterFailure.Tags.Contains("local"));
        Assert.False(afterFailure.Tags.Contains("remote"));

        projection.ThrowOnReplay = false;
        projection.Conflict = true;
        var result = await installer.InstallAsync(snapshot, new MemoryStream(body));
        Assert.Equal(local.Dot, Assert.Single(result.Value.RebaseConflicts));
        Assert.True((await Projection.ReadAsync(writer)).Tags.Contains("remote"));
        Assert.Equal(1L, await writer.ExecuteAsync((unit, _) =>
        {
            using var command = Sql(unit, "SELECT count(*) FROM oplog_rebase_conflicts WHERE generation = 7 AND seq = 1");
            return ValueTask.FromResult((long)command.ExecuteScalar()!);
        }));
        var regressing = new OplogSnapshotMeta(SnapshotId.New(), 8, snapshot.Digest, []);
        var rejected = await installer.InstallAsync(regressing, new MemoryStream(body));
        Assert.Equal(NoeErrorCode.Conflict, rejected.Error?.Code);
        Assert.Equal(7, (await installer.GetLatestAsync())?.Generation);
    }

    [Fact]
    public void TombstoneStabilityRequiresAllActiveObserversAndGapFreeAcknowledgements()
    {
        var removal = new OplogDot(_anchor, 3);
        Dictionary<PeerIncarnation, CausalContext> acks = new() { [_anchor] = new([new(_anchor, 3)], []) };
        Assert.False(PeerCursorTracker.IsCausallyStable(removal, [_anchor, _laptop], acks));
        acks[_laptop] = new([new(_anchor, 1)], [removal]);
        _time.Advance(TimeSpan.FromDays(365));
        Assert.False(PeerCursorTracker.IsCausallyStable(removal, [_anchor, _laptop], acks));
        acks[_laptop] = acks[_laptop].Merge(new([], [new(_anchor, 2)]));
        Assert.True(PeerCursorTracker.IsCausallyStable(removal, [_anchor, _laptop], acks));
    }

    [Fact]
    public async Task ServiceRegistrationSharesWriterStoreAndCursorTracker()
    {
        var projection = new Projection();
        var services = new ServiceCollection().AddNoeSqliteWriters(_root.FullName)
            .AddSingleton(_peers).AddSingleton<ISnapshotStateApplier>(projection)
            .AddSingleton<IOplogDeltaReplayer>(projection).AddNoeMeshOplog(_laptop);
        await using var provider = services.BuildServiceProvider();
        var store = provider.GetRequiredService<IOplogStore>();
        await store.ApplyAsync(_anchor, [Entry(_anchor, 1)], default);
        Assert.Equal(1, provider.GetRequiredService<PeerCursorTracker>().GetVersionVector().Contiguous(_anchor));
        Assert.Same(provider.GetRequiredService<SnapshotInstaller>(), provider.GetRequiredService<IOplogSnapshotSync>());
    }

    [Fact]
    public async Task RdurM7_PeerAcceptsRemoteGenerationOneSnapshotCoveringMissingCompactedHistoryAfterLocalGenerationOne()
    {
        var anchorState = new Projection();
        await using var anchor = new InMemoryOplogStore(_anchor, _peers, _time, anchorState);
        var anchorGenerations = new SnapshotGenerationManager(anchor);
        await anchor.ApplyAsync(_laptop, [Entry(_laptop, 1, new AddToSet("shared"))]);
        await anchor.ApplyAsync(_anchor, [Entry(_anchor, 1, new AddToSet("from-a-1")), Entry(_anchor, 2, new AddToSet("from-a-2"))]);
        var remoteSnap = await anchorGenerations.CreateSnapshotGenerationAsync(
            (unit, _) => ValueTask.FromResult<ReadOnlyMemory<byte>>(Projection.Bytes(unit)));
        Assert.Equal(1, remoteSnap.Generation);
        await anchorGenerations.CompactBelowWatermarkAsync(remoteSnap.SnapshotId);

        await using var writer = Writer();
        var laptopState = new Projection();
        var laptop = new SqliteOplogStore(writer, _laptop, _peers, _time, laptopState);
        var laptopGenerations = new SnapshotGenerationManager(laptop);
        await laptop.AppendAsync(Entry(_laptop, 1, new AddToSet("shared")));
        var localSnap = await laptopGenerations.CreateSnapshotGenerationAsync(
            (unit, _) => ValueTask.FromResult<ReadOnlyMemory<byte>>(Projection.Bytes(unit)));
        Assert.Equal(1, localSnap.Generation);
        await laptopGenerations.CompactBelowWatermarkAsync(localSnap.SnapshotId);

        var installer = new SnapshotInstaller(laptop, laptopState, laptopState);
        using var content = await anchorGenerations.OpenReadAsync(remoteSnap.SnapshotId);
        var installed = await installer.InstallAsync(remoteSnap, content, default);
        Assert.True(installed.IsSuccess);
        Assert.Equal(2, (await installer.GetLatestAsync())?.Generation);
        Assert.Equal(2, laptop.Cursors.GetVersionVector().Contiguous(_anchor));
        Assert.True((await Projection.ReadAsync(writer)).Tags.Contains("from-a-2"));

        // Reinstalling the same remote snapshot or a non-advancing snapshot with the same generation is still rejected.
        using var duplicateContent = await anchorGenerations.OpenReadAsync(remoteSnap.SnapshotId);
        Assert.Equal(NoeErrorCode.StaleEpoch, (await installer.InstallAsync(remoteSnap, duplicateContent, default)).Error?.Code);
        using var nonAdvancing = await anchorGenerations.OpenReadAsync(remoteSnap.SnapshotId);
        Assert.Equal(NoeErrorCode.StaleEpoch,
            (await installer.InstallAsync(remoteSnap with { SnapshotId = SnapshotId.New() }, nonAdvancing, default)).Error?.Code);
    }

    private static DbCommand Sql(IWriteUnit unit, string sql)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        return command;
    }

    private sealed record State(DottedOrSet<string> Tags, LwwRegister<string>? Title);

    // Store the test projection on the real writer transaction so a failed install exercises D04 rollback.
    private sealed class Projection : ISnapshotStateApplier, IOplogDeltaReplayer
    {
        public List<OplogDot> Replayed { get; } = [];
        public int Installs { get; private set; }
        public bool ThrowOnReplay { get; set; }
        public bool Conflict { get; set; }

        public static byte[] Bytes(IWriteUnit unit)
        {
            using var read = Sql(unit, """
                CREATE TABLE IF NOT EXISTS test_projection(id INTEGER PRIMARY KEY, body BLOB NOT NULL);
                SELECT body FROM test_projection WHERE id = 1;
                """);
            return (byte[]?)read.ExecuteScalar() ??
                JsonSerializer.SerializeToUtf8Bytes(new State(new(), null), NoeJsonConventions.Options);
        }

        private static State Read(IWriteUnit unit) =>
            JsonSerializer.Deserialize<State>(Bytes(unit), NoeJsonConventions.Options)!;

        public static ValueTask<State> ReadAsync(ISqliteWriteExecutor writer) =>
            writer.ExecuteAsync((unit, _) => ValueTask.FromResult(Read(unit)));

        private static void Write(IWriteUnit unit, byte[] body)
        {
            using var write = Sql(unit, "INSERT OR REPLACE INTO test_projection(id, body) VALUES (1, $body)");
            var parameter = write.CreateParameter();
            parameter.ParameterName = "$body";
            parameter.Value = body;
            write.Parameters.Add(parameter);
            write.ExecuteNonQuery();
        }

        public ValueTask ApplyAsync(IWriteUnit unit, ReadOnlyMemory<byte> statePayload, CancellationToken ct)
        {
            Installs++;
            Write(unit, statePayload.ToArray());
            return ValueTask.CompletedTask;
        }

        public ValueTask<bool> ReplayAsync(IWriteUnit unit, OplogEntry entry, CancellationToken ct)
        {
            if (ThrowOnReplay)
                throw new IOException("Injected replay failure.");
            if (Conflict)
                return ValueTask.FromResult(false);
            Replayed.Add(entry.Dot);
            var state = Read(unit);
            var updated = entry.Mutation switch
            {
                AddToSet add => state with { Tags = state.Tags.Merge(DottedOrSet<string>.Addition(add.Member, entry.Dot)) },
                RemoveFromSet remove => state with { Tags = state.Tags.Merge(DottedOrSet<string>.Removal([.. remove.ObservedAdds])) },
                SetField set => state with { Title = MergeTitle(state.Title, set, entry) },
                _ => throw new NotSupportedException()
            };
            Write(unit, JsonSerializer.SerializeToUtf8Bytes(updated, NoeJsonConventions.Options));
            return ValueTask.FromResult(true);
        }

        private static LwwRegister<string> MergeTitle(LwwRegister<string>? current, SetField set, OplogEntry entry)
        {
            var update = new LwwRegister<string>(set.Value.GetString()!, entry.Hlc, entry.Dot.Origin);
            return current?.Merge(update) ?? update;
        }
    }
}
