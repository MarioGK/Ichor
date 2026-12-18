using System.Collections.Concurrent;
using System.Data;
using System.Data.Common;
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
/// Persists durable journal references only after the underlying JSONL frames have been fsynced to disk (Astra H04).
/// </summary>
public interface IJournalReferenceStore
{
    ValueTask<JournalReference?> GetReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        CancellationToken ct = default);

    ValueTask CommitReferenceAsync(
        ThreadId threadId,
        JournalGeneration generation,
        long seq,
        long byteEnd,
        Sha256Digest sha256,
        CancellationToken ct = default);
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
/// SQLite-backed <see cref="IJournalReferenceStore"/> committing journal references through <see cref="ISqliteWriteExecutor"/>.
/// </summary>
public sealed class SqliteJournalReferenceStore : IJournalReferenceStore
{
    private const string CreateTableSql = """
        CREATE TABLE IF NOT EXISTS journal_refs (
            thread_id   TEXT    NOT NULL,
            generation  INTEGER NOT NULL,
            seq         INTEGER NOT NULL,
            byte_end    INTEGER NOT NULL,
            sha256      TEXT    NOT NULL,
            PRIMARY KEY (thread_id, generation)
        );
        """;

    private const string SelectSql = """
        SELECT seq, byte_end, sha256
        FROM journal_refs
        WHERE thread_id = $thread_id AND generation = $generation;
        """;

    private const string UpsertSql = """
        INSERT INTO journal_refs (thread_id, generation, seq, byte_end, sha256)
        VALUES ($thread_id, $generation, $seq, $byte_end, $sha256)
        ON CONFLICT (thread_id, generation) DO UPDATE SET
            seq = excluded.seq,
            byte_end = excluded.byte_end,
            sha256 = excluded.sha256
        WHERE (excluded.seq > journal_refs.seq AND excluded.byte_end > journal_refs.byte_end)
           OR (excluded.seq = journal_refs.seq AND excluded.byte_end = journal_refs.byte_end AND excluded.sha256 = journal_refs.sha256);
        """;

    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly Func<CancellationToken, ValueTask<DbConnection>>? _readConnectionFactory;

    public SqliteJournalReferenceStore(
        ISqliteWriteExecutor writeExecutor,
        Func<CancellationToken, ValueTask<DbConnection>>? readConnectionFactory = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
        _readConnectionFactory = readConnectionFactory;
    }

    /// <summary>
    /// Ensures the <c>journal_refs</c> table exists on the writer connection.
    /// </summary>
    public async ValueTask EnsureSchemaAsync(CancellationToken ct = default)
    {
        await _writeExecutor.ExecuteAsync(async (unit, token) =>
        {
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

    public async ValueTask CommitReferenceAsync(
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

        var affected = await _writeExecutor.ExecuteAsync(async (unit, token) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = UpsertSql;
            AddParameter(cmd, "$thread_id", threadId.Value);
            AddParameter(cmd, "$generation", generation.Value);
            AddParameter(cmd, "$seq", seq);
            AddParameter(cmd, "$byte_end", byteEnd);
            AddParameter(cmd, "$sha256", validatedSha.Value);

            var rows = await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            if (rows > 0)
            {
                unit.RegisterPostCommitTopic(new TopicKey($"journal:{threadId.Value}:{generation.Value}"));
            }
            return rows;
        }, ct).ConfigureAwait(false);

        if (affected == 0)
        {
            throw new InvalidOperationException(
                $"Cannot regress or conflict journal reference for {threadId.Value}/{generation.Value} to (seq={seq}, byteEnd={byteEnd}).");
        }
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
        cmd.CommandText = SelectSql;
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

    private static void AddParameter(DbCommand command, string name, object value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        command.Parameters.Add(parameter);
    }
}
