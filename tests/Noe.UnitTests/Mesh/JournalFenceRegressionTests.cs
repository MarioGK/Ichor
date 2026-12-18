using System.Globalization;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Mesh.Replication;
using Noe.Primitives;

namespace Noe.UnitTests.Mesh;

public sealed partial class PeerTransportAndReplicationTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FirstQuarantine_MustSyncDirectoryBeforeTruncatingJournal(bool denyDirectoryRead)
    {
        var (store, _, _) = CreateNodeStorage("first-quarantine");
        var tip = await store.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var path = store.GetJournalPath(Owner.ThreadId, Generation);
        var quarantine = store.GetQuarantinePath(Owner.ThreadId, Generation);
        Assert.False(File.Exists(quarantine));
        const string torn = "torn frame";
        await File.AppendAllTextAsync(path, torn);
        if (denyDirectoryRead)
        {
            if (!OperatingSystem.IsLinux() || Environment.UserName == "root")
                return;

            // Creating a named file needs write and search. Opening the directory to fsync needs read.
            string directory = Path.GetDirectoryName(path)!;
            var mode = File.GetUnixFileMode(directory);
            var original = await File.ReadAllBytesAsync(path);
            try
            {
                File.SetUnixFileMode(directory, UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                await Assert.ThrowsAsync<IOException>(() => store.RecoverAsync(Owner.ThreadId, Generation).AsTask());
            }
            finally
            {
                File.SetUnixFileMode(directory, mode);
            }
            Assert.Equal(original, await File.ReadAllBytesAsync(path));
        }
        else
        {
            var recovered = await store.RecoverAsync(Owner.ThreadId, Generation);
            Assert.Equal(quarantine, recovered.QuarantinePath);
            Assert.Equal(tip.Reference.ByteEnd, new FileInfo(path).Length);
        }
        Assert.Equal(torn, await File.ReadAllTextAsync(quarantine));
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    public async Task PendingAppend_OnlyDurableBytesSurviveRecovery(bool committed, bool partial)
    {
        var (source, _, _) = CreateNodeStorage("pending-source");
        var first = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var batch = await source.AppendBatchAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, [new("2"), new("3")]);
        var tail = await ReadFrameAsync(source, first.Reference.ByteEnd);
        var storage = new JournalStorageOptions { DataDirectory = Path.Combine(_tempRoot, "pending") };
        string database = Path.Combine(_tempRoot, "pending.db");
        byte[] marker = [];
        string path;
        await using (var writer = new MainSqliteWriterActor(database, new CommitNotifier()))
        {
            var refs = new SqliteJournalReferenceStore(writer);
            await refs.EnsureSchemaAsync();
            var store = new ThreadJournalStore(storage, refs);
            path = store.GetJournalPath(Owner.ThreadId, Generation);
            await store.AppendVerifiedFramesAsync(await ReadFrameAsync(source, end: first.Reference.ByteEnd));

            async ValueTask<bool> Commit(IReadOnlyList<JournalFrameReference> rows, CancellationToken ct)
            {
                marker = await File.ReadAllBytesAsync(path + ".pending", ct);
                var fields = System.Text.Encoding.ASCII.GetString(marker).Split('\n');
                Assert.Equal(first.Reference.ByteEnd.ToString(CultureInfo.InvariantCulture), fields[0]);
                Assert.Equal(Owner.ThreadId.Value, fields[1]);
                Assert.Equal(Generation.Value.ToString(CultureInfo.InvariantCulture), fields[2]);
                Assert.True(Guid.TryParseExact(fields[3], "N", out _));
                if (!OperatingSystem.IsWindows())
                    Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path + ".pending"));
                if (committed)
                    await refs.CommitFramesAsync(Owner.ThreadId, Generation, rows, ct);
                return committed;
            }

            var append = store.AppendVerifiedFramesAsync(Owner.ThreadId, Generation, tail.Offset, tail.Bytes,
                tail.FrameDigest, Owner.OwnerEpoch, Owner.OwnerEpoch, Commit, CancellationToken.None);
            if (committed)
                await append;
            else
                await Assert.ThrowsAsync<JournalVerificationException>(() => append.AsTask());
            Assert.False(File.Exists(path + ".pending"));
            Assert.False(File.Exists(path + ".pending.tmp"));
        }

        // Recreate the crash image using the actual pre-commit marker. The partial batch
        // ends on a perfectly valid line, which ordinary orphan recovery would adopt.
        await File.WriteAllBytesAsync(path + ".pending", marker);
        if (!committed)
        {
            using var file = new FileStream(path, FileMode.Append);
            int count = partial ? (int)(batch.Frames[0].ByteEnd - tail.Offset) : tail.Bytes.Length;
            file.Write(tail.Bytes.Span[..count]);
            file.Flush(flushToDisk: true);
        }
        await using var reopened = new MainSqliteWriterActor(database, new CommitNotifier());
        var restarted = new ThreadJournalStore(storage, new SqliteJournalReferenceStore(reopened));
        var report = await restarted.RecoverAsync(Owner.ThreadId, Generation);
        Assert.Empty(report.OrphanedValid);
        Assert.Equal(committed ? batch.Reference : first.Reference, report.FinalReference);
        Assert.Equal(report.FinalReference!.ByteEnd, new FileInfo(path).Length);
        Assert.False(File.Exists(path + ".pending"));
        await restarted.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "4");
        Assert.False(File.Exists(path + ".pending"));
    }

    [Fact]
    public void JournalLocks_AreBoundedAndCaseAliasesUseTheSameStripe()
    {
        var (store, _, _) = CreateNodeStorage("stripes");
        var getLock = typeof(ThreadJournalStore).GetMethod("GetLock",
            System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic)!;
        object Stripe(string thread) => getLock.Invoke(null, [store.GetJournalPath(new ThreadId(thread), Generation)])!;
        Assert.Same(Stripe("Alpha"), Stripe("alpha"));
        var stripes = Enumerable.Range(0, 2048).Select(i => Stripe($"unknown-{i}")).ToHashSet();
        Assert.InRange(stripes.Count, 2, 512);
    }

    [Fact]
    public async Task PendingAppend_ConcurrentStoreWaitsForCommitBeforeRecovery()
    {
        var (source, _, _) = CreateNodeStorage("concurrent-source");
        var tip = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var frame = await ReadFrameAsync(source);
        var storage = new JournalStorageOptions { DataDirectory = Path.Combine(_tempRoot, "new-data") };
        await using var writer = new MainSqliteWriterActor(Path.Combine(_tempRoot, "concurrent.db"), new CommitNotifier());
        var refs = new SqliteJournalReferenceStore(writer);
        await refs.EnsureSchemaAsync();
        var first = new ThreadJournalStore(storage, refs);
        var second = new ThreadJournalStore(storage, new SqliteJournalReferenceStore(writer));
        var atFence = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        async ValueTask<bool> Commit(IReadOnlyList<JournalFrameReference> rows, CancellationToken ct)
        {
            atFence.SetResult();
            await resume.Task.WaitAsync(ct);
            await refs.CommitFramesAsync(Owner.ThreadId, Generation, rows, ct);
            return true;
        }

        var append = first.AppendVerifiedFramesAsync(Owner.ThreadId, Generation, 0, frame.Bytes, frame.FrameDigest,
            Owner.OwnerEpoch, Owner.OwnerEpoch, Commit, timeout.Token).AsTask();
        await atFence.Task.WaitAsync(timeout.Token);
        var recover = second.RecoverAsync(Owner.ThreadId, Generation, ct: timeout.Token).AsTask();
        Assert.False(recover.IsCompleted);
        resume.SetResult();
        Assert.Equal(tip.Reference, (await append).Reference);
        Assert.Equal(tip.Reference, (await recover).FinalReference);
        Assert.Equal(tip.Reference.ByteEnd, new FileInfo(second.GetJournalPath(Owner.ThreadId, Generation)).Length);
    }

    [Theory]
    [InlineData("legacy")]
    [InlineData("case")]
    [InlineData("generation")]
    [InlineData("nonce")]
    public async Task PendingAppend_RejectsAmbiguousIdentityWithoutTouchingBytes(string mismatch)
    {
        var (store, _, _) = CreateNodeStorage("identity");
        await store.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var path = store.GetJournalPath(Owner.ThreadId, Generation);
        var before = await File.ReadAllBytesAsync(path);
        string thread = mismatch == "case" ? Owner.ThreadId.Value.ToUpperInvariant() : Owner.ThreadId.Value;
        var gen = mismatch == "generation" ? Generation.Next() : Generation;
        string nonce = mismatch == "nonce" ? "invalid" : Guid.NewGuid().ToString("N");
        string marker = mismatch == "legacy" ? "0" : FormattableString.Invariant($"0\n{thread}\n{gen.Value}\n{nonce}");
        await File.WriteAllTextAsync(path + ".pending", marker);
        var restart = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = Path.Combine(_tempRoot, "identity") },
            new InMemoryJournalReferenceStore());
        await Assert.ThrowsAsync<InvalidDataException>(() => restart.RecoverAsync(Owner.ThreadId, Generation).AsTask());
        Assert.Equal(before, await File.ReadAllBytesAsync(path));
        Assert.Equal(marker, await File.ReadAllTextAsync(path + ".pending"));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task PendingAppend_RechecksReferenceAndAttemptImmediatelyBeforeTruncation(bool changeTip)
    {
        var (store, _, _) = CreateNodeStorage("recheck");
        var tip = await store.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        string path = store.GetJournalPath(Owner.ThreadId, Generation);
        string Marker() => FormattableString.Invariant($"0\n{Owner.ThreadId.Value}\n{Generation.Value}\n{Guid.NewGuid():N}");
        await File.WriteAllTextAsync(path + ".pending", Marker());
        var restart = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = Path.Combine(_tempRoot, "recheck") },
            new ChangedTipStore(() =>
            {
                if (changeTip)
                    return tip.Reference;
                File.WriteAllText(path + ".pending", Marker());
                return null;
            }));
        var failure = await Record.ExceptionAsync(() => restart.RecoverAsync(Owner.ThreadId, Generation).AsTask());
        Assert.IsType(changeTip ? typeof(InvalidOperationException) : typeof(InvalidDataException), failure);
        Assert.Equal(tip.Reference.ByteEnd, new FileInfo(path).Length);
        Assert.True(File.Exists(path + ".pending"));
    }

    private sealed class ChangedTipStore(Func<JournalReference?> onRecheck) : IJournalReferenceStore
    {
        private int _reads;
        public ValueTask<JournalReference?> GetReferenceAsync(ThreadId threadId, JournalGeneration generation,
            CancellationToken ct = default) => ValueTask.FromResult(++_reads == 1 ? null : onRecheck());

        public ValueTask CommitReferenceAsync(ThreadId threadId, JournalGeneration generation, long seq,
            long byteEnd, Sha256Digest sha256, CancellationToken ct = default) => throw new NotSupportedException();
    }

    [Fact]
    public async Task PendingAppend_UnpublishedTempDoesNotPreventOrdinaryOrphanRecovery()
    {
        var (store, _, _) = CreateNodeStorage("local");
        var tip = await store.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var path = store.GetJournalPath(Owner.ThreadId, Generation);
        await File.WriteAllTextAsync(path + ".pending.tmp", "0");
        var restarted = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = Path.Combine(_tempRoot, "local") },
            new InMemoryJournalReferenceStore());
        var report = await restarted.RecoverAsync(Owner.ThreadId, Generation);
        Assert.True(report.OrphanedFramesAdopted);
        Assert.Equal(tip.Reference, report.FinalReference);
        Assert.False(File.Exists(path + ".pending.tmp"));
    }

    [Fact]
    public async Task JournalServices_ResolveWriterOnlyOnFirstOperation()
    {
        int calls = 0;
        var services = new ServiceCollection();
        services.AddSingleton<ISqliteWriteExecutor>(_ =>
        {
            calls++;
            return new MainSqliteWriterActor(Path.Combine(_tempRoot, "lazy.db"), new CommitNotifier());
        });
        services.AddNoeJournals(options => options.DataDirectory = _tempRoot);
        services.AddSqliteJournalReferenceStore();
        services.AddSingleton<IAuthoritativeThreadOwnershipResolver>(Resolver);
        services.AddNoeMeshTransportAndReplication(Peer(Replica.Value, "0000000000000022"));
        await using var provider = services.BuildServiceProvider();
        var refs = Assert.IsType<SqliteJournalReferenceStore>(provider.GetRequiredService<IJournalReferenceStore>());
        Assert.Equal(0, calls);
        var replicator = provider.GetRequiredService<JournalAttachmentReplicator>();
        Assert.Equal(0, calls);

        await refs.EnsureSchemaAsync();
        Assert.Equal(1, calls);
        var writer = provider.GetRequiredService<ISqliteWriteExecutor>();
        await ExecuteProjectionSqlAsync(writer, OwnerSchema);
        var (source, _, _) = CreateNodeStorage("lazy-source");
        var tip = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        Assert.True((await replicator.PutChunkAsync(await ReadFrameAsync(source), CancellationToken.None)).IsSuccess);
        Assert.Equal(tip.Reference, await replicator.GetCommittedReferenceAsync(Owner.ThreadId, Generation));
        Assert.Equal(1, calls);
    }

    private const string OwnerSchema = """
        CREATE TABLE thread_owners(thread_id TEXT, owner_peer_id TEXT, owner_epoch INTEGER,
            superseded_at_ms INTEGER, frozen INTEGER, transfer_id TEXT);
        INSERT INTO thread_owners VALUES ('mesh-thread', 'mesh-owner', 2, NULL, 0, NULL);
        CREATE TABLE thread_transfers(transfer_id TEXT, thread_id TEXT, state TEXT);
        """;

    private static ValueTask<int> ExecuteProjectionSqlAsync(ISqliteWriteExecutor writer, string sql) =>
        writer.ExecuteAsync(async (unit, ct) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = sql;
            return await cmd.ExecuteNonQueryAsync(ct);
        });

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task MissingSqliteProjection_RequiresExplicitOptOut(bool authoritative)
    {
        var (source, _, _) = CreateNodeStorage("missing-source");
        await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        await using var writer = new MainSqliteWriterActor(Path.Combine(_tempRoot, "missing.db"), new CommitNotifier());
        var refs = new SqliteJournalReferenceStore(writer);
        await refs.EnsureSchemaAsync();
        var options = new JournalStorageOptions { DataDirectory = _tempRoot };
        var store = new ThreadJournalStore(options, refs);
        var replica = new JournalAttachmentReplicator(Replica, store, new AttachmentCasStore(options), refs,
            new JournalReplicationOptions { RequireAuthoritativeOwnership = authoritative },
            ownershipResolver: Resolver, journalWriter: writer);

        var result = await replica.PutChunkAsync(await ReadFrameAsync(source), CancellationToken.None);
        Assert.Equal(!authoritative, result.IsSuccess);
        Assert.Equal(!authoritative, (await store.RecoverAsync(Owner.ThreadId, Generation)).FinalReference is not null);
    }

    [Theory]
    [InlineData("UPDATE thread_owners SET frozen = 1")]
    [InlineData("INSERT INTO thread_transfers VALUES ('move', 'mesh-thread', 'source_frozen')")]
    [InlineData("INSERT INTO thread_transfers VALUES ('move', 'mesh-thread', 'package_durable')")]
    [InlineData("INSERT INTO thread_transfers VALUES ('move', 'mesh-thread', 'destination_prepared')")]
    [InlineData("INSERT INTO thread_transfers VALUES ('move', 'mesh-thread', 'ownership_committed')")]
    [InlineData("UPDATE thread_owners SET transfer_id = 'move'")]
    public async Task FrozenSqliteOwner_CannotPublishUntilActivated(string freeze)
    {
        var (source, _, _) = CreateNodeStorage("frozen-source");
        var tip = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var frame = await ReadFrameAsync(source);
        await using var writer = new MainSqliteWriterActor(Path.Combine(_tempRoot, "frozen.db"), new CommitNotifier());
        var refs = new SqliteJournalReferenceStore(writer);
        await refs.EnsureSchemaAsync();
        var storage = new JournalStorageOptions { DataDirectory = _tempRoot };
        var store = new ThreadJournalStore(storage, refs);
        var replica = new JournalAttachmentReplicator(Replica, store, new AttachmentCasStore(storage), refs,
            ownershipResolver: Resolver, journalWriter: writer);
        await ExecuteProjectionSqlAsync(writer, OwnerSchema + freeze);
        var blocked = await replica.PutChunkAsync(frame, CancellationToken.None);
        Assert.False(blocked.IsSuccess);
        Assert.Equal(NoeErrorCode.StaleEpoch, blocked.Error.Code);
        Assert.Null((await store.RecoverAsync(Owner.ThreadId, Generation)).FinalReference);

        await ExecuteProjectionSqlAsync(writer, """
            DELETE FROM thread_transfers;
            INSERT INTO thread_transfers VALUES ('move', 'mesh-thread', 'destination_activated');
            UPDATE thread_owners SET frozen = 0, transfer_id = 'move';
            """);
        Assert.True((await replica.PutChunkAsync(frame, CancellationToken.None)).IsSuccess);
        Assert.Equal(tip.Reference, await replica.GetCommittedReferenceAsync(Owner.ThreadId, Generation));
    }

    [Fact]
    public async Task StaleResolver_CannotCertifyRetransmissionOrEqualLengthTip()
    {
        var (source, cas, sourceRefs) = CreateNodeStorage("tip-source");
        var tip = await source.AppendAsync(Owner.ThreadId, Generation, Owner.OwnerEpoch, "1");
        var frame = await ReadFrameAsync(source);
        var origin = new JournalAttachmentReplicator(Owner.OwnerPeerId, source, cas, sourceRefs);
        await using var writer = new MainSqliteWriterActor(Path.Combine(_tempRoot, "tip.db"), new CommitNotifier());
        var refs = new SqliteJournalReferenceStore(writer);
        await refs.EnsureSchemaAsync();
        await ExecuteProjectionSqlAsync(writer, OwnerSchema);
        var storage = new JournalStorageOptions { DataDirectory = _tempRoot };
        var replica = new JournalAttachmentReplicator(Replica, new ThreadJournalStore(storage, refs), new AttachmentCasStore(storage),
            refs, ownershipResolver: Resolver, journalWriter: writer);
        Assert.True((await replica.PutChunkAsync(frame, CancellationToken.None)).IsSuccess);
        Assert.True((await replica.PutChunkAsync(frame, CancellationToken.None)).IsSuccess);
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
            Assert.True((await origin.ReplicateThreadAsync(Owner, Generation, sender, ct: stop.Token)).Value.AlreadyUpToDate);
            await ExecuteProjectionSqlAsync(writer, "UPDATE thread_owners SET owner_epoch = 3");
            var retry = await replica.PutChunkAsync(frame, stop.Token);
            Assert.False(retry.IsSuccess);
            Assert.Equal(NoeErrorCode.StaleEpoch, retry.Error.Code);
            Assert.Null(await replica.GetCommittedReferenceAsync(Owner.ThreadId, Generation, stop.Token));
            var query = await origin.ReplicateThreadAsync(Owner, Generation, sender, ct: stop.Token);
            Assert.False(query.IsSuccess);
            Assert.Equal(NoeErrorCode.StaleEpoch, query.Error.Code);
            Assert.Equal(tip.Reference, await refs.GetReferenceAsync(Owner.ThreadId, Generation));
        }
        finally
        {
            await stop.CancelAsync();
            await IgnoreCancel(pumps);
        }
    }
}
