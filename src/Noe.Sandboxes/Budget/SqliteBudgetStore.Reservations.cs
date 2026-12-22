using System.Data.Common;
using System.Globalization;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;
using static Noe.Sandboxes.SqliteSandboxStoreBase;

namespace Noe.Sandboxes.Budget;

public sealed partial class SqliteBudgetStore
{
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

        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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

    public ValueTask<IReadOnlyList<BudgetReservation>> GetActiveReservationsAsync(
        DateTimeOffset nowUtc,
        CancellationToken ct) =>
        _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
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
        decimal? actualUsd = reader.IsDBNull(10) ? null : ReadDecimal(reader, 10);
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
            total += ReadDecimal(reader, 0);
        }

        return total;
    }

    private static BudgetReservation ReadReservation(DbDataReader reader) =>
        new(
            ReservationId: new LeaseId(reader.GetString(0)),
            ProjectId: new ProjectId(reader.GetString(1)),
            ThreadId: reader.IsDBNull(2) ? null : new ThreadId(reader.GetString(2)),
            SandboxId: reader.IsDBNull(3) ? null : new SandboxId(reader.GetString(3)),
            ReservedUsd: ReadDecimal(reader, 4),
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
}
