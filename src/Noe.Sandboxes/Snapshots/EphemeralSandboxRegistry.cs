using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Canonical ephemeral sandbox purposes eligible for zero-hosted-work deletion verification (T19-H10).
/// </summary>
public static class EphemeralSandboxPurposes
{
    public const string GoldenSnapshotBuilder = "golden-snapshot-builder";
    public const string HygieneProbe = "golden-snapshot-hygiene-probe";
    public const string LegacyHygieneProbe = "hygiene-probe";

    public static bool IsAllowed(string? purpose) =>
        string.Equals(purpose, GoldenSnapshotBuilder, StringComparison.Ordinal) ||
        string.Equals(purpose, HygieneProbe, StringComparison.Ordinal) ||
        string.Equals(purpose, LegacyHygieneProbe, StringComparison.Ordinal);
}

/// <summary>
/// Lifecycle state of a tracked ephemeral builder or hygiene-probe sandbox (T19-H10).
/// </summary>
public enum EphemeralSandboxState
{
    Active,
    Deleting,
    Deleted,
    DeleteFailedPendingRetry
}

/// <summary>
/// Authoritative creation and teardown tracking record for an ephemeral builder or hygiene-child sandbox (T19-H10).
/// </summary>
public sealed record EphemeralSandboxRecord(
    SandboxId LocalId,
    SandboxExternalId ExternalId,
    JournalGeneration Generation,
    string Purpose,
    bool ZeroHostedWork,
    DateTimeOffset CreatedAtUtc,
    EphemeralSandboxState State = EphemeralSandboxState.Active,
    DeletionReceiptId? IssuedReceiptId = null,
    DateTimeOffset? ReceiptIssuedAtUtc = null,
    DateTimeOffset? DeletedAtUtc = null,
    int FailedDeleteAttempts = 0,
    string? LastDeleteError = null,
    DateTimeOffset? LastDeleteAttemptAtUtc = null);

/// <summary>
/// Registry tracking ephemeral builder and hygiene-child sandboxes so their deletion receipts are
/// cryptographically bound to registered zero-hosted-work instances and failed deletes are persisted for retry (T19-H10).
/// </summary>
public interface IEphemeralSandboxRegistry
{
    ValueTask RegisterAsync(EphemeralSandboxRecord record, CancellationToken ct = default);

    ValueTask<EphemeralSandboxRecord?> GetByExternalIdAsync(SandboxExternalId externalId, CancellationToken ct = default);

    ValueTask<EphemeralSandboxRecord?> MarkDeletingAndBindReceiptAsync(
        SandboxExternalId externalId,
        DeletionReceiptId receiptId,
        DateTimeOffset issuedAtUtc,
        CancellationToken ct = default);

    ValueTask MarkDeletedAsync(
        SandboxExternalId externalId,
        DateTimeOffset deletedAtUtc,
        CancellationToken ct = default);

    ValueTask RecordDeleteFailureAsync(
        SandboxExternalId externalId,
        string errorMessage,
        DateTimeOffset failedAtUtc,
        CancellationToken ct = default);

    ValueTask<IReadOnlyList<EphemeralSandboxRecord>> ListPendingCleanupAsync(CancellationToken ct = default);
}

/// <summary>
/// Thread-safe default in-memory <see cref="IEphemeralSandboxRegistry"/> (T19-H10).
/// </summary>
public sealed class InMemoryEphemeralSandboxRegistry : IEphemeralSandboxRegistry
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, EphemeralSandboxRecord> _recordsByExternalId = new(StringComparer.Ordinal);

    public ValueTask RegisterAsync(EphemeralSandboxRecord record, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ValidateRegistrationRecord(record);

        lock (_gate)
        {
            _recordsByExternalId[record.ExternalId.Value] = record;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<EphemeralSandboxRecord?> GetByExternalIdAsync(SandboxExternalId externalId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.FromResult<EphemeralSandboxRecord?>(null);

        lock (_gate)
        {
            _recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? record);
            return ValueTask.FromResult(record);
        }
    }

    public ValueTask<EphemeralSandboxRecord?> MarkDeletingAndBindReceiptAsync(
        SandboxExternalId externalId,
        DeletionReceiptId receiptId,
        DateTimeOffset issuedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value) || string.IsNullOrWhiteSpace(receiptId.Value))
            return ValueTask.FromResult<EphemeralSandboxRecord?>(null);

        lock (_gate)
        {
            if (!_recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? existing) ||
                !existing.ZeroHostedWork ||
                existing.Generation.Value <= 0 ||
                !EphemeralSandboxPurposes.IsAllowed(existing.Purpose) ||
                existing.State == EphemeralSandboxState.Deleted)
            {
                return ValueTask.FromResult<EphemeralSandboxRecord?>(null);
            }

            DeletionReceiptId effectiveReceipt = existing.IssuedReceiptId is { } alreadyIssued &&
                                                 !string.IsNullOrWhiteSpace(alreadyIssued.Value)
                ? alreadyIssued
                : receiptId;

            EphemeralSandboxRecord updated = existing with
            {
                State = EphemeralSandboxState.Deleting,
                IssuedReceiptId = effectiveReceipt,
                ReceiptIssuedAtUtc = existing.ReceiptIssuedAtUtc ?? issuedAtUtc.ToUniversalTime()
            };

            _recordsByExternalId[externalId.Value] = updated;
            return ValueTask.FromResult<EphemeralSandboxRecord?>(updated);
        }
    }

    public ValueTask MarkDeletedAsync(
        SandboxExternalId externalId,
        DateTimeOffset deletedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.CompletedTask;

        lock (_gate)
        {
            if (_recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? existing))
            {
                _recordsByExternalId[externalId.Value] = existing with
                {
                    State = EphemeralSandboxState.Deleted,
                    DeletedAtUtc = deletedAtUtc.ToUniversalTime(),
                    LastDeleteError = null
                };
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask RecordDeleteFailureAsync(
        SandboxExternalId externalId,
        string errorMessage,
        DateTimeOffset failedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.CompletedTask;

        lock (_gate)
        {
            if (_recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? existing) &&
                existing.State != EphemeralSandboxState.Deleted)
            {
                _recordsByExternalId[externalId.Value] = existing with
                {
                    State = EphemeralSandboxState.DeleteFailedPendingRetry,
                    FailedDeleteAttempts = existing.FailedDeleteAttempts + 1,
                    LastDeleteError = string.IsNullOrWhiteSpace(errorMessage) ? "Unknown delete failure." : errorMessage,
                    LastDeleteAttemptAtUtc = failedAtUtc.ToUniversalTime()
                };
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<EphemeralSandboxRecord>> ListPendingCleanupAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            EphemeralSandboxRecord[] pending = _recordsByExternalId.Values
                .Where(static r => r.State is EphemeralSandboxState.DeleteFailedPendingRetry or EphemeralSandboxState.Deleting)
                .OrderBy(static r => r.CreatedAtUtc)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<EphemeralSandboxRecord>>(pending);
        }
    }

    internal static void ValidateRegistrationRecord(EphemeralSandboxRecord record)
    {
        ArgumentNullException.ThrowIfNull(record);

        if (string.IsNullOrWhiteSpace(record.LocalId.Value))
            throw new ArgumentException("Ephemeral sandbox LocalId is required.", nameof(record));

        if (string.IsNullOrWhiteSpace(record.ExternalId.Value))
            throw new ArgumentException("Ephemeral sandbox ExternalId is required.", nameof(record));

        if (record.Generation.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(record), "Ephemeral sandbox Generation must be positive.");

        if (!EphemeralSandboxPurposes.IsAllowed(record.Purpose))
        {
            throw new ArgumentException(
                $"Purpose '{record.Purpose}' is not an allowlisted ephemeral builder/hygiene purpose.",
                nameof(record));
        }

        if (!record.ZeroHostedWork)
        {
            throw new ArgumentException(
                "Only sandboxes guaranteed to have ZeroHostedWork == true may be registered in IEphemeralSandboxRegistry.",
                nameof(record));
        }
    }
}

/// <summary>
/// Durable SQLite-backed <see cref="IEphemeralSandboxRegistry"/> compatible with <see cref="ISqliteWriteExecutor"/>
/// or a standalone SQLite database file path (T19-H10).
/// </summary>
public sealed class SqliteEphemeralSandboxRegistry : IEphemeralSandboxRegistry, IAsyncDisposable, IDisposable
{
    private const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS ephemeral_sandboxes (
            external_id              TEXT PRIMARY KEY,
            local_id                 TEXT NOT NULL,
            generation               INTEGER NOT NULL,
            purpose                  TEXT NOT NULL,
            zero_hosted_work         INTEGER NOT NULL,
            state                    TEXT NOT NULL,
            issued_receipt_id        TEXT,
            receipt_issued_at_ms     INTEGER,
            created_at_ms            INTEGER NOT NULL,
            deleted_at_ms            INTEGER,
            failed_delete_attempts   INTEGER NOT NULL DEFAULT 0,
            last_delete_error        TEXT,
            last_delete_attempt_ms   INTEGER
        );
        CREATE INDEX IF NOT EXISTS ix_ephemeral_sandboxes_state
            ON ephemeral_sandboxes (state, created_at_ms);
        """;

    private readonly ISqliteWriteExecutor? _writeExecutor;
    private readonly SqliteConnection? _ownedConnection;
    private readonly SemaphoreSlim _standaloneGate = new(1, 1);
    private bool _schemaInitialized;
    private bool _disposed;

    public SqliteEphemeralSandboxRegistry(ISqliteWriteExecutor writeExecutor)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
    }

    public SqliteEphemeralSandboxRegistry(string databasePath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);

        string fullPath = Path.GetFullPath(databasePath);
        string? directory = Path.GetDirectoryName(fullPath);
        if (!string.IsNullOrEmpty(directory))
            Directory.CreateDirectory(directory);

        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = fullPath,
            Pooling = false,
            DefaultTimeout = 5
        }.ToString());
        connection.Open();

        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;";
            pragma.ExecuteNonQuery();
        }

        _ownedConnection = connection;
    }

    public async ValueTask RegisterAsync(EphemeralSandboxRecord record, CancellationToken ct = default)
    {
        InMemoryEphemeralSandboxRegistry.ValidateRegistrationRecord(record);

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO ephemeral_sandboxes (
                    external_id,
                    local_id,
                    generation,
                    purpose,
                    zero_hosted_work,
                    state,
                    issued_receipt_id,
                    receipt_issued_at_ms,
                    created_at_ms,
                    deleted_at_ms,
                    failed_delete_attempts,
                    last_delete_error,
                    last_delete_attempt_ms
                ) VALUES (
                    @externalId,
                    @localId,
                    @generation,
                    @purpose,
                    1,
                    @state,
                    @issuedReceiptId,
                    @receiptIssuedAtMs,
                    @createdAtMs,
                    @deletedAtMs,
                    @failedDeleteAttempts,
                    @lastDeleteError,
                    @lastDeleteAttemptMs
                )
                ON CONFLICT(external_id) DO UPDATE SET
                    local_id = excluded.local_id,
                    generation = excluded.generation,
                    purpose = excluded.purpose,
                    zero_hosted_work = excluded.zero_hosted_work,
                    state = excluded.state,
                    issued_receipt_id = excluded.issued_receipt_id,
                    receipt_issued_at_ms = excluded.receipt_issued_at_ms,
                    deleted_at_ms = excluded.deleted_at_ms,
                    failed_delete_attempts = excluded.failed_delete_attempts,
                    last_delete_error = excluded.last_delete_error,
                    last_delete_attempt_ms = excluded.last_delete_attempt_ms;
                """;
            AddParam(cmd, "@externalId", record.ExternalId.Value);
            AddParam(cmd, "@localId", record.LocalId.Value);
            AddParam(cmd, "@generation", record.Generation.Value);
            AddParam(cmd, "@purpose", record.Purpose);
            AddParam(cmd, "@state", FormatState(record.State));
            AddParam(cmd, "@issuedReceiptId", record.IssuedReceiptId?.Value);
            AddParam(cmd, "@receiptIssuedAtMs", record.ReceiptIssuedAtUtc?.ToUniversalTime().ToUnixTimeMilliseconds());
            AddParam(cmd, "@createdAtMs", record.CreatedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds());
            AddParam(cmd, "@deletedAtMs", record.DeletedAtUtc?.ToUniversalTime().ToUnixTimeMilliseconds());
            AddParam(cmd, "@failedDeleteAttempts", record.FailedDeleteAttempts);
            AddParam(cmd, "@lastDeleteError", record.LastDeleteError);
            AddParam(cmd, "@lastDeleteAttemptMs", record.LastDeleteAttemptAtUtc?.ToUniversalTime().ToUnixTimeMilliseconds());

            await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            return 1;
        }, ct).ConfigureAwait(false);
    }

    public ValueTask<EphemeralSandboxRecord?> GetByExternalIdAsync(SandboxExternalId externalId, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.FromResult<EphemeralSandboxRecord?>(null);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            return await ReadByExternalId_NoLockAsync(conn, tx, externalId, token).ConfigureAwait(false);
        }, ct);
    }

    public ValueTask<EphemeralSandboxRecord?> MarkDeletingAndBindReceiptAsync(
        SandboxExternalId externalId,
        DeletionReceiptId receiptId,
        DateTimeOffset issuedAtUtc,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(externalId.Value) || string.IsNullOrWhiteSpace(receiptId.Value))
            return ValueTask.FromResult<EphemeralSandboxRecord?>(null);

        long issuedMs = issuedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            EphemeralSandboxRecord? existing = await ReadByExternalId_NoLockAsync(conn, tx, externalId, token).ConfigureAwait(false);
            if (existing is null ||
                !existing.ZeroHostedWork ||
                existing.Generation.Value <= 0 ||
                !EphemeralSandboxPurposes.IsAllowed(existing.Purpose) ||
                existing.State == EphemeralSandboxState.Deleted)
            {
                return null;
            }

            DeletionReceiptId effectiveReceipt = existing.IssuedReceiptId is { } alreadyIssued &&
                                                 !string.IsNullOrWhiteSpace(alreadyIssued.Value)
                ? alreadyIssued
                : receiptId;
            long effectiveIssuedMs = existing.ReceiptIssuedAtUtc?.ToUniversalTime().ToUnixTimeMilliseconds() ?? issuedMs;

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE ephemeral_sandboxes
                SET state = 'deleting',
                    issued_receipt_id = @receiptId,
                    receipt_issued_at_ms = @issuedAtMs
                WHERE external_id = @externalId
                  AND zero_hosted_work = 1
                  AND state <> 'deleted';
                """;
            AddParam(cmd, "@receiptId", effectiveReceipt.Value);
            AddParam(cmd, "@issuedAtMs", effectiveIssuedMs);
            AddParam(cmd, "@externalId", externalId.Value);

            if (await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false) == 0)
                return null;

            return existing with
            {
                State = EphemeralSandboxState.Deleting,
                IssuedReceiptId = effectiveReceipt,
                ReceiptIssuedAtUtc = DateTimeOffset.FromUnixTimeMilliseconds(effectiveIssuedMs)
            };
        }, ct);
    }

    public async ValueTask MarkDeletedAsync(
        SandboxExternalId externalId,
        DateTimeOffset deletedAtUtc,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return;

        long deletedMs = deletedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE ephemeral_sandboxes
                SET state = 'deleted',
                    deleted_at_ms = @deletedAtMs,
                    last_delete_error = NULL
                WHERE external_id = @externalId;
                """;
            AddParam(cmd, "@deletedAtMs", deletedMs);
            AddParam(cmd, "@externalId", externalId.Value);

            return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask RecordDeleteFailureAsync(
        SandboxExternalId externalId,
        string errorMessage,
        DateTimeOffset failedAtUtc,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return;

        long failedMs = failedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
        string effectiveError = string.IsNullOrWhiteSpace(errorMessage) ? "Unknown delete failure." : errorMessage;

        await ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE ephemeral_sandboxes
                SET state = 'delete_failed_pending_retry',
                    failed_delete_attempts = failed_delete_attempts + 1,
                    last_delete_error = @errorMessage,
                    last_delete_attempt_ms = @failedAtMs
                WHERE external_id = @externalId
                  AND state <> 'deleted';
                """;
            AddParam(cmd, "@errorMessage", effectiveError);
            AddParam(cmd, "@failedAtMs", failedMs);
            AddParam(cmd, "@externalId", externalId.Value);

            return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);
    }

    public ValueTask<IReadOnlyList<EphemeralSandboxRecord>> ListPendingCleanupAsync(CancellationToken ct = default) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT external_id, local_id, generation, purpose, zero_hosted_work, state,
                       issued_receipt_id, receipt_issued_at_ms, created_at_ms, deleted_at_ms,
                       failed_delete_attempts, last_delete_error, last_delete_attempt_ms
                FROM ephemeral_sandboxes
                WHERE state IN ('deleting', 'delete_failed_pending_retry')
                ORDER BY created_at_ms ASC;
                """;

            var results = new List<EphemeralSandboxRecord>();
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
                results.Add(ReadRecord(reader));

            return (IReadOnlyList<EphemeralSandboxRecord>)results;
        }, ct);

    public void Dispose()
    {
        if (_disposed)
            return;

        _disposed = true;
        _ownedConnection?.Dispose();
        _standaloneGate.Dispose();
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed)
            return;

        _disposed = true;
        if (_ownedConnection is not null)
            await _ownedConnection.DisposeAsync().ConfigureAwait(false);
        _standaloneGate.Dispose();
    }

    private static async ValueTask<EphemeralSandboxRecord?> ReadByExternalId_NoLockAsync(
        DbConnection conn,
        DbTransaction tx,
        SandboxExternalId externalId,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT external_id, local_id, generation, purpose, zero_hosted_work, state,
                   issued_receipt_id, receipt_issued_at_ms, created_at_ms, deleted_at_ms,
                   failed_delete_attempts, last_delete_error, last_delete_attempt_ms
            FROM ephemeral_sandboxes
            WHERE external_id = @externalId
            LIMIT 1;
            """;
        AddParam(cmd, "@externalId", externalId.Value);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await reader.ReadAsync(ct).ConfigureAwait(false)
            ? ReadRecord(reader)
            : null;
    }

    private static EphemeralSandboxRecord ReadRecord(DbDataReader reader) =>
        new(
            LocalId: new SandboxId(reader.GetString(1)),
            ExternalId: new SandboxExternalId(reader.GetString(0)),
            Generation: new JournalGeneration(reader.GetInt64(2)),
            Purpose: reader.GetString(3),
            ZeroHostedWork: reader.GetInt32(4) != 0,
            CreatedAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)),
            State: ParseState(reader.GetString(5)),
            IssuedReceiptId: reader.IsDBNull(6) ? null : new DeletionReceiptId(reader.GetString(6)),
            ReceiptIssuedAtUtc: reader.IsDBNull(7) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7)),
            DeletedAtUtc: reader.IsDBNull(9) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(9)),
            FailedDeleteAttempts: reader.GetInt32(10),
            LastDeleteError: reader.IsDBNull(11) ? null : reader.GetString(11),
            LastDeleteAttemptAtUtc: reader.IsDBNull(12) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(12)));

    private async ValueTask<T> ExecuteInTransactionAsync<T>(
        Func<DbConnection, DbTransaction, CancellationToken, ValueTask<T>> operation,
        CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);

        bool schemaRan = false;

        if (_writeExecutor is not null)
        {
            T result = await _writeExecutor.ExecuteAsync(
                async (unit, token) =>
                {
                    if (!Volatile.Read(ref _schemaInitialized))
                    {
                        await ExecuteSchemaDdl_NoLockAsync(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                        schemaRan = true;
                    }

                    return await operation(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                },
                ct).ConfigureAwait(false);

            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }

        await _standaloneGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var tx = _ownedConnection!.BeginTransaction(deferred: false);
            if (!Volatile.Read(ref _schemaInitialized))
            {
                await ExecuteSchemaDdl_NoLockAsync(_ownedConnection, tx, ct).ConfigureAwait(false);
                schemaRan = true;
            }

            T result = await operation(_ownedConnection, tx, ct).ConfigureAwait(false);
            await tx.CommitAsync(ct).ConfigureAwait(false);

            if (schemaRan)
                Volatile.Write(ref _schemaInitialized, true);

            return result;
        }
        finally
        {
            _standaloneGate.Release();
        }
    }

    private static ValueTask EnsureSchema_NoLockAsync(DbConnection conn, DbTransaction tx, CancellationToken ct) =>
        ValueTask.CompletedTask;

    private static async ValueTask ExecuteSchemaDdl_NoLockAsync(DbConnection conn, DbTransaction tx, CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = SchemaSql;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static string FormatState(EphemeralSandboxState state) =>
        state switch
        {
            EphemeralSandboxState.Active => "active",
            EphemeralSandboxState.Deleting => "deleting",
            EphemeralSandboxState.Deleted => "deleted",
            EphemeralSandboxState.DeleteFailedPendingRetry => "delete_failed_pending_retry",
            _ => "active"
        };

    private static EphemeralSandboxState ParseState(string? state) =>
        state?.Trim().ToLowerInvariant() switch
        {
            "deleting" => EphemeralSandboxState.Deleting,
            "deleted" => EphemeralSandboxState.Deleted,
            "delete_failed_pending_retry" => EphemeralSandboxState.DeleteFailedPendingRetry,
            _ => EphemeralSandboxState.Active
        };

    private static void AddParam(DbCommand cmd, string name, object? value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }
}

/// <summary>
/// Issues and verifies generation-bound deletion receipts exclusively for ephemeral builder and hygiene-child
/// sandboxes recorded in <see cref="IEphemeralSandboxRegistry"/> with <c>ZeroHostedWork == true</c> (T19-H10).
/// Composes with S04b's evacuation verifier via <see cref="CompositeDeletionReceiptVerifier"/> and rejects
/// every unregistered or production sandbox fail-closed.
/// </summary>
public sealed class EphemeralDeletionReceiptVerifier
    : IGenerationBoundDeletionReceiptVerifier,
      ISupplementalDeletionReceiptVerifier,
      IBuilderDeletionReceiptIssuer
{
    private readonly IEphemeralSandboxRegistry _registry;
    private readonly TimeProvider _timeProvider;

    public EphemeralDeletionReceiptVerifier(
        IEphemeralSandboxRegistry registry,
        TimeProvider? timeProvider = null)
    {
        _registry = registry ?? throw new ArgumentNullException(nameof(registry));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async ValueTask<DeletionReceiptId> IssueEphemeralReceiptAsync(
        SandboxId sandboxId,
        SandboxExternalId externalId,
        string purpose,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(sandboxId.Value) || string.IsNullOrWhiteSpace(externalId.Value))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                "Cannot issue ephemeral deletion receipt without valid SandboxId and SandboxExternalId.");
        }

        if (!EphemeralSandboxPurposes.IsAllowed(purpose))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                $"Cannot issue ephemeral deletion receipt for disallowed purpose '{purpose}'.");
        }

        EphemeralSandboxRecord? existing = await _registry.GetByExternalIdAsync(externalId, ct).ConfigureAwait(false);
        if (existing is null)
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                $"Refused to issue ephemeral deletion receipt for unregistered sandbox '{externalId.Value}'.");
        }

        if (existing.LocalId != sandboxId ||
            !existing.ZeroHostedWork ||
            existing.Generation.Value <= 0 ||
            !EphemeralSandboxPurposes.IsAllowed(existing.Purpose))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                default,
                $"Refused to issue ephemeral deletion receipt for '{externalId.Value}': registry identity, generation, purpose, or ZeroHostedWork invariant mismatch.");
        }

        DeletionReceiptId candidateReceipt = ComputeGenerationBoundReceiptId(existing);
        EphemeralSandboxRecord? bound = await _registry
            .MarkDeletingAndBindReceiptAsync(externalId, candidateReceipt, _timeProvider.GetUtcNow(), ct)
            .ConfigureAwait(false);

        if (bound is null || bound.IssuedReceiptId is not { } issued || string.IsNullOrWhiteSpace(issued.Value))
        {
            throw new Agent37DeletionRefusedException(
                externalId,
                candidateReceipt,
                $"Failed to transition registered ephemeral sandbox '{externalId.Value}' into Deleting state.");
        }

        return issued;
    }

    public async Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct)
    {
        DeletionReceiptVerification auth = await VerifyAuthorizationAsync(id, receiptId, ct).ConfigureAwait(false);
        return CompositeDeletionReceiptVerifier.IsValidBoundAuthorization(id, auth);
    }

    public async Task<DeletionReceiptVerification> VerifyAuthorizationAsync(
        SandboxExternalId id,
        DeletionReceiptId receiptId,
        CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(id.Value) || string.IsNullOrWhiteSpace(receiptId.Value))
            return DeletionReceiptVerification.Rejected(id, "SandboxExternalId and DeletionReceiptId are required.");

        EphemeralSandboxRecord? record = await _registry.GetByExternalIdAsync(id, ct).ConfigureAwait(false);
        if (record is null)
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Sandbox '{id.Value}' is not a registered ephemeral builder/hygiene sandbox.");
        }

        if (!record.ZeroHostedWork)
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Sandbox '{id.Value}' does not satisfy ZeroHostedWork == true.");
        }

        if (record.Generation.Value <= 0 || string.IsNullOrWhiteSpace(record.LocalId.Value))
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Ephemeral sandbox '{id.Value}' is missing valid LocalId or Generation.");
        }

        if (!EphemeralSandboxPurposes.IsAllowed(record.Purpose))
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Ephemeral sandbox '{id.Value}' purpose '{record.Purpose}' is not allowed.");
        }

        if (record.State is not (EphemeralSandboxState.Deleting or EphemeralSandboxState.DeleteFailedPendingRetry))
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"Ephemeral sandbox '{id.Value}' is in state '{record.State}' (must be Deleting).");
        }

        if (record.IssuedReceiptId is not { } expectedReceipt || expectedReceipt != receiptId)
        {
            return DeletionReceiptVerification.Rejected(
                id,
                $"DeletionReceiptId '{receiptId.Value}' does not match the generation-bound ephemeral receipt for '{id.Value}'.");
        }

        return DeletionReceiptVerification.Verified(
            sandboxId: record.LocalId,
            externalId: record.ExternalId,
            generation: record.Generation,
            state: SandboxState.Deleting,
            isEphemeral: true);
    }

    private static DeletionReceiptId ComputeGenerationBoundReceiptId(EphemeralSandboxRecord record)
    {
        string seed = string.Create(
            CultureInfo.InvariantCulture,
            $"ephemeral:{record.Purpose}:{record.LocalId.Value}:{record.ExternalId.Value}:{record.Generation.Value}");
        string hash = Sha256Digest.Compute(seed).Value[..32];
        return new DeletionReceiptId($"ephemeral-{record.Purpose}-{hash}");
    }
}
