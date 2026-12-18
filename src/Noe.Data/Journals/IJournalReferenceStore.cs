using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
using System.Globalization;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Data.Journals;

/// <summary>
/// Durable committed tip reference for a thread journal generation (§5.9).
/// </summary>
public sealed record JournalReference(
    ThreadId ThreadId,
    JournalGeneration Generation,
    long Seq,
    long ByteEnd,
    Sha256Digest Sha256);

/// <summary>
/// Per-frame metadata committed alongside a journal reference: one <c>journal_refs</c> row per frame in the migrated
/// schema (PK <c>(thread_id, generation, seq)</c>, unique <c>frame_id</c>).
/// </summary>
/// <param name="Seq">Frame sequence number (positive).</param>
/// <param name="FrameId">Frame identifier (<c>frameId</c> in the JSONL frame); unique across all journals.</param>
/// <param name="OwnerEpoch">Owner epoch that wrote the frame; <c>0</c> when unknown (tip-only commits).</param>
/// <param name="ByteEnd">Byte offset just past the frame's newline.</param>
/// <param name="FrameSha256">Chain line digest of the frame (the next frame's <c>prevSha256</c>).</param>
/// <param name="PrevSha256">The frame's <c>prevSha256</c>; null when unknown (tip-only commits).</param>
/// <param name="RecoveredOrphan">The frame was durable on disk but uncommitted, and crash recovery adopted it.</param>
public sealed record JournalFrameReference(
    long Seq,
    string FrameId,
    OwnerEpoch OwnerEpoch,
    long ByteEnd,
    Sha256Digest FrameSha256,
    Sha256Digest? PrevSha256 = null,
    bool RecoveredOrphan = false)
{
    /// <summary>Metadata of a frame that <see cref="ThreadJournalStore"/> has written and flushed to disk.</summary>
    public static JournalFrameReference FromStoredFrame(StoredJournalFrame frame, bool recoveredOrphan = false)
    {
        ArgumentNullException.ThrowIfNull(frame);
        return new JournalFrameReference(
            frame.Frame.Seq,
            frame.Frame.FrameId,
            frame.Frame.Epoch,
            frame.ByteEnd,
            frame.LineDigest,
            frame.Frame.PrevSha256,
            recoveredOrphan);
    }

    /// <summary>
    /// Deterministic <c>frame_id</c> for a reference committed without frame metadata
    /// (<see cref="IJournalReferenceStore.CommitReferenceAsync"/>): unique per <c>(thread_id, generation, seq)</c>.
    /// </summary>
    public static string TipOnlyFrameId(ThreadId threadId, JournalGeneration generation, long seq) =>
        string.Create(CultureInfo.InvariantCulture, $"journal-ref:{threadId.Value}/{generation.Value}/{seq}");

    /// <summary>Frame metadata for a tip committed without it: deterministic frame id, epoch 0, no <c>prev_sha256</c>.</summary>
    public static JournalFrameReference TipOnly(ThreadId threadId, JournalGeneration generation, long seq, long byteEnd, Sha256Digest sha256) =>
        new(seq, TipOnlyFrameId(threadId, generation, seq), new OwnerEpoch(0), byteEnd, sha256);

    /// <summary>
    /// Validates a batch: non-empty, every frame well formed, <c>seq</c> and <c>byteEnd</c> strictly increasing.
    /// Returns the batch with normalized digests.
    /// </summary>
    public static IReadOnlyList<JournalFrameReference> ValidateBatch(IReadOnlyList<JournalFrameReference> frames, string paramName = "frames")
    {
        ArgumentNullException.ThrowIfNull(frames, paramName);
        if (frames.Count == 0)
            throw new ArgumentException("At least one frame reference is required.", paramName);

        var validated = new JournalFrameReference[frames.Count];
        for (int i = 0; i < frames.Count; i++)
        {
            var frame = frames[i] ?? throw new ArgumentException($"Frame reference {i} is null.", paramName);
            if (frame.Seq <= 0)
                throw new ArgumentOutOfRangeException(paramName, frame.Seq, "Committed sequence must be positive.");
            if (frame.ByteEnd <= 0)
                throw new ArgumentOutOfRangeException(paramName, frame.ByteEnd, "Committed byteEnd must be positive.");
            if (string.IsNullOrWhiteSpace(frame.FrameId))
                throw new ArgumentException($"Frame reference {i} has no frame id.", paramName);
            if (i > 0 && (frame.Seq <= validated[i - 1].Seq || frame.ByteEnd <= validated[i - 1].ByteEnd))
                throw new ArgumentException("Frame references must have strictly increasing seq and byteEnd.", paramName);

            validated[i] = frame with
            {
                FrameSha256 = JournalPathGuard.ValidateDigest(frame.FrameSha256, paramName),
                PrevSha256 = frame.PrevSha256 is { } prev ? JournalPathGuard.ValidateDigest(prev, paramName) : null,
            };
        }

        return validated;
    }
}

/// <summary>
/// Persists durable journal references only after the underlying JSONL frames have been fsynced to disk (Astra H04).
/// </summary>
public interface IJournalReferenceStore
{
    ValueTask<JournalReference?> GetReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default);

    /// <summary>Commits a tip without per-frame metadata.</summary>
    ValueTask CommitReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        long byteEnd,
        Sha256Digest sha256,
        CancellationToken ct = default);

    /// <summary>
    /// Commits a batch of flushed frames with their metadata; the last frame becomes the tip. Stores that keep only
    /// the tip (the default implementation) commit <c>frames[^1]</c> through <see cref="CommitReferenceAsync"/>.
    /// </summary>
    ValueTask CommitFramesAsync(
        ThreadId threadId,
        JournalGeneration generation,
        IReadOnlyList<JournalFrameReference> frames,
        CancellationToken ct = default)
    {
        var validated = JournalFrameReference.ValidateBatch(frames, nameof(frames));
        var tip = validated[^1];
        return CommitReferenceAsync(threadId, generation, tip.Seq, tip.ByteEnd, tip.FrameSha256, ct);
    }
}

/// <summary>
/// Thread-safe in-memory default <see cref="IJournalReferenceStore"/> suitable for tests and standalone wiring.
/// </summary>
public sealed class InMemoryJournalReferenceStore : IJournalReferenceStore
{
    private readonly ConcurrentDictionary<(ThreadId ThreadId, JournalGeneration Generation), JournalReference> _refs = new();
    private readonly Lock _gate = new();

    public ValueTask<JournalReference?> GetReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);

        return ValueTask.FromResult(_refs.TryGetValue((threadId, generation), out var reference) ? reference : null);
    }

    public ValueTask CommitReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        long byteEnd,
        Sha256Digest sha256,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);
        var validatedSha = JournalPathGuard.ValidateDigest(sha256);
        if (seq <= 0)
            throw new ArgumentOutOfRangeException(nameof(seq), seq, "Committed sequence must be positive.");
        if (byteEnd <= 0)
            throw new ArgumentOutOfRangeException(nameof(byteEnd), byteEnd, "Committed byteEnd must be positive.");

        var key = (threadId, generation);
        var next = new JournalReference(threadId, generation, seq, byteEnd, validatedSha);

        lock (_gate)
        {
            if (_refs.TryGetValue(key, out var existing))
            {
                if (existing == next)
                    return ValueTask.CompletedTask;

                if (seq < existing.Seq || byteEnd < existing.ByteEnd ||
                    (seq == existing.Seq && (byteEnd != existing.ByteEnd || validatedSha != existing.Sha256)))
                {
                    throw new InvalidOperationException(
                        $"Cannot regress or conflict journal reference for {threadId.Value}/{generation.Value}: " +
                        $"existing (seq={existing.Seq}, byteEnd={existing.ByteEnd}) vs new (seq={seq}, byteEnd={byteEnd}).");
                }
            }

            _refs[key] = next;
        }

        return ValueTask.CompletedTask;
    }
}

/// <summary>
/// SQLite-backed <see cref="IJournalReferenceStore"/> committing journal references through <see cref="ISqliteWriteExecutor"/>
/// into the migrated <c>journal_refs</c> table (<c>InitialCreate</c>): one row per committed frame, keyed by
/// <c>(thread_id, generation, seq)</c>, with <c>frame_id</c>, <c>owner_epoch</c>, <c>byte_end</c>, <c>frame_sha256</c>,
/// <c>prev_sha256</c>, <c>recovered_orphan</c> and <c>committed_at_ms</c>. The tip is the row with the highest <c>seq</c>.
/// </summary>
public sealed class SqliteJournalReferenceStore : IJournalReferenceStore
{
    /// <summary>Table holding committed journal frame references.</summary>
    public const string TableName = "journal_refs";

    /// <summary>
    /// The <c>InitialCreate</c> definition of <c>journal_refs</c> and <c>ux_journal_refs_frame</c>, for standalone databases
    /// that are not migrated by <see cref="NoeDbInitializer"/>. A no-op on a migrated <c>noe.db</c>.
    /// </summary>
    public const string CreateTableSql = """
        CREATE TABLE IF NOT EXISTS "journal_refs" (
            "thread_id" TEXT NOT NULL,
            "generation" INTEGER NOT NULL,
            "seq" INTEGER NOT NULL,
            "frame_id" TEXT NOT NULL,
            "owner_epoch" INTEGER NOT NULL,
            "byte_end" INTEGER NOT NULL,
            "frame_sha256" TEXT NOT NULL,
            "prev_sha256" TEXT NULL,
            "recovered_orphan" INTEGER NOT NULL,
            "committed_at_ms" INTEGER NOT NULL,
            CONSTRAINT "pk_journal_refs" PRIMARY KEY ("thread_id", "generation", "seq")
        );

        CREATE UNIQUE INDEX IF NOT EXISTS "ux_journal_refs_frame" ON "journal_refs" ("frame_id");
        """;

    private const string SelectTipSql = """
        SELECT seq, byte_end, frame_sha256
        FROM journal_refs
        WHERE thread_id = $thread_id AND generation = $generation
        ORDER BY seq DESC
        LIMIT 1;
        """;

    private const string SelectAtSeqSql = """
        SELECT byte_end, frame_sha256
        FROM journal_refs
        WHERE thread_id = $thread_id AND generation = $generation AND seq = $seq;
        """;

    private const string InsertSql = """
        INSERT INTO journal_refs
            (thread_id, generation, seq, frame_id, owner_epoch, byte_end, frame_sha256, prev_sha256, recovered_orphan, committed_at_ms)
        VALUES
            ($thread_id, $generation, $seq, $frame_id, $owner_epoch, $byte_end, $frame_sha256, $prev_sha256, $recovered_orphan, $committed_at_ms);
        """;

    private const string ColumnsSql = "SELECT name FROM pragma_table_info('journal_refs');";

    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly Func<CancellationToken, ValueTask<DbConnection>>? _readConnectionFactory;
    private readonly TimeProvider _timeProvider;

    public SqliteJournalReferenceStore(
        ISqliteWriteExecutor writeExecutor,
        Func<CancellationToken, ValueTask<DbConnection>>? readConnectionFactory = null,
        TimeProvider? timeProvider = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
        _readConnectionFactory = readConnectionFactory;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Ensures <c>journal_refs</c> exists on the writer connection in its migrated 10-column shape.
    /// </summary>
    /// <exception cref="InvalidOperationException">
    /// The database holds the legacy pre-migration <c>journal_refs</c> (PK <c>(thread_id, generation)</c>, column <c>sha256</c>).
    /// </exception>
    public async ValueTask EnsureSchemaAsync(CancellationToken ct = default)
    {
        await _writeExecutor.ExecuteAsync(async (unit, token) =>
        {
            var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            await using (var probe = unit.Connection.CreateCommand())
            {
                probe.Transaction = unit.Transaction;
                probe.CommandText = ColumnsSql;
                await using var reader = await probe.ExecuteReaderAsync(token).ConfigureAwait(false);
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                    columns.Add(reader.GetString(0));
            }

            if (columns.Count > 0 && !columns.Contains("frame_sha256"))
                throw LegacySchemaException(columns);

            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = CreateTableSql;
            await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask<JournalReference?> GetReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default)
    {
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);

        if (_readConnectionFactory is not null)
        {
            await using var connection = await _readConnectionFactory(ct).ConfigureAwait(false);
            if (connection.State != ConnectionState.Open)
                await connection.OpenAsync(ct).ConfigureAwait(false);

            return await QueryReferenceAsync(connection, transaction: null, threadId, generation, ct).ConfigureAwait(false);
        }

        return await _writeExecutor.ExecuteAsync(
            (unit, token) => QueryReferenceAsync(unit.Connection, unit.Transaction, threadId, generation, token),
            ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Commits a tip without frame metadata: the row gets a deterministic <c>frame_id</c>
    /// (<see cref="JournalFrameReference.TipOnlyFrameId"/>), <c>owner_epoch = 0</c> and no <c>prev_sha256</c>.
    /// Prefer <see cref="CommitFramesAsync"/>, which <see cref="ThreadJournalStore"/> uses.
    /// </summary>
    public ValueTask CommitReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        long byteEnd,
        Sha256Digest sha256,
        CancellationToken ct = default)
    {
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);
        var validatedSha = JournalPathGuard.ValidateDigest(sha256);
        if (seq <= 0)
            throw new ArgumentOutOfRangeException(nameof(seq), seq, "Committed sequence must be positive.");
        if (byteEnd <= 0)
            throw new ArgumentOutOfRangeException(nameof(byteEnd), byteEnd, "Committed byteEnd must be positive.");

        return CommitFramesAsync(threadId, generation, [JournalFrameReference.TipOnly(threadId, generation, seq, byteEnd, validatedSha)], ct);
    }

    /// <summary>
    /// Inserts one <c>journal_refs</c> row per frame beyond the committed tip, in one write transaction. Re-committing the
    /// current tip is an idempotent no-op; a lower tip, a mismatching committed frame or a non-increasing <c>byte_end</c> is
    /// rejected with <see cref="InvalidOperationException"/> and nothing is written.
    /// </summary>
    public async ValueTask CommitFramesAsync(
        ThreadId threadId,
        JournalGeneration generation,
        IReadOnlyList<JournalFrameReference> frames,
        CancellationToken ct = default)
    {
        JournalPathGuard.ValidateThreadId(threadId);
        JournalPathGuard.ValidateGeneration(generation);
        var validated = JournalFrameReference.ValidateBatch(frames, nameof(frames));
        long committedAtMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

        await _writeExecutor.ExecuteAsync(async (unit, token) =>
        {
            int inserted = await CommitFramesCoreAsync(unit, threadId, generation, validated, committedAtMs, token).ConfigureAwait(false);
            if (inserted > 0)
                unit.RegisterPostCommitTopic(new TopicKey($"journal:{threadId.Value}:{generation.Value}"));
            return inserted;
        }, ct).ConfigureAwait(false);
    }

    private static async ValueTask<int> CommitFramesCoreAsync(
        IWriteUnit unit,
        ThreadId threadId,
        JournalGeneration generation,
        IReadOnlyList<JournalFrameReference> frames,
        long committedAtMs,
        CancellationToken ct)
    {
        var tip = await QueryReferenceAsync(unit.Connection, unit.Transaction, threadId, generation, ct).ConfigureAwait(false);
        var batchTip = frames[^1];
        long committedSeq = tip?.Seq ?? 0;
        long previousByteEnd = tip?.ByteEnd ?? 0;

        if (tip is not null)
        {
            if (batchTip.Seq < tip.Seq)
                throw Conflict(threadId, generation, tip, batchTip, "the new tip is below the committed tip");

            if (batchTip.Seq == tip.Seq)
            {
                if (batchTip.ByteEnd == tip.ByteEnd && batchTip.FrameSha256 == tip.Sha256)
                    return 0;

                throw Conflict(threadId, generation, tip, batchTip, "the committed tip differs");
            }
        }

        int inserted = 0;
        foreach (var frame in frames)
        {
            if (frame.Seq <= committedSeq)
            {
                // Already committed (a replayed batch): the stored frame must match, when it was stored per frame.
                var existing = await QueryFrameAsync(unit, threadId, generation, frame.Seq, ct).ConfigureAwait(false);
                if (existing is { } row && (row.ByteEnd != frame.ByteEnd || row.Sha256 != frame.FrameSha256.Value))
                    throw Conflict(threadId, generation, tip!, frame, $"committed frame {frame.Seq} differs");
                continue;
            }

            if (frame.ByteEnd <= previousByteEnd)
                throw Conflict(threadId, generation, tip, frame, "byteEnd does not advance past the committed tip");

            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = InsertSql;
            AddParameter(cmd, "$thread_id", threadId.Value);
            AddParameter(cmd, "$generation", generation.Value);
            AddParameter(cmd, "$seq", frame.Seq);
            AddParameter(cmd, "$frame_id", frame.FrameId);
            AddParameter(cmd, "$owner_epoch", frame.OwnerEpoch.Value);
            AddParameter(cmd, "$byte_end", frame.ByteEnd);
            AddParameter(cmd, "$frame_sha256", frame.FrameSha256.Value);
            AddParameter(cmd, "$prev_sha256", frame.PrevSha256?.Value);
            AddParameter(cmd, "$recovered_orphan", frame.RecoveredOrphan ? 1L : 0L);
            AddParameter(cmd, "$committed_at_ms", committedAtMs);
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);

            previousByteEnd = frame.ByteEnd;
            inserted++;
        }

        return inserted;
    }

    private static async ValueTask<JournalReference?> QueryReferenceAsync(
        DbConnection connection,
        DbTransaction? transaction,
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = SelectTipSql;
        AddParameter(cmd, "$thread_id", threadId.Value);
        AddParameter(cmd, "$generation", generation.Value);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            return null;

        var seq = reader.GetInt64(0);
        var byteEnd = reader.GetInt64(1);
        var sha256 = new Sha256Digest(reader.GetString(2));
        return new JournalReference(threadId, generation, seq, byteEnd, sha256);
    }

    private static async ValueTask<(long ByteEnd, string Sha256)?> QueryFrameAsync(
        IWriteUnit unit,
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        CancellationToken ct)
    {
        await using var cmd = unit.Connection.CreateCommand();
        cmd.Transaction = unit.Transaction;
        cmd.CommandText = SelectAtSeqSql;
        AddParameter(cmd, "$thread_id", threadId.Value);
        AddParameter(cmd, "$generation", generation.Value);
        AddParameter(cmd, "$seq", seq);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            return null;
        return (reader.GetInt64(0), reader.GetString(1));
    }

    private static InvalidOperationException Conflict(
        ThreadId threadId,
        JournalGeneration generation,
        JournalReference? existing,
        JournalFrameReference attempted,
        string reason) =>
        new($"Cannot regress or conflict journal reference for {threadId.Value}/{generation.Value}: {reason} " +
            $"(existing seq={existing?.Seq ?? 0}, byteEnd={existing?.ByteEnd ?? 0}; new seq={attempted.Seq}, byteEnd={attempted.ByteEnd}).");

    private static InvalidOperationException LegacySchemaException(IReadOnlyCollection<string> columns) =>
        new($"Table '{TableName}' has the legacy pre-migration layout ({string.Join(", ", columns.Order(StringComparer.Ordinal))}); " +
            "it must have the migrated InitialCreate columns (frame_id, owner_epoch, frame_sha256, prev_sha256, recovered_orphan, committed_at_ms). " +
            "Open noe.db through NoeDbInitializer, or drop the legacy table, before using SqliteJournalReferenceStore.");

    private static void AddParameter(DbCommand command, string name, object? value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        command.Parameters.Add(parameter);
    }
}
