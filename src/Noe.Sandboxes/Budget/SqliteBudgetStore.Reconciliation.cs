using System.Data.Common;
using Noe.Contracts.Sandboxes;
using static Noe.Sandboxes.SqliteSandboxStoreBase;

namespace Noe.Sandboxes.Budget;

public sealed partial class SqliteBudgetStore
{
    public ValueTask<MonthlyBudgetReconciliation> ReconcilePeriodAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(policy);
        return _db.ExecuteInTransactionAsync(async (conn, tx, token) =>
        {
            var (activePeriod, _) = await EnsureActivePeriodAndReclaimExpiredAsync(conn, tx, policy, nowUtc, token).ConfigureAwait(false);
            var summary = await BuildAndStoreReconciliationAsync(conn, tx, activePeriod, policy, nowUtc.ToUniversalTime(), token).ConfigureAwait(false);
            return summary;
        }, ct);
    }

    public ValueTask<IReadOnlyList<MonthlyBudgetReconciliation>> GetReconciliationsAsync(CancellationToken ct) =>
        _db.ExecuteReadOnlyAsync(async (conn, tx, token) =>
        {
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
                    MonthlyBudgetUsd: ReadDecimal(reader, 3),
                    SoftCapPercent: reader.GetInt32(4),
                    DispatchCapPercent: reader.GetInt32(5),
                    DiskUsdPerGbMonth: ReadDecimal(reader, 6),
                    SnapshotUsdPerGbMonth: ReadDecimal(reader, 7));

                list.Add(new MonthlyBudgetReconciliation(
                    PeriodKey: reader.GetString(0),
                    PeriodStartUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(1)),
                    PeriodEndUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(2)),
                    Policy: policy,
                    AccruedComputeUsd: ReadDecimal(reader, 8),
                    AccruedDiskUsd: ReadDecimal(reader, 9),
                    AccruedSnapshotUsd: ReadDecimal(reader, 10),
                    AccruedTokenUsd: ReadDecimal(reader, 11),
                    CommittedMonthlyFloorUsd: ReadDecimal(reader, 12),
                    CarryOverActiveReservedUsd: ReadDecimal(reader, 13),
                    SettledReservationCount: reader.GetInt32(14),
                    ExpiredReservationCount: reader.GetInt32(15),
                    ReleasedReservationCount: reader.GetInt32(16),
                    ReconciledAtUtc: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(17))));
            }

            return (IReadOnlyList<MonthlyBudgetReconciliation>)list;
        }, ct);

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
}
