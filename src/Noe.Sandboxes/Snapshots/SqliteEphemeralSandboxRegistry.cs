using System.Data.Common;
using Noe.Abstractions.Queues;
using Noe.Primitives;
using static Noe.Sandboxes.SqliteSandboxStoreBase;

namespace Noe.Sandboxes.Snapshots;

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

    private readonly SqliteSandboxStoreBase _db;

    public SqliteEphemeralSandboxRegistry(ISqliteWriteExecutor writeExecutor)
    {
        _db = new SqliteSandboxStoreBase(writeExecutor, SchemaSql);
    }

    public SqliteEphemeralSandboxRegistry(string databasePath)
    {
        _db = new SqliteSandboxStoreBase(databasePath, SchemaSql);
    }

    public async ValueTask RegisterAsync(EphemeralSandboxRecord record, CancellationToken ct = default)
    {
        InMemoryEphemeralSandboxRegistry.ValidateRegistrationRecord(record);

        await _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

        return _db.ExecuteReadOnlyAsync(
            (conn, tx, token) => ReadByExternalId_NoLockAsync(conn, tx, externalId, token),
            ct);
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

        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

        await _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

        await _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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
        _db.ExecuteReadOnlyAsync(async (conn, tx, token) =>
        {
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

    public void Dispose() => _db.Dispose();

    public ValueTask DisposeAsync() => _db.DisposeAsync();

    private static async ValueTask<EphemeralSandboxRecord?> ReadByExternalId_NoLockAsync(
        DbConnection conn,
        DbTransaction? tx,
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
}
