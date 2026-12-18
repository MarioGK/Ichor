using System.Data.Common;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Time.Testing;
using Noe.Data;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.UnitTests.Data;

/// <summary>
/// RDUR-B6: <see cref="SqliteJournalReferenceStore"/> on the migrated 10-column <c>journal_refs</c> (one row per frame, PK
/// <c>(thread_id, generation, seq)</c>, tip = highest <c>seq</c>). RDUR-H4: crash recovery flushes and adopts clean-tail orphans.
/// </summary>
public sealed class JournalReferenceStoreAlignmentTests : IAsyncLifetime
{
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 9, 30, 0, TimeSpan.Zero);

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-journal-refs-");
    private readonly FakeTimeProvider _time = new(Now);
    private readonly List<IAsyncDisposable> _writers = [];

    private string DataDir => Path.Combine(_root.FullName, "data");
    private string DbPath => Path.Combine(DataDir, "noe.db");

    public Task InitializeAsync() => Task.CompletedTask;

    public async Task DisposeAsync()
    {
        foreach (var writer in _writers)
            await writer.DisposeAsync();
        SqliteConnection.ClearAllPools();
        if (_root.Exists)
            _root.Delete(recursive: true);
    }

    [Fact]
    public async Task ThreadJournalStore_commits_one_row_per_frame_with_full_metadata_on_the_migrated_table()
    {
        var (refs, journals) = await CreateMigratedStoresAsync();
        string schemaBefore = SchemaOf(DbPath);
        await refs.EnsureSchemaAsync(); // a no-op on the migrated table
        Assert.Equal(schemaBefore, SchemaOf(DbPath));

        var threadId = ThreadId.New();
        var gen = new JournalGeneration(3);
        var epoch = new OwnerEpoch(7);

        var batch = await journals.AppendBatchAsync(threadId, gen, epoch,
        [
            new JournalFrameInput("""{"turn":1}""", "frame-a"),
            new JournalFrameInput("""{"turn":2}""", "frame-b"),
            new JournalFrameInput("""{"turn":3}""", "frame-c"),
        ]);
        _time.Advance(TimeSpan.FromSeconds(5));
        var single = await journals.AppendAsync(threadId, gen, epoch.Next(), """{"turn":4}""");

        var stored = batch.Frames.Concat(single.Frames).ToList();
        var rows = ReadRows(threadId, gen);
        Assert.Equal(4, rows.Count);
        for (int i = 0; i < stored.Count; i++)
        {
            var frame = stored[i];
            var row = rows[i];
            Assert.Equal(threadId.Value, row.ThreadId);
            Assert.Equal(gen.Value, row.Generation);
            Assert.Equal(frame.Frame.Seq, row.Seq);
            Assert.Equal(frame.Frame.FrameId, row.FrameId);
            Assert.Equal(frame.Frame.Epoch.Value, row.OwnerEpoch);
            Assert.Equal(frame.ByteEnd, row.ByteEnd);
            Assert.Equal(frame.LineDigest.Value, row.FrameSha256);
            Assert.Equal(frame.Frame.PrevSha256.Value, row.PrevSha256);
            Assert.False(row.RecoveredOrphan);
            Assert.Equal(i < 3 ? Now.ToUnixTimeMilliseconds() : Now.AddSeconds(5).ToUnixTimeMilliseconds(), row.CommittedAtMs);
        }

        Assert.Equal(["frame-a", "frame-b", "frame-c"], rows.Take(3).Select(r => r.FrameId));
        Assert.Equal(8L, rows[^1].OwnerEpoch);
        // The prev chain is stored: each frame's prev_sha256 is the previous frame's frame_sha256.
        for (int i = 1; i < rows.Count; i++)
            Assert.Equal(rows[i - 1].FrameSha256, rows[i].PrevSha256);

        // The tip is the highest seq, read through the writer and through a separate read connection.
        Assert.Equal(single.Reference, await refs.GetReferenceAsync(threadId, gen));
        var readOnly = new SqliteJournalReferenceStore(
            new NoWritesExecutor(),
            _ => ValueTask.FromResult<DbConnection>(new SqliteConnection($"Data Source={DbPath};Mode=ReadOnly;Pooling=False")));
        Assert.Equal(single.Reference, await readOnly.GetReferenceAsync(threadId, gen));
        Assert.Null(await readOnly.GetReferenceAsync(threadId, gen.Next()));
        Assert.Null(await refs.GetReferenceAsync(ThreadId.New(), gen));

        // Frames still read back against the committed tip, and recovery finds nothing to do.
        Assert.Equal(4, (await journals.ReadFramesAsync(threadId, gen)).Count);
        var report = await journals.RecoverAsync(threadId, gen);
        Assert.Empty(report.OrphanedValid);
        Assert.Equal(single.Reference, report.FinalReference);
    }

    [Fact]
    public async Task Commits_are_idempotent_and_reject_regressions_and_conflicts_without_writing()
    {
        var (refs, journals) = await CreateMigratedStoresAsync();
        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var appended = await journals.AppendBatchAsync(threadId, gen, OwnerEpoch.New(),
        [
            new JournalFrameInput("""{"n":1}"""),
            new JournalFrameInput("""{"n":2}"""),
        ]);
        var frames = appended.Frames.Select(f => JournalFrameReference.FromStoredFrame(f)).ToList();
        var tip = appended.Reference;
        var before = ReadRows(threadId, gen);

        // Replaying the batch, its tip, or a prefix of it changes nothing.
        await refs.CommitFramesAsync(threadId, gen, frames);
        await refs.CommitFramesAsync(threadId, gen, [frames[^1]]);
        await refs.CommitReferenceAsync(threadId, gen, tip.Seq, tip.ByteEnd, tip.Sha256);
        Assert.Equal(before, ReadRows(threadId, gen));

        // A lower tip, a different tip, a mismatching committed frame, or a byte_end that does not advance: rejected.
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await refs.CommitReferenceAsync(threadId, gen, 1, frames[0].ByteEnd, frames[0].FrameSha256));
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await refs.CommitReferenceAsync(threadId, gen, tip.Seq, tip.ByteEnd, Sha256Digest.Compute("other")));
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await refs.CommitReferenceAsync(threadId, gen, tip.Seq, tip.ByteEnd + 1, tip.Sha256));
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await refs.CommitFramesAsync(threadId, gen,
            [
                frames[1] with { FrameSha256 = Sha256Digest.Compute("forged") },
                new JournalFrameReference(3, "frame-3", OwnerEpoch.New(), tip.ByteEnd + 10, Sha256Digest.Compute("three")),
            ]));
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await refs.CommitReferenceAsync(threadId, gen, tip.Seq + 1, tip.ByteEnd, Sha256Digest.Compute("same-end")));
        // A frame_id already used by another frame violates ux_journal_refs_frame.
        await Assert.ThrowsAnyAsync<DbException>(async () =>
            await refs.CommitFramesAsync(threadId, gen,
                [new JournalFrameReference(3, frames[0].FrameId, OwnerEpoch.New(), tip.ByteEnd + 10, Sha256Digest.Compute("dup"))]));
        // Batches are validated before anything runs.
        await Assert.ThrowsAsync<ArgumentException>(async () => await refs.CommitFramesAsync(threadId, gen, []));
        await Assert.ThrowsAsync<ArgumentException>(async () =>
            await refs.CommitFramesAsync(threadId, gen, [frames[1] with { Seq = 3 }, frames[0] with { Seq = 4 }]));
        Assert.Equal(before, ReadRows(threadId, gen));

        // A tip committed without frame metadata gets a deterministic frame id, epoch 0 and no prev_sha256.
        var tipOnlySha = Sha256Digest.Compute("tip-only");
        await refs.CommitReferenceAsync(threadId, gen, tip.Seq + 1, tip.ByteEnd + 25, tipOnlySha);
        var tipOnly = ReadRows(threadId, gen)[^1];
        Assert.Equal(
            new JournalRow(threadId.Value, gen.Value, tip.Seq + 1, JournalFrameReference.TipOnlyFrameId(threadId, gen, tip.Seq + 1),
                0, tip.ByteEnd + 25, tipOnlySha.Value, null, false, Now.ToUnixTimeMilliseconds()),
            tipOnly);
        Assert.Equal($"journal-ref:{threadId.Value}/{gen.Value}/{tip.Seq + 1}", tipOnly.FrameId);
        Assert.Equal(new JournalReference(threadId, gen, tip.Seq + 1, tip.ByteEnd + 25, tipOnlySha), await refs.GetReferenceAsync(threadId, gen));

        // Generations are independent.
        await refs.CommitReferenceAsync(threadId, gen.Next(), 1, 10, Sha256Digest.Compute("next-gen"));
        Assert.Equal(1, (await refs.GetReferenceAsync(threadId, gen.Next()))!.Seq);
        Assert.Equal(tip.Seq + 1, (await refs.GetReferenceAsync(threadId, gen))!.Seq);
    }

    [Fact]
    public async Task EnsureSchemaAsync_creates_the_migrated_layout_on_a_standalone_db_and_rejects_the_legacy_layout()
    {
        await CreateMigratedStoresAsync();

        // A database no migration touched gets exactly the migrated journal_refs and ux_journal_refs_frame.
        string standalonePath = Path.Combine(_root.FullName, "standalone", "refs.db");
        Directory.CreateDirectory(Path.GetDirectoryName(standalonePath)!);
        var standalone = new SqliteJournalReferenceStore(Track(new MainSqliteWriterActor(standalonePath, new CommitNotifier())));
        await standalone.EnsureSchemaAsync();
        await standalone.EnsureSchemaAsync();
        Assert.Equal(ColumnsOf(DbPath), ColumnsOf(standalonePath));
        Assert.Equal(IndexesOf(DbPath), IndexesOf(standalonePath));
        Assert.Equal(10, ColumnsOf(standalonePath).Count);

        var threadId = ThreadId.New();
        await standalone.CommitReferenceAsync(threadId, JournalGeneration.New(), 1, 12, Sha256Digest.Compute("x"));
        Assert.Equal(12, (await standalone.GetReferenceAsync(threadId, JournalGeneration.New()))!.ByteEnd);

        // The legacy tip-only table (PK (thread_id, generation), column sha256) is refused, never written to.
        string legacyPath = Path.Combine(_root.FullName, "legacy", "refs.db");
        Directory.CreateDirectory(Path.GetDirectoryName(legacyPath)!);
        using (var legacy = new SqliteConnection($"Data Source={legacyPath};Pooling=False"))
        {
            legacy.Open();
            using var create = legacy.CreateCommand();
            create.CommandText = """
                CREATE TABLE journal_refs (
                    thread_id TEXT NOT NULL,
                    generation INTEGER NOT NULL,
                    seq INTEGER NOT NULL,
                    byte_end INTEGER NOT NULL,
                    sha256 TEXT NOT NULL,
                    PRIMARY KEY (thread_id, generation)
                );
                """;
            create.ExecuteNonQuery();
        }

        string legacySchema = SchemaOf(legacyPath);
        var legacyStore = new SqliteJournalReferenceStore(Track(new MainSqliteWriterActor(legacyPath, new CommitNotifier())));
        var error = await Assert.ThrowsAsync<InvalidOperationException>(async () => await legacyStore.EnsureSchemaAsync());
        Assert.Contains("legacy", error.Message, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("frame_sha256", error.Message, StringComparison.Ordinal);
        Assert.Equal(legacySchema, SchemaOf(legacyPath));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Recovery_flushes_and_adopts_clean_tail_orphans_as_recovered_rows(bool tornTailAfterOrphans)
    {
        var (refs, _) = await CreateMigratedStoresAsync();
        var crashing = new CrashAfterWriteStore(refs);
        var journals = new ThreadJournalStore(new JournalStorageOptions { DataDirectory = DataDir }, crashing);
        var threadId = ThreadId.New();
        var gen = JournalGeneration.New();
        var epoch = OwnerEpoch.New();

        var first = await journals.AppendAsync(threadId, gen, epoch, """{"msg":"committed"}""");

        // The writer fsyncs frames 2-3, then dies before its reference commit.
        crashing.FailNextCommit = true;
        await Assert.ThrowsAsync<IOException>(async () => await journals.AppendBatchAsync(threadId, gen, epoch,
        [
            new JournalFrameInput("""{"msg":"orphan-1"}""", "orphan-1"),
            new JournalFrameInput("""{"msg":"orphan-2"}""", "orphan-2"),
        ]));
        Assert.Equal(first.Reference, await refs.GetReferenceAsync(threadId, gen));
        Assert.Single(ReadRows(threadId, gen));

        string journalPath = journals.GetJournalPath(threadId, gen);
        long orphanEnd = new FileInfo(journalPath).Length;
        if (tornTailAfterOrphans)
            await File.AppendAllTextAsync(journalPath, """{"v":1,"torn""");

        // At the reference commit the adopted frames are already on disk, in full.
        crashing.OnCommit = frames =>
        {
            Assert.Equal(orphanEnd, frames[^1].ByteEnd);
            Assert.Equal(orphanEnd, new FileInfo(journalPath).Length);
            Assert.All(frames, f => Assert.True(f.RecoveredOrphan));
        };

        _time.Advance(TimeSpan.FromMinutes(1));
        var report = await journals.RecoverAsync(threadId, gen, adoptOrphanedValidFrames: true);

        Assert.True(report.OrphanedFramesAdopted);
        Assert.Equal(tornTailAfterOrphans, report.HadQuarantinedTail);
        Assert.Equal(["orphan-1", "orphan-2"], report.OrphanedValid.Select(f => f.Frame.FrameId));
        Assert.Equal(orphanEnd, report.RecoveredByteEnd);
        Assert.Equal(orphanEnd, new FileInfo(journalPath).Length);
        Assert.Equal(2, crashing.SuccessfulCommits); // the first append, then the adoption

        var rows = ReadRows(threadId, gen);
        Assert.Equal([1L, 2L, 3L], rows.Select(r => r.Seq));
        Assert.Equal([false, true, true], rows.Select(r => r.RecoveredOrphan));
        Assert.Equal(["orphan-1", "orphan-2"], rows.Skip(1).Select(r => r.FrameId));
        Assert.Equal(report.OrphanedValid.Select(f => f.LineDigest.Value), rows.Skip(1).Select(r => r.FrameSha256));
        Assert.Equal(report.OrphanedValid.Select(f => f.ByteEnd), rows.Skip(1).Select(r => r.ByteEnd));
        Assert.All(rows.Skip(1), r => Assert.Equal(Now.AddMinutes(1).ToUnixTimeMilliseconds(), r.CommittedAtMs));
        Assert.Equal(report.FinalReference, await refs.GetReferenceAsync(threadId, gen));

        // A second recovery is a no-op, and the journal continues at seq 4.
        crashing.OnCommit = null;
        var again = await journals.RecoverAsync(threadId, gen);
        Assert.False(again.OrphanedFramesAdopted);
        var next = await journals.AppendAsync(threadId, gen, epoch, """{"msg":"after"}""");
        Assert.Equal(4, next.Reference.Seq);
        Assert.False(ReadRows(threadId, gen)[^1].RecoveredOrphan);
        Assert.Equal(4, (await journals.ReadFramesAsync(threadId, gen)).Count);
    }

    // ---- Helpers -----------------------------------------------------------------------------------------------

    private async Task<(SqliteJournalReferenceStore Refs, ThreadJournalStore Journals)> CreateMigratedStoresAsync()
    {
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, Path.Combine(DataDir, "backups"));
        var writer = Track(new MainSqliteWriterActor(DbPath, new CommitNotifier()));
        var refs = new SqliteJournalReferenceStore(writer, timeProvider: _time);
        await refs.EnsureSchemaAsync();
        return (refs, new ThreadJournalStore(new JournalStorageOptions { DataDirectory = DataDir }, refs));
    }

    private T Track<T>(T writer) where T : IAsyncDisposable
    {
        _writers.Add(writer);
        return writer;
    }

    private sealed record JournalRow(
        string ThreadId,
        long Generation,
        long Seq,
        string FrameId,
        long OwnerEpoch,
        long ByteEnd,
        string FrameSha256,
        string? PrevSha256,
        bool RecoveredOrphan,
        long CommittedAtMs);

    private List<JournalRow> ReadRows(ThreadId threadId, JournalGeneration generation)
    {
        using var connection = Open(DbPath);
        using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT thread_id, generation, seq, frame_id, owner_epoch, byte_end, frame_sha256, prev_sha256, recovered_orphan, committed_at_ms
            FROM journal_refs WHERE thread_id = $t AND generation = $g ORDER BY seq
            """;
        command.Parameters.AddWithValue("$t", threadId.Value);
        command.Parameters.AddWithValue("$g", generation.Value);
        using var reader = command.ExecuteReader();
        var rows = new List<JournalRow>();
        while (reader.Read())
        {
            rows.Add(new JournalRow(
                reader.GetString(0), reader.GetInt64(1), reader.GetInt64(2), reader.GetString(3), reader.GetInt64(4),
                reader.GetInt64(5), reader.GetString(6), reader.IsDBNull(7) ? null : reader.GetString(7),
                reader.GetInt64(8) != 0, reader.GetInt64(9)));
        }

        return rows;
    }

    private static string SchemaOf(string path) =>
        string.Join("\n", Query(path, "SELECT coalesce(sql, name) FROM sqlite_schema WHERE tbl_name = 'journal_refs' ORDER BY type, name"));

    private static List<string> ColumnsOf(string path) =>
        Query(path, "SELECT name || '|' || type || '|' || \"notnull\" || '|' || pk FROM pragma_table_info('journal_refs') ORDER BY cid");

    private static List<string> IndexesOf(string path) =>
        Query(path, "SELECT name || '|' || \"unique\" || '|' || origin FROM pragma_index_list('journal_refs') ORDER BY name");

    private static List<string> Query(string path, string sql)
    {
        using var connection = Open(path);
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        using var reader = command.ExecuteReader();
        var values = new List<string>();
        while (reader.Read())
            values.Add(Convert.ToString(reader.GetValue(0), System.Globalization.CultureInfo.InvariantCulture)!);
        return values;
    }

    private static SqliteConnection Open(string path)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
        connection.Open();
        return connection;
    }

    /// <summary>Simulates a writer that fsynced its frames and then crashed before the reference commit.</summary>
    private sealed class CrashAfterWriteStore(IJournalReferenceStore inner) : IJournalReferenceStore
    {
        public bool FailNextCommit { get; set; }

        public Action<IReadOnlyList<JournalFrameReference>>? OnCommit { get; set; }

        public int SuccessfulCommits { get; private set; }

        public ValueTask<JournalReference?> GetReferenceAsync(ThreadId threadId, JournalGeneration generation, CancellationToken ct = default) =>
            inner.GetReferenceAsync(threadId, generation, ct);

        public ValueTask CommitReferenceAsync(
            ThreadId threadId, JournalGeneration generation, long seq, long byteEnd, Sha256Digest sha256, CancellationToken ct = default) =>
            throw new InvalidOperationException("ThreadJournalStore must commit frame metadata, not a bare tip.");

        public async ValueTask CommitFramesAsync(
            ThreadId threadId, JournalGeneration generation, IReadOnlyList<JournalFrameReference> frames, CancellationToken ct = default)
        {
            if (FailNextCommit)
            {
                FailNextCommit = false;
                throw new IOException("Simulated crash after fsync, before the journal reference commit.");
            }

            OnCommit?.Invoke(frames);
            await inner.CommitFramesAsync(threadId, generation, frames, ct);
            SuccessfulCommits++;
        }
    }

    /// <summary>A write executor for a store that only reads through its read connection factory.</summary>
    private sealed class NoWritesExecutor : Noe.Abstractions.Queues.ISqliteWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(Func<Noe.Abstractions.Queues.IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default) =>
            throw new InvalidOperationException("Reads must use the read connection factory.");
    }
}
