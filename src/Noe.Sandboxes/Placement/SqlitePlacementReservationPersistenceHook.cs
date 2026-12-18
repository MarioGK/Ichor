using System.Data.Common;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Write-through SQLite persistence hook mirroring atomic placement reservations into the
/// <c>placement_reservations</c> table via <see cref="ISqliteWriteExecutor"/> (§5.11, §10.9, S03).
/// </summary>
public sealed class SqlitePlacementReservationPersistenceHook : IPlacementReservationPersistenceHook
{
    private readonly ISqliteWriteExecutor _writer;

    public SqlitePlacementReservationPersistenceHook(ISqliteWriteExecutor writer)
    {
        ArgumentNullException.ThrowIfNull(writer);
        _writer = writer;
    }

    public async ValueTask OnCommittedAsync(StoredPlacementReservation record, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);

        await _writer.ExecuteAsync(async (unit, innerCt) =>
        {
            var r = record.Reservation;
            if (r.SandboxId is { } targetSandboxId)
            {
                long nowMs = r.CreatedAtUtc.ToUniversalTime().ToUnixTimeMilliseconds();
                var lifecycleCheck = await SqlitePlacementLifecycleGuard
                    .VerifySandboxEligible_NoLockAsync(
                        unit.Connection,
                        unit.Transaction,
                        targetSandboxId,
                        record.ExpectedSandboxGeneration,
                        nowMs,
                        innerCt)
                    .ConfigureAwait(false);
                if (!lifecycleCheck.IsEligible)
                {
                    throw new PlacementLifecycleConflictException(
                        targetSandboxId,
                        lifecycleCheck.RejectionReason ?? $"Sandbox '{targetSandboxId.Value}' is no longer eligible for placement.");
                }
            }

            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText =
                """
                INSERT INTO placement_reservations (
                    reservation_id,
                    sandbox_id,
                    host_peer_id,
                    project_id,
                    thread_id,
                    trust_group,
                    turn_slots,
                    estimated_ram_mb,
                    estimated_disk_growth_gib,
                    reserved_budget_usd,
                    state,
                    authority_term,
                    owner_epoch,
                    created_at_ms,
                    expires_at_ms,
                    released_at_ms
                ) VALUES (
                    $reservation_id,
                    $sandbox_id,
                    $host_peer_id,
                    $project_id,
                    $thread_id,
                    $trust_group,
                    $turn_slots,
                    $estimated_ram_mb,
                    $estimated_disk_growth_gib,
                    $reserved_budget_usd,
                    'active',
                    $authority_term,
                    $owner_epoch,
                    $created_at_ms,
                    $expires_at_ms,
                    NULL
                )
                ON CONFLICT(reservation_id) DO UPDATE SET
                    expires_at_ms = excluded.expires_at_ms,
                    state = excluded.state;
                """;

            AddParameter(cmd, "$reservation_id", r.ReservationId.Value);
            AddParameter(cmd, "$sandbox_id", r.SandboxId?.Value);
            AddParameter(cmd, "$host_peer_id", r.HostPeerId?.Value);
            AddParameter(cmd, "$project_id", r.ProjectId.Value);
            AddParameter(cmd, "$thread_id", r.ThreadId.Value);
            AddParameter(cmd, "$trust_group", r.TrustGroup.ToString().ToLowerInvariant());
            AddParameter(cmd, "$turn_slots", r.TurnSlots);
            AddParameter(cmd, "$estimated_ram_mb", r.EstimatedRamMb);
            AddParameter(cmd, "$estimated_disk_growth_gib", r.EstimatedDiskGrowthGiB);
            AddParameter(cmd, "$reserved_budget_usd", r.ReservedBudgetUsd);
            AddParameter(cmd, "$authority_term", r.AuthorityTerm.Value);
            AddParameter(cmd, "$owner_epoch", r.OwnerEpoch.Value);
            AddParameter(cmd, "$created_at_ms", r.CreatedAtUtc.ToUnixTimeMilliseconds());
            AddParameter(cmd, "$expires_at_ms", r.ExpiresAtUtc.ToUnixTimeMilliseconds());

            await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
            return 1;
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask OnReleasedAsync(LeaseId reservationId, DateTimeOffset releasedAtUtc, CancellationToken ct)
    {
        await _writer.ExecuteAsync(async (unit, innerCt) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText =
                """
                UPDATE placement_reservations
                SET state = 'released',
                    released_at_ms = $released_at_ms
                WHERE reservation_id = $reservation_id
                  AND state = 'active';
                """;

            AddParameter(cmd, "$reservation_id", reservationId.Value);
            AddParameter(cmd, "$released_at_ms", releasedAtUtc.ToUnixTimeMilliseconds());

            return await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask OnExtendedAsync(LeaseId reservationId, DateTimeOffset newExpiresAtUtc, CancellationToken ct)
    {
        await _writer.ExecuteAsync(async (unit, innerCt) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText =
                """
                UPDATE placement_reservations
                SET expires_at_ms = $expires_at_ms
                WHERE reservation_id = $reservation_id
                  AND state = 'active';
                """;

            AddParameter(cmd, "$reservation_id", reservationId.Value);
            AddParameter(cmd, "$expires_at_ms", newExpiresAtUtc.ToUnixTimeMilliseconds());

            return await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask OnExpiredAsync(IReadOnlyList<LeaseId> expiredReservationIds, DateTimeOffset expiredAtUtc, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(expiredReservationIds);
        if (expiredReservationIds.Count == 0)
            return;

        await _writer.ExecuteAsync(async (unit, innerCt) =>
        {
            int total = 0;
            foreach (var reservationId in expiredReservationIds)
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText =
                    """
                    UPDATE placement_reservations
                    SET state = 'expired',
                        released_at_ms = $expired_at_ms
                    WHERE reservation_id = $reservation_id
                      AND state = 'active';
                    """;

                AddParameter(cmd, "$reservation_id", reservationId.Value);
                AddParameter(cmd, "$expired_at_ms", expiredAtUtc.ToUnixTimeMilliseconds());
                total += await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
            }

            return total;
        }, ct).ConfigureAwait(false);
    }

    private static void AddParameter(DbCommand cmd, string name, object? value)
    {
        var parameter = cmd.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        cmd.Parameters.Add(parameter);
    }
}
