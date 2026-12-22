using System.Data.Common;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using static Noe.Sandboxes.SqliteSandboxStoreBase;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// SQLite-backed <see cref="IBudgetStore"/> persistence hook compatible with <c>noe.db</c>'s
/// <c>budget_reservations</c> schema and <see cref="ISqliteWriteExecutor"/> single-writer group-commit actor,
/// as well as standalone SQLite file paths for isolated tests and tooling.
/// All USD figures are stored as exact invariant-culture decimal <c>TEXT</c> values (zero floating-point drift).
/// </summary>
public sealed partial class SqliteBudgetStore : IBudgetStore, IAsyncDisposable, IDisposable
{
    private const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS budget_reservations (
            reservation_id TEXT PRIMARY KEY,
            project_id     TEXT NOT NULL,
            thread_id      TEXT,
            sandbox_id     TEXT,
            reserved_usd   TEXT NOT NULL,
            actual_usd     TEXT,
            purpose        TEXT NOT NULL,
            state          TEXT NOT NULL,
            authority_term INTEGER NOT NULL,
            created_at_ms  INTEGER NOT NULL,
            expires_at_ms  INTEGER NOT NULL,
            settled_at_ms  INTEGER
        );
        CREATE INDEX IF NOT EXISTS ix_budget_reservations_project_state ON budget_reservations (project_id, state);
        CREATE INDEX IF NOT EXISTS ix_budget_reservations_expires_at ON budget_reservations (expires_at_ms);

        CREATE TABLE IF NOT EXISTS budget_reservation_meta (
            reservation_id  TEXT PRIMARY KEY,
            period_key      TEXT NOT NULL,
            idempotency_key TEXT,
            released_at_ms  INTEGER
        );
        CREATE INDEX IF NOT EXISTS ix_budget_reservation_meta_idem ON budget_reservation_meta (idempotency_key)
            WHERE idempotency_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS ix_budget_reservation_meta_period ON budget_reservation_meta (period_key);

        CREATE TABLE IF NOT EXISTS budget_accruals (
            accrual_id     TEXT PRIMARY KEY,
            period_key     TEXT NOT NULL,
            sandbox_id     TEXT,
            reservation_id TEXT,
            compute_usd    TEXT NOT NULL,
            disk_usd       TEXT NOT NULL,
            snapshot_usd   TEXT NOT NULL,
            token_usd      TEXT NOT NULL,
            recorded_at_ms INTEGER NOT NULL,
            note           TEXT
        );
        CREATE INDEX IF NOT EXISTS ix_budget_accruals_period ON budget_accruals (period_key);

        CREATE TABLE IF NOT EXISTS budget_storage_commitments (
            kind          TEXT NOT NULL,
            resource_id   TEXT NOT NULL,
            size_gb       TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (kind, resource_id)
        );

        CREATE TABLE IF NOT EXISTS budget_period_state (
            singleton_id    INTEGER PRIMARY KEY CHECK (singleton_id = 1),
            period_key      TEXT NOT NULL,
            period_start_ms INTEGER NOT NULL,
            period_end_ms   INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS budget_reconciliations (
            period_key              TEXT PRIMARY KEY,
            period_start_ms         INTEGER NOT NULL,
            period_end_ms           INTEGER NOT NULL,
            monthly_budget_usd      TEXT NOT NULL,
            soft_cap_pct            INTEGER NOT NULL,
            dispatch_cap_pct        INTEGER NOT NULL,
            disk_rate_usd           TEXT NOT NULL,
            snapshot_rate_usd       TEXT NOT NULL,
            accrued_compute_usd     TEXT NOT NULL,
            accrued_disk_usd        TEXT NOT NULL,
            accrued_snapshot_usd    TEXT NOT NULL,
            accrued_token_usd       TEXT NOT NULL,
            committed_floor_usd     TEXT NOT NULL,
            carry_over_reserved_usd TEXT NOT NULL,
            settled_count           INTEGER NOT NULL,
            expired_count           INTEGER NOT NULL,
            released_count          INTEGER NOT NULL,
            reconciled_at_ms        INTEGER NOT NULL
        );
        """;

    private readonly SqliteSandboxStoreBase _db;

    /// <summary>
    /// Creates a SQLite budget store integrated with <c>noe.db</c>'s <see cref="ISqliteWriteExecutor"/>.
    /// </summary>
    public SqliteBudgetStore(ISqliteWriteExecutor writeExecutor)
    {
        _db = new SqliteSandboxStoreBase(writeExecutor, SchemaSql);
    }

    /// <summary>
    /// Creates a standalone SQLite budget store backed by a SQLite database file path.
    /// </summary>
    public SqliteBudgetStore(string databasePath)
    {
        _db = new SqliteSandboxStoreBase(databasePath, SchemaSql);
    }

    public ValueTask InitializeSchemaAsync(CancellationToken ct = default) =>
        _db.EnsureSchemaInitializedAsync(ct);

    public ValueTask<BudgetStoreSnapshotResult> GetSnapshotAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            var (activePeriod, rolledOver) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var snapshot = await BuildSnapshotAsync(conn, tx, activePeriod, policy, nowUtc, token).ConfigureAwait(false);
            return new BudgetStoreSnapshotResult(snapshot, rolledOver);
        }, ct);
    }

    public ValueTask<BudgetStoreAccrualResult> RecordAccrualAsync(
        SandboxCostEstimate accrual,
        SandboxId? sandboxId,
        string? note,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(accrual);
        ArgumentNullException.ThrowIfNull(policy);

        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            var (activePeriod, rolledOver) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var previousState = (await BuildSnapshotAsync(conn, tx, activePeriod, policy, nowUtc, token).ConfigureAwait(false)).State;
            var utcNow = nowUtc.ToUniversalTime();

            var record = new BudgetAccrualRecord(
                AccrualId: Guid.CreateVersion7().ToString("D"),
                PeriodKey: activePeriod.PeriodKey,
                SandboxId: sandboxId,
                ReservationId: null,
                Cost: accrual,
                RecordedAtUtc: utcNow,
                Note: note);

            await InsertAccrualAsync(conn, tx, record, token).ConfigureAwait(false);
            var postSnapshot = await BuildSnapshotAsync(conn, tx, activePeriod, policy, utcNow, token).ConfigureAwait(false);

            return new BudgetStoreAccrualResult(record, postSnapshot, previousState, rolledOver);
        }, ct);
    }

    public ValueTask UpsertDiskCommitmentAsync(
        SandboxId sandboxId,
        int diskGb,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            if (diskGb == 0)
            {
                await DeleteCommitmentAsync(conn, tx, "disk", sandboxId.Value, token).ConfigureAwait(false);
            }
            else
            {
                await UpsertCommitmentAsync(conn, tx, "disk", sandboxId.Value, FormatDecimal(diskGb), nowUtc, token).ConfigureAwait(false);
            }

            return true;
        }, ct).AsValueTaskVoid();
    }

    public ValueTask<bool> RemoveDiskCommitmentAsync(SandboxId sandboxId, CancellationToken ct) =>
        _db.ExecuteInTransactionAsync(
            (conn, tx, token) => DeleteCommitmentAsync(conn, tx, "disk", sandboxId.Value, token),
            ct);

    public ValueTask UpsertSnapshotCommitmentAsync(
        SnapshotId snapshotId,
        decimal snapshotGb,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            if (snapshotGb == 0m)
            {
                await DeleteCommitmentAsync(conn, tx, "snapshot", snapshotId.Value, token).ConfigureAwait(false);
            }
            else
            {
                await UpsertCommitmentAsync(conn, tx, "snapshot", snapshotId.Value, FormatDecimal(snapshotGb), nowUtc, token).ConfigureAwait(false);
            }

            return true;
        }, ct).AsValueTaskVoid();
    }

    public ValueTask<bool> RemoveSnapshotCommitmentAsync(SnapshotId snapshotId, CancellationToken ct) =>
        _db.ExecuteInTransactionAsync(
            (conn, tx, token) => DeleteCommitmentAsync(conn, tx, "snapshot", snapshotId.Value, token),
            ct);

    public ValueTask<IReadOnlyList<BudgetAccrualRecord>> GetAccrualsAsync(
        string? periodKey,
        CancellationToken ct) =>
        _db.ExecuteReadOnlyAsync(async (conn, tx, token) =>
        {
            var list = new List<BudgetAccrualRecord>();
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            if (periodKey is null)
            {
                cmd.CommandText = """
                    SELECT accrual_id, period_key, sandbox_id, reservation_id,
                           compute_usd, disk_usd, snapshot_usd, token_usd, recorded_at_ms, note
                    FROM budget_accruals
                    ORDER BY recorded_at_ms ASC;
                    """;
            }
            else
            {
                cmd.CommandText = """
                    SELECT accrual_id, period_key, sandbox_id, reservation_id,
                           compute_usd, disk_usd, snapshot_usd, token_usd, recorded_at_ms, note
                    FROM budget_accruals
                    WHERE period_key = @periodKey
                    ORDER BY recorded_at_ms ASC;
                    """;
                AddParam(cmd, "@periodKey", periodKey);
            }

            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                list.Add(new BudgetAccrualRecord(
                    AccrualId: reader.GetString(0),
                    PeriodKey: reader.GetString(1),
                    SandboxId: reader.IsDBNull(2) ? null : new SandboxId(reader.GetString(2)),
                    ReservationId: reader.IsDBNull(3) ? null : new LeaseId(reader.GetString(3)),
                    Cost: new SandboxCostEstimate(
                        ReadDecimal(reader, 4),
                        ReadDecimal(reader, 5),
                        ReadDecimal(reader, 6),
                        ReadDecimal(reader, 7)),
                    RecordedAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)),
                    Note: reader.IsDBNull(9) ? null : reader.GetString(9)));
            }

            return (IReadOnlyList<BudgetAccrualRecord>)list;
        }, ct);

    public void Dispose() => _db.Dispose();

    public ValueTask DisposeAsync() => _db.DisposeAsync();

    private static async ValueTask InsertAccrualAsync(
        DbConnection conn,
        DbTransaction tx,
        BudgetAccrualRecord record,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO budget_accruals (
                accrual_id, period_key, sandbox_id, reservation_id,
                compute_usd, disk_usd, snapshot_usd, token_usd, recorded_at_ms, note
            )
            VALUES (
                @id, @periodKey, @sandboxId, @reservationId,
                @computeUsd, @diskUsd, @snapshotUsd, @tokenUsd, @recordedAtMs, @note
            );
            """;
        AddParam(cmd, "@id", record.AccrualId);
        AddParam(cmd, "@periodKey", record.PeriodKey);
        AddParam(cmd, "@sandboxId", record.SandboxId?.Value);
        AddParam(cmd, "@reservationId", record.ReservationId?.Value);
        AddParam(cmd, "@computeUsd", FormatDecimal(record.Cost.ComputeUsd));
        AddParam(cmd, "@diskUsd", FormatDecimal(record.Cost.DiskUsd));
        AddParam(cmd, "@snapshotUsd", FormatDecimal(record.Cost.SnapshotUsd));
        AddParam(cmd, "@tokenUsd", FormatDecimal(record.Cost.TokenUsd));
        AddParam(cmd, "@recordedAtMs", record.RecordedAtUtc.ToUnixTimeMilliseconds());
        AddParam(cmd, "@note", record.Note);
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async ValueTask UpsertCommitmentAsync(
        DbConnection conn,
        DbTransaction tx,
        string kind,
        string resourceId,
        string sizeGbText,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO budget_storage_commitments (kind, resource_id, size_gb, updated_at_ms)
            VALUES (@kind, @resourceId, @sizeGb, @updatedAtMs)
            ON CONFLICT (kind, resource_id) DO UPDATE SET
                size_gb = excluded.size_gb,
                updated_at_ms = excluded.updated_at_ms;
            """;
        AddParam(cmd, "@kind", kind);
        AddParam(cmd, "@resourceId", resourceId);
        AddParam(cmd, "@sizeGb", sizeGbText);
        AddParam(cmd, "@updatedAtMs", nowUtc.ToUniversalTime().ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async ValueTask<bool> DeleteCommitmentAsync(
        DbConnection conn,
        DbTransaction tx,
        string kind,
        string resourceId,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            DELETE FROM budget_storage_commitments
            WHERE kind = @kind AND resource_id = @resourceId;
            """;
        AddParam(cmd, "@kind", kind);
        AddParam(cmd, "@resourceId", resourceId);
        return await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false) > 0;
    }

    private static async ValueTask<SandboxBudgetSnapshot> BuildSnapshotAsync(
        DbConnection conn,
        DbTransaction tx,
        BillingPeriod period,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var (compute, disk, snapshot, token) = await SumAccrualsAsync(conn, tx, period.PeriodKey, ct).ConfigureAwait(false);
        decimal activeReserved = await SumActiveReservationsAsync(conn, tx, ct).ConfigureAwait(false);
        decimal committedFloor = await ComputeCommittedFloorAsync(conn, tx, policy, ct).ConfigureAwait(false);

        return new SandboxBudgetSnapshot(
            PeriodStartUtc: period.StartUtc,
            PeriodEndUtc: period.EndUtc,
            Policy: policy,
            AccruedComputeUsd: compute,
            AccruedDiskUsd: disk,
            AccruedSnapshotUsd: snapshot,
            AccruedTokenUsd: token,
            ActiveReservedUsd: activeReserved,
            CommittedMonthlyFloorUsd: committedFloor,
            CapturedAtUtc: nowUtc.ToUniversalTime());
    }

    private static async ValueTask<(decimal Compute, decimal Disk, decimal Snapshot, decimal Token)> SumAccrualsAsync(
        DbConnection conn,
        DbTransaction tx,
        string periodKey,
        CancellationToken ct)
    {
        decimal compute = 0m;
        decimal disk = 0m;
        decimal snapshot = 0m;
        decimal token = 0m;

        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT compute_usd, disk_usd, snapshot_usd, token_usd
            FROM budget_accruals
            WHERE period_key = @periodKey;
            """;
        AddParam(cmd, "@periodKey", periodKey);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            compute += ReadDecimal(reader, 0);
            disk += ReadDecimal(reader, 1);
            snapshot += ReadDecimal(reader, 2);
            token += ReadDecimal(reader, 3);
        }

        return (compute, disk, snapshot, token);
    }

    private static async ValueTask<decimal> ComputeCommittedFloorAsync(
        DbConnection conn,
        DbTransaction tx,
        SandboxBudgetPolicy policy,
        CancellationToken ct)
    {
        decimal totalDiskGb = 0m;
        decimal totalSnapshotGb = 0m;

        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT kind, size_gb FROM budget_storage_commitments;";
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            string kind = reader.GetString(0);
            decimal sizeGb = ReadDecimal(reader, 1);
            if (string.Equals(kind, "disk", StringComparison.Ordinal))
                totalDiskGb += sizeGb;
            else if (string.Equals(kind, "snapshot", StringComparison.Ordinal))
                totalSnapshotGb += sizeGb;
        }

        decimal diskFloor = Math.Round(totalDiskGb * policy.DiskUsdPerGbMonth, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        decimal snapshotFloor = Math.Round(totalSnapshotGb * policy.SnapshotUsdPerGbMonth, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        return diskFloor + snapshotFloor;
    }
}
