using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// SQLite-backed <see cref="IBudgetStore"/> persistence hook compatible with <c>noe.db</c>'s
/// <c>budget_reservations</c> schema and <see cref="ISqliteWriteExecutor"/> single-writer group-commit actor,
/// as well as standalone SQLite file paths for isolated tests and tooling.
/// All USD figures are stored as exact invariant-culture decimal <c>TEXT</c> values (zero floating-point drift).
/// </summary>
public sealed class SqliteBudgetStore : IBudgetStore, IAsyncDisposable, IDisposable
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

    private readonly ISqliteWriteExecutor? _writeExecutor;
    private readonly SqliteConnection? _ownedConnection;
    private readonly SemaphoreSlim _standaloneGate = new(1, 1);
    private bool _schemaInitialized;
    private bool _disposed;

    /// <summary>
    /// Creates a SQLite budget store integrated with <c>noe.db</c>'s <see cref="ISqliteWriteExecutor"/>.
    /// </summary>
    public SqliteBudgetStore(ISqliteWriteExecutor writeExecutor)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
    }

    /// <summary>
    /// Creates a standalone SQLite budget store backed by a SQLite database file path.
    /// </summary>
    public SqliteBudgetStore(string databasePath)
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

    public ValueTask InitializeSchemaAsync(CancellationToken ct = default) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            return true;
        }, ct).AsValueTaskVoid();

    public ValueTask<BudgetStoreSnapshotResult> GetSnapshotAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            var (activePeriod, rolledOver) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var snapshot = await BuildSnapshotAsync(conn, tx, activePeriod, policy, nowUtc, token).ConfigureAwait(false);
            return new BudgetStoreSnapshotResult(snapshot, rolledOver);
        }, ct);
    }

    public ValueTask<BudgetStoreReserveResult> ReserveAtomicAsync(
        BudgetReservationRequest request,
        BudgetReservationOptions options,
        SandboxBudgetPolicy policy,
        bool deferBackgroundAtSoftCap,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(policy);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            var (activePeriod, rolledOver) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var previousSnapshot = await BuildSnapshotAsync(conn, tx, activePeriod, policy, nowUtc, token).ConfigureAwait(false);
            var previousState = previousSnapshot.State;

            string? effectiveKey = InMemoryBudgetStore.ResolveIdempotencyKey(request, options);
            if (effectiveKey is not null)
            {
                var existing = await FindActiveReservationByIdempotencyKeyAsync(conn, tx, effectiveKey, token).ConfigureAwait(false);
                if (existing is not null)
                {
                    if (!InMemoryBudgetStore.MatchesReservationRequest(existing, request))
                    {
                        var conflictError = new NoeError(
                            NoeErrorCode.IdempotencyConflict,
                            $"Active budget reservation for key '{effectiveKey}' has different request parameters.");
                        var conflictDecision = new BudgetReservationDecision(
                            BudgetReservationDecisionKind.Denied,
                            previousState,
                            Reservation: null,
                            previousSnapshot,
                            WasIdempotentReplay: false,
                            WarningMessage: null,
                            Error: conflictError);
                        return new BudgetStoreReserveResult(conflictDecision, previousState, rolledOver);
                    }

                    var replayKind = previousState == SandboxBudgetState.Nominal
                        ? BudgetReservationDecisionKind.Allowed
                        : BudgetReservationDecisionKind.AllowedWithWarning;
                    string? replayWarning = replayKind == BudgetReservationDecisionKind.AllowedWithWarning
                        ? InMemoryBudgetStore.FormatWarningMessage(previousSnapshot, options)
                        : null;

                    return new BudgetStoreReserveResult(
                        new BudgetReservationDecision(
                            replayKind,
                            previousState,
                            existing,
                            previousSnapshot,
                            WasIdempotentReplay: true,
                            WarningMessage: replayWarning),
                        previousState,
                        rolledOver);
                }
            }

            decimal currentProjected = previousSnapshot.ProjectedUsd;
            decimal projectedAfter = currentProjected + request.ReservedUsd;

            if (!options.IsEmergencyLifecycle)
            {
                if (currentProjected >= policy.DispatchCapUsd || projectedAfter > policy.DispatchCapUsd)
                {
                    string reason = string.Create(
                        CultureInfo.InvariantCulture,
                        $"Sandbox budget dispatch cap (${policy.DispatchCapUsd:F2}) exceeded: projected ${currentProjected:F2} + requested ${request.ReservedUsd:F2} = ${projectedAfter:F2}.");
                    var denied = new BudgetReservationDecision(
                        BudgetReservationDecisionKind.Denied,
                        SandboxBudgetState.DispatchCapReached,
                        Reservation: null,
                        previousSnapshot,
                        WasIdempotentReplay: false,
                        WarningMessage: null,
                        Error: new NoeError(NoeErrorCode.BudgetExceeded, reason));
                    return new BudgetStoreReserveResult(denied, previousState, rolledOver);
                }

                if (deferBackgroundAtSoftCap &&
                    options.WorkClass == BudgetWorkClass.Background &&
                    projectedAfter >= policy.SoftCapUsd)
                {
                    string reason = string.Create(
                        CultureInfo.InvariantCulture,
                        $"Sandbox budget soft cap (${policy.SoftCapUsd:F2}, {policy.SoftCapPercent}%) reached; background dispatch deferred at projected ${projectedAfter:F2}.");
                    var deferred = new BudgetReservationDecision(
                        BudgetReservationDecisionKind.Denied,
                        SandboxBudgetState.SoftCapReached,
                        Reservation: null,
                        previousSnapshot,
                        WasIdempotentReplay: false,
                        WarningMessage: reason,
                        Error: new NoeError(NoeErrorCode.BudgetExceeded, reason));
                    return new BudgetStoreReserveResult(deferred, previousState, rolledOver);
                }
            }

            var utcNow = nowUtc.ToUniversalTime();
            var reservation = new BudgetReservation(
                ReservationId: LeaseId.New(),
                ProjectId: request.ProjectId,
                ThreadId: request.ThreadId,
                SandboxId: request.SandboxId,
                ReservedUsd: request.ReservedUsd,
                AuthorityTerm: request.AuthorityTerm,
                CreatedAtUtc: utcNow,
                ExpiresAtUtc: utcNow + request.Ttl,
                Purpose: request.Purpose);

            await InsertReservationAsync(conn, tx, reservation, activePeriod.PeriodKey, effectiveKey, token).ConfigureAwait(false);

            var postSnapshot = await BuildSnapshotAsync(conn, tx, activePeriod, policy, utcNow, token).ConfigureAwait(false);
            var postState = postSnapshot.State;
            var decisionKind = postState == SandboxBudgetState.Nominal
                ? BudgetReservationDecisionKind.Allowed
                : BudgetReservationDecisionKind.AllowedWithWarning;
            string? warning = decisionKind == BudgetReservationDecisionKind.AllowedWithWarning
                ? InMemoryBudgetStore.FormatWarningMessage(postSnapshot, options)
                : null;

            return new BudgetStoreReserveResult(
                new BudgetReservationDecision(
                    decisionKind,
                    postState,
                    reservation,
                    postSnapshot,
                    WasIdempotentReplay: false,
                    WarningMessage: warning),
                previousState,
                rolledOver);
        }, ct);
    }

    public ValueTask<BudgetStoreSettleResult> SettleAtomicAsync(
        LeaseId reservationId,
        SandboxCostEstimate actualCost,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actualCost);
        ArgumentNullException.ThrowIfNull(policy);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            var (activePeriod, rolledOver) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var previousState = (await BuildSnapshotAsync(conn, tx, activePeriod, policy, nowUtc, token).ConfigureAwait(false)).State;

            var existing = await GetReservationByIdAsync(conn, tx, reservationId, token).ConfigureAwait(false);
            if (existing is null)
            {
                return new BudgetStoreSettleResult(
                    NoeResult<BudgetSettlementResult>.Failure(
                        NoeErrorCode.NotFound,
                        $"Budget reservation '{reservationId}' was not found."),
                    previousState,
                    rolledOver);
            }

            if (existing.State is BudgetReservationState.Settled or BudgetReservationState.Released)
            {
                return new BudgetStoreSettleResult(
                    NoeResult<BudgetSettlementResult>.Failure(
                        NoeErrorCode.Conflict,
                        $"Budget reservation '{reservationId}' is already {existing.State.ToString().ToLowerInvariant()}."),
                    previousState,
                    rolledOver);
            }

            bool wasExpired = existing.State == BudgetReservationState.Expired;
            var utcNow = nowUtc.ToUniversalTime();

            await using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = """
                    UPDATE budget_reservations
                    SET state = 'settled',
                        actual_usd = @actualUsd,
                        settled_at_ms = @settledAtMs
                    WHERE reservation_id = @id;
                    """;
                AddParam(cmd, "@actualUsd", FormatDecimal(actualCost.TotalUsd));
                AddParam(cmd, "@settledAtMs", utcNow.ToUnixTimeMilliseconds());
                AddParam(cmd, "@id", reservationId.Value);
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            var accrual = new BudgetAccrualRecord(
                AccrualId: Guid.CreateVersion7().ToString("D"),
                PeriodKey: activePeriod.PeriodKey,
                SandboxId: existing.Reservation.SandboxId,
                ReservationId: reservationId,
                Cost: actualCost,
                RecordedAtUtc: utcNow,
                Note: $"settle:{existing.Reservation.Purpose}");
            await InsertAccrualAsync(conn, tx, accrual, token).ConfigureAwait(false);

            var postSnapshot = await BuildSnapshotAsync(conn, tx, activePeriod, policy, utcNow, token).ConfigureAwait(false);
            decimal deltaUsd = actualCost.TotalUsd - existing.Reservation.ReservedUsd;

            var settlement = new BudgetSettlementResult(
                ReservationId: reservationId,
                ReservedUsd: existing.Reservation.ReservedUsd,
                ActualCost: actualCost,
                DeltaUsd: deltaUsd,
                WasExpiredBeforeSettle: wasExpired,
                SettledAtUtc: utcNow,
                Snapshot: postSnapshot);

            return new BudgetStoreSettleResult(
                NoeResult<BudgetSettlementResult>.Success(settlement),
                previousState,
                rolledOver);
        }, ct);
    }

    public ValueTask<bool> ReleaseAtomicAsync(
        LeaseId reservationId,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);

            var utcNow = nowUtc.ToUniversalTime();
            int updated;
            await using (var cmd = conn.CreateCommand())
            {
                cmd.Transaction = tx;
                cmd.CommandText = """
                    UPDATE budget_reservations
                    SET state = 'released'
                    WHERE reservation_id = @id AND state = 'active';
                    """;
                AddParam(cmd, "@id", reservationId.Value);
                updated = await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            if (updated == 0)
                return false;

            await using (var meta = conn.CreateCommand())
            {
                meta.Transaction = tx;
                meta.CommandText = """
                    UPDATE budget_reservation_meta
                    SET released_at_ms = @releasedAtMs
                    WHERE reservation_id = @id;
                    """;
                AddParam(meta, "@releasedAtMs", utcNow.ToUnixTimeMilliseconds());
                AddParam(meta, "@id", reservationId.Value);
                await meta.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            }

            return true;
        }, ct);
    }

    public ValueTask<bool> ExtendAtomicAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        DateTimeOffset? minimumExpiresAtUtc,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);

        if (additionalTtl < TimeSpan.Zero || (additionalTtl == TimeSpan.Zero && minimumExpiresAtUtc is null))
            return ValueTask.FromResult(false);

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);

            var existing = await GetReservationByIdAsync(conn, tx, reservationId, token).ConfigureAwait(false);
            if (existing is null || existing.State != BudgetReservationState.Active)
                return false;

            var utcNow = nowUtc.ToUniversalTime();
            var targetExpiry = existing.Reservation.ExpiresAtUtc + additionalTtl;
            if (minimumExpiresAtUtc is { } minExpiry)
            {
                var utcMin = minExpiry.ToUniversalTime();
                if (utcMin > targetExpiry)
                    targetExpiry = utcMin;
            }

            if (targetExpiry <= utcNow)
                return false;

            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE budget_reservations
                SET expires_at_ms = @newExpiresAtMs
                WHERE reservation_id = @id AND state = 'active';
                """;
            AddParam(cmd, "@newExpiresAtMs", targetExpiry.ToUnixTimeMilliseconds());
            AddParam(cmd, "@id", reservationId.Value);

            return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false) > 0;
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

        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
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
        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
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
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            return await DeleteCommitmentAsync(conn, tx, "disk", sandboxId.Value, token).ConfigureAwait(false);
        }, ct);

    public ValueTask UpsertSnapshotCommitmentAsync(
        SnapshotId snapshotId,
        decimal snapshotGb,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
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
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            return await DeleteCommitmentAsync(conn, tx, "snapshot", snapshotId.Value, token).ConfigureAwait(false);
        }, ct);

    public ValueTask<MonthlyBudgetReconciliation> ReconcilePeriodAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        return ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            var (activePeriod, _) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var summary = await BuildAndStoreReconciliationAsync(conn, tx, activePeriod, policy, nowUtc.ToUniversalTime(), token).ConfigureAwait(false);
            return summary;
        }, ct);
    }

    public ValueTask<IReadOnlyList<BudgetReservation>> GetActiveReservationsAsync(
        DateTimeOffset nowUtc,
        CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);
            await ReclaimExpiredAsync(conn, tx, nowUtc.ToUniversalTime(), token).ConfigureAwait(false);

            var list = new List<BudgetReservation>();
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT reservation_id, project_id, thread_id, sandbox_id, reserved_usd,
                       purpose, authority_term, created_at_ms, expires_at_ms
                FROM budget_reservations
                WHERE state = 'active'
                ORDER BY created_at_ms ASC;
                """;
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                list.Add(ReadReservation(reader));
            }

            return (IReadOnlyList<BudgetReservation>)list;
        }, ct);

    public ValueTask<IReadOnlyList<BudgetAccrualRecord>> GetAccrualsAsync(
        string? periodKey,
        CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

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
                        ParseDecimal(reader.GetString(4)),
                        ParseDecimal(reader.GetString(5)),
                        ParseDecimal(reader.GetString(6)),
                        ParseDecimal(reader.GetString(7))),
                    RecordedAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)),
                    Note: reader.IsDBNull(9) ? null : reader.GetString(9)));
            }

            return (IReadOnlyList<BudgetAccrualRecord>)list;
        }, ct);

    public ValueTask<IReadOnlyList<MonthlyBudgetReconciliation>> GetReconciliationsAsync(CancellationToken ct) =>
        ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            await EnsureSchema_NoLockAsync(conn, tx, token).ConfigureAwait(false);

            var list = new List<MonthlyBudgetReconciliation>();
            await using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = """
                SELECT period_key, period_start_ms, period_end_ms,
                       monthly_budget_usd, soft_cap_pct, dispatch_cap_pct, disk_rate_usd, snapshot_rate_usd,
                       accrued_compute_usd, accrued_disk_usd, accrued_snapshot_usd, accrued_token_usd,
                       committed_floor_usd, carry_over_reserved_usd,
                       settled_count, expired_count, released_count, reconciled_at_ms
                FROM budget_reconciliations
                ORDER BY period_start_ms ASC;
                """;
            await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
            while (await reader.ReadAsync(token).ConfigureAwait(false))
            {
                var policy = new SandboxBudgetPolicy(
                    MonthlyBudgetUsd: ParseDecimal(reader.GetString(3)),
                    SoftCapPercent: reader.GetInt32(4),
                    DispatchCapPercent: reader.GetInt32(5),
                    DiskUsdPerGbMonth: ParseDecimal(reader.GetString(6)),
                    SnapshotUsdPerGbMonth: ParseDecimal(reader.GetString(7)));

                list.Add(new MonthlyBudgetReconciliation(
                    PeriodKey: reader.GetString(0),
                    PeriodStartUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(1)),
                    PeriodEndUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(2)),
                    Policy: policy,
                    AccruedComputeUsd: ParseDecimal(reader.GetString(8)),
                    AccruedDiskUsd: ParseDecimal(reader.GetString(9)),
                    AccruedSnapshotUsd: ParseDecimal(reader.GetString(10)),
                    AccruedTokenUsd: ParseDecimal(reader.GetString(11)),
                    CommittedMonthlyFloorUsd: ParseDecimal(reader.GetString(12)),
                    CarryOverActiveReservedUsd: ParseDecimal(reader.GetString(13)),
                    SettledReservationCount: reader.GetInt32(14),
                    ExpiredReservationCount: reader.GetInt32(15),
                    ReleasedReservationCount: reader.GetInt32(16),
                    ReconciledAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(17))));
            }

            return (IReadOnlyList<MonthlyBudgetReconciliation>)list;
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

    private async ValueTask<T> ExecuteInTransactionAsync<T>(
        Func<DbConnection, DbTransaction, CancellationToken, ValueTask<T>> operation,
        CancellationToken ct)
    {
        ObjectDisposedException.ThrowIf(_disposed, this);

        if (_writeExecutor is not null)
        {
            return await _writeExecutor.ExecuteAsync(
                (unit, token) => operation(unit.Connection, unit.Transaction, token),
                ct).ConfigureAwait(false);
        }

        await _standaloneGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await using var tx = await _ownedConnection!.BeginTransactionAsync(ct).ConfigureAwait(false);
            var result = await operation(_ownedConnection, tx, ct).ConfigureAwait(false);
            await tx.CommitAsync(ct).ConfigureAwait(false);
            return result;
        }
        finally
        {
            _standaloneGate.Release();
        }
    }

    private async ValueTask EnsureSchema_NoLockAsync(DbConnection conn, DbTransaction tx, CancellationToken ct)
    {
        if (_schemaInitialized)
            return;

        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = SchemaSql;
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        _schemaInitialized = true;
    }

    private static async ValueTask<(BillingPeriod ActivePeriod, MonthlyBudgetReconciliation? RolledOver)> EnsureActivePeriodAndReclaimExpiredAsync(
        DbConnection conn,
        DbTransaction tx,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        var utcNow = nowUtc.ToUniversalTime();
        await ReclaimExpiredAsync(conn, tx, utcNow, ct).ConfigureAwait(false);

        var targetPeriod = BillingPeriod.FromTimestamp(utcNow);
        BillingPeriod? currentPeriod = null;

        await using (var select = conn.CreateCommand())
        {
            select.Transaction = tx;
            select.CommandText = "SELECT period_start_ms, period_end_ms FROM budget_period_state WHERE singleton_id = 1;";
            await using var reader = await select.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                currentPeriod = new BillingPeriod(
                    DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(0)),
                    DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(1)));
            }
        }

        if (currentPeriod is null)
        {
            await UpsertActivePeriodAsync(conn, tx, targetPeriod, ct).ConfigureAwait(false);
            return (targetPeriod, null);
        }

        if (currentPeriod.Value.PeriodKey == targetPeriod.PeriodKey)
            return (currentPeriod.Value, null);

        var rolledOver = await BuildAndStoreReconciliationAsync(conn, tx, currentPeriod.Value, policy, utcNow, ct).ConfigureAwait(false);
        await UpsertActivePeriodAsync(conn, tx, targetPeriod, ct).ConfigureAwait(false);
        return (targetPeriod, rolledOver);
    }

    private static async ValueTask UpsertActivePeriodAsync(
        DbConnection conn,
        DbTransaction tx,
        BillingPeriod period,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO budget_period_state (singleton_id, period_key, period_start_ms, period_end_ms)
            VALUES (1, @key, @startMs, @endMs)
            ON CONFLICT (singleton_id) DO UPDATE SET
                period_key = excluded.period_key,
                period_start_ms = excluded.period_start_ms,
                period_end_ms = excluded.period_end_ms;
            """;
        AddParam(cmd, "@key", period.PeriodKey);
        AddParam(cmd, "@startMs", period.StartUtc.ToUnixTimeMilliseconds());
        AddParam(cmd, "@endMs", period.EndUtc.ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async ValueTask ReclaimExpiredAsync(
        DbConnection conn,
        DbTransaction tx,
        DateTimeOffset utcNow,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            UPDATE budget_reservations
            SET state = 'expired'
            WHERE state = 'active' AND expires_at_ms <= @nowMs;
            """;
        AddParam(cmd, "@nowMs", utcNow.ToUnixTimeMilliseconds());
        await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async ValueTask<BudgetReservation?> FindActiveReservationByIdempotencyKeyAsync(
        DbConnection conn,
        DbTransaction tx,
        string idempotencyKey,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT r.reservation_id, r.project_id, r.thread_id, r.sandbox_id, r.reserved_usd,
                   r.purpose, r.authority_term, r.created_at_ms, r.expires_at_ms
            FROM budget_reservations AS r
            INNER JOIN budget_reservation_meta AS m ON m.reservation_id = r.reservation_id
            WHERE m.idempotency_key = @idem AND r.state = 'active'
            LIMIT 1;
            """;
        AddParam(cmd, "@idem", idempotencyKey);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await reader.ReadAsync(ct).ConfigureAwait(false) ? ReadReservation(reader) : null;
    }

    private static async ValueTask<BudgetReservationRecord?> GetReservationByIdAsync(
        DbConnection conn,
        DbTransaction tx,
        LeaseId reservationId,
        CancellationToken ct)
    {
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT r.reservation_id, r.project_id, r.thread_id, r.sandbox_id, r.reserved_usd,
                   r.purpose, r.authority_term, r.created_at_ms, r.expires_at_ms,
                   r.state, r.actual_usd, r.settled_at_ms,
                   m.period_key, m.idempotency_key, m.released_at_ms
            FROM budget_reservations AS r
            LEFT JOIN budget_reservation_meta AS m ON m.reservation_id = r.reservation_id
            WHERE r.reservation_id = @id;
            """;
        AddParam(cmd, "@id", reservationId.Value);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            return null;

        var reservation = ReadReservation(reader);
        var state = ParseReservationState(reader.GetString(9));
        decimal? actualUsd = reader.IsDBNull(10) ? null : ParseDecimal(reader.GetString(10));
        DateTimeOffset? settledAt = reader.IsDBNull(11) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(11));
        string periodKey = reader.IsDBNull(12)
            ? BillingPeriod.FromTimestamp(reservation.CreatedAtUtc).PeriodKey
            : reader.GetString(12);
        string? idemKey = reader.IsDBNull(13) ? null : reader.GetString(13);
        DateTimeOffset? releasedAt = reader.IsDBNull(14) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(14));

        return new BudgetReservationRecord(reservation, periodKey, idemKey, state, actualUsd, settledAt, releasedAt);
    }

    private static async ValueTask InsertReservationAsync(
        DbConnection conn,
        DbTransaction tx,
        BudgetReservation reservation,
        string periodKey,
        string? idempotencyKey,
        CancellationToken ct)
    {
        await using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO budget_reservations (
                    reservation_id, project_id, thread_id, sandbox_id, reserved_usd,
                    actual_usd, purpose, state, authority_term, created_at_ms, expires_at_ms, settled_at_ms
                )
                VALUES (
                    @id, @projectId, @threadId, @sandboxId, @reservedUsd,
                    NULL, @purpose, 'active', @authorityTerm, @createdAtMs, @expiresAtMs, NULL
                );
                """;
            AddParam(cmd, "@id", reservation.ReservationId.Value);
            AddParam(cmd, "@projectId", reservation.ProjectId.Value);
            AddParam(cmd, "@threadId", reservation.ThreadId?.Value);
            AddParam(cmd, "@sandboxId", reservation.SandboxId?.Value);
            AddParam(cmd, "@reservedUsd", FormatDecimal(reservation.ReservedUsd));
            AddParam(cmd, "@purpose", reservation.Purpose);
            AddParam(cmd, "@authorityTerm", reservation.AuthorityTerm.Value);
            AddParam(cmd, "@createdAtMs", reservation.CreatedAtUtc.ToUnixTimeMilliseconds());
            AddParam(cmd, "@expiresAtMs", reservation.ExpiresAtUtc.ToUnixTimeMilliseconds());
            await cmd.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        await using (var meta = conn.CreateCommand())
        {
            meta.Transaction = tx;
            meta.CommandText = """
                INSERT INTO budget_reservation_meta (reservation_id, period_key, idempotency_key, released_at_ms)
                VALUES (@id, @periodKey, @idem, NULL);
                """;
            AddParam(meta, "@id", reservation.ReservationId.Value);
            AddParam(meta, "@periodKey", periodKey);
            AddParam(meta, "@idem", idempotencyKey);
            await meta.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
    }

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

    private static async ValueTask<MonthlyBudgetReconciliation> BuildAndStoreReconciliationAsync(
        DbConnection conn,
        DbTransaction tx,
        BillingPeriod period,
        SandboxBudgetPolicy policy,
        DateTimeOffset reconciledAtUtc,
        CancellationToken ct)
    {
        var (compute, disk, snapshot, token) = await SumAccrualsAsync(conn, tx, period.PeriodKey, ct).ConfigureAwait(false);
        decimal carryOverReserved = await SumActiveReservationsAsync(conn, tx, ct).ConfigureAwait(false);
        decimal committedFloor = await ComputeCommittedFloorAsync(conn, tx, policy, ct).ConfigureAwait(false);

        int settledCount = 0;
        int expiredCount = 0;
        int releasedCount = 0;

        await using (var countsCmd = conn.CreateCommand())
        {
            countsCmd.Transaction = tx;
            countsCmd.CommandText = """
                SELECT r.state, COUNT(*)
                FROM budget_reservations AS r
                INNER JOIN budget_reservation_meta AS m ON m.reservation_id = r.reservation_id
                WHERE m.period_key = @periodKey
                GROUP BY r.state;
                """;
            AddParam(countsCmd, "@periodKey", period.PeriodKey);

            await using var reader = await countsCmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                string state = reader.GetString(0);
                int count = reader.GetInt32(1);
                switch (state)
                {
                    case "settled": settledCount = count; break;
                    case "expired": expiredCount = count; break;
                    case "released": releasedCount = count; break;
                }
            }
        }

        var summary = new MonthlyBudgetReconciliation(
            PeriodKey: period.PeriodKey,
            PeriodStartUtc: period.StartUtc,
            PeriodEndUtc: period.EndUtc,
            Policy: policy,
            AccruedComputeUsd: compute,
            AccruedDiskUsd: disk,
            AccruedSnapshotUsd: snapshot,
            AccruedTokenUsd: token,
            CommittedMonthlyFloorUsd: committedFloor,
            CarryOverActiveReservedUsd: carryOverReserved,
            SettledReservationCount: settledCount,
            ExpiredReservationCount: expiredCount,
            ReleasedReservationCount: releasedCount,
            ReconciledAtUtc: reconciledAtUtc);

        await using (var upsert = conn.CreateCommand())
        {
            upsert.Transaction = tx;
            upsert.CommandText = """
                INSERT INTO budget_reconciliations (
                    period_key, period_start_ms, period_end_ms,
                    monthly_budget_usd, soft_cap_pct, dispatch_cap_pct, disk_rate_usd, snapshot_rate_usd,
                    accrued_compute_usd, accrued_disk_usd, accrued_snapshot_usd, accrued_token_usd,
                    committed_floor_usd, carry_over_reserved_usd,
                    settled_count, expired_count, released_count, reconciled_at_ms
                )
                VALUES (
                    @periodKey, @startMs, @endMs,
                    @monthlyBudget, @softCapPct, @dispatchCapPct, @diskRate, @snapshotRate,
                    @compute, @disk, @snapshot, @token,
                    @floor, @carryOver,
                    @settled, @expired, @released, @reconciledAtMs
                )
                ON CONFLICT (period_key) DO UPDATE SET
                    monthly_budget_usd = excluded.monthly_budget_usd,
                    soft_cap_pct = excluded.soft_cap_pct,
                    dispatch_cap_pct = excluded.dispatch_cap_pct,
                    disk_rate_usd = excluded.disk_rate_usd,
                    snapshot_rate_usd = excluded.snapshot_rate_usd,
                    accrued_compute_usd = excluded.accrued_compute_usd,
                    accrued_disk_usd = excluded.accrued_disk_usd,
                    accrued_snapshot_usd = excluded.accrued_snapshot_usd,
                    accrued_token_usd = excluded.accrued_token_usd,
                    committed_floor_usd = excluded.committed_floor_usd,
                    carry_over_reserved_usd = excluded.carry_over_reserved_usd,
                    settled_count = excluded.settled_count,
                    expired_count = excluded.expired_count,
                    released_count = excluded.released_count,
                    reconciled_at_ms = excluded.reconciled_at_ms;
                """;
            AddParam(upsert, "@periodKey", summary.PeriodKey);
            AddParam(upsert, "@startMs", summary.PeriodStartUtc.ToUnixTimeMilliseconds());
            AddParam(upsert, "@endMs", summary.PeriodEndUtc.ToUnixTimeMilliseconds());
            AddParam(upsert, "@monthlyBudget", FormatDecimal(summary.Policy.MonthlyBudgetUsd));
            AddParam(upsert, "@softCapPct", summary.Policy.SoftCapPercent);
            AddParam(upsert, "@dispatchCapPct", summary.Policy.DispatchCapPercent);
            AddParam(upsert, "@diskRate", FormatDecimal(summary.Policy.DiskUsdPerGbMonth));
            AddParam(upsert, "@snapshotRate", FormatDecimal(summary.Policy.SnapshotUsdPerGbMonth));
            AddParam(upsert, "@compute", FormatDecimal(summary.AccruedComputeUsd));
            AddParam(upsert, "@disk", FormatDecimal(summary.AccruedDiskUsd));
            AddParam(upsert, "@snapshot", FormatDecimal(summary.AccruedSnapshotUsd));
            AddParam(upsert, "@token", FormatDecimal(summary.AccruedTokenUsd));
            AddParam(upsert, "@floor", FormatDecimal(summary.CommittedMonthlyFloorUsd));
            AddParam(upsert, "@carryOver", FormatDecimal(summary.CarryOverActiveReservedUsd));
            AddParam(upsert, "@settled", summary.SettledReservationCount);
            AddParam(upsert, "@expired", summary.ExpiredReservationCount);
            AddParam(upsert, "@released", summary.ReleasedReservationCount);
            AddParam(upsert, "@reconciledAtMs", summary.ReconciledAtUtc.ToUnixTimeMilliseconds());
            await upsert.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        return summary;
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
            compute += ParseDecimal(reader.GetString(0));
            disk += ParseDecimal(reader.GetString(1));
            snapshot += ParseDecimal(reader.GetString(2));
            token += ParseDecimal(reader.GetString(3));
        }

        return (compute, disk, snapshot, token);
    }

    private static async ValueTask<decimal> SumActiveReservationsAsync(
        DbConnection conn,
        DbTransaction tx,
        CancellationToken ct)
    {
        decimal total = 0m;
        await using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT reserved_usd FROM budget_reservations WHERE state = 'active';";
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            total += ParseDecimal(reader.GetString(0));
        }

        return total;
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
            decimal sizeGb = ParseDecimal(reader.GetString(1));
            if (string.Equals(kind, "disk", StringComparison.Ordinal))
                totalDiskGb += sizeGb;
            else if (string.Equals(kind, "snapshot", StringComparison.Ordinal))
                totalSnapshotGb += sizeGb;
        }

        decimal diskFloor = Math.Round(totalDiskGb * policy.DiskUsdPerGbMonth, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        decimal snapshotFloor = Math.Round(totalSnapshotGb * policy.SnapshotUsdPerGbMonth, SandboxCostCalculator.MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        return diskFloor + snapshotFloor;
    }

    private static BudgetReservation ReadReservation(DbDataReader reader) =>
        new(
            ReservationId: new LeaseId(reader.GetString(0)),
            ProjectId: new ProjectId(reader.GetString(1)),
            ThreadId: reader.IsDBNull(2) ? null : new ThreadId(reader.GetString(2)),
            SandboxId: reader.IsDBNull(3) ? null : new SandboxId(reader.GetString(3)),
            ReservedUsd: ParseDecimal(reader.GetString(4)),
            AuthorityTerm: new AuthorityTerm(reader.GetInt64(6)),
            CreatedAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7)),
            ExpiresAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)),
            Purpose: reader.GetString(5));

    private static BudgetReservationState ParseReservationState(string text) =>
        text switch
        {
            "active" => BudgetReservationState.Active,
            "settled" => BudgetReservationState.Settled,
            "released" => BudgetReservationState.Released,
            "expired" => BudgetReservationState.Expired,
            _ => BudgetReservationState.Expired
        };

    private static void AddParam(DbCommand cmd, string name, object? value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(param);
    }

    private static string FormatDecimal(decimal value) => value.ToString("G", CultureInfo.InvariantCulture);

    private static decimal ParseDecimal(string text) => decimal.Parse(text, NumberStyles.Number, CultureInfo.InvariantCulture);
}

internal static class ValueTaskExtensions
{
    public static async ValueTask AsValueTaskVoid<T>(this ValueTask<T> task) =>
        await task.ConfigureAwait(false);
}
