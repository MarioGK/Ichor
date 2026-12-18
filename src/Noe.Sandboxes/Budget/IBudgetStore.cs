using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// Result of reading a budget snapshot, including any month rollover reconciled during the read.
/// </summary>
public sealed record BudgetStoreSnapshotResult(
    SandboxBudgetSnapshot Snapshot,
    MonthlyBudgetReconciliation? RolledOverPeriod);

/// <summary>
/// Result of an atomic reserve operation on <see cref="IBudgetStore"/>.
/// </summary>
public sealed record BudgetStoreReserveResult(
    BudgetReservationDecision Decision,
    SandboxBudgetState PreviousState,
    MonthlyBudgetReconciliation? RolledOverPeriod);

/// <summary>
/// Result of an atomic settlement operation on <see cref="IBudgetStore"/>.
/// </summary>
public sealed record BudgetStoreSettleResult(
    NoeResult<BudgetSettlementResult> Settlement,
    SandboxBudgetState PreviousState,
    MonthlyBudgetReconciliation? RolledOverPeriod);

/// <summary>
/// Result of recording a cost accrual on <see cref="IBudgetStore"/>.
/// </summary>
public sealed record BudgetStoreAccrualResult(
    BudgetAccrualRecord Record,
    SandboxBudgetSnapshot Snapshot,
    SandboxBudgetState PreviousState,
    MonthlyBudgetReconciliation? RolledOverPeriod);

/// <summary>
/// Persistence and concurrency boundary for sandbox budget reservations, accruals, storage commitments,
/// and UTC calendar-month reconciliations (§10.10, S08).
/// </summary>
public interface IBudgetStore
{
    ValueTask<BudgetStoreSnapshotResult> GetSnapshotAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<BudgetStoreReserveResult> ReserveAtomicAsync(
        BudgetReservationRequest request,
        BudgetReservationOptions options,
        SandboxBudgetPolicy policy,
        bool deferBackgroundAtSoftCap,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<BudgetStoreSettleResult> SettleAtomicAsync(
        LeaseId reservationId,
        SandboxCostEstimate actualCost,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<bool> ReleaseAtomicAsync(
        LeaseId reservationId,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<bool> ExtendAtomicAsync(
        LeaseId reservationId,
        TimeSpan additionalTtl,
        DateTimeOffset? minimumExpiresAtUtc,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<BudgetStoreAccrualResult> RecordAccrualAsync(
        SandboxCostEstimate accrual,
        SandboxId? sandboxId,
        string? note,
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask UpsertDiskCommitmentAsync(
        SandboxId sandboxId,
        int diskGb,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<bool> RemoveDiskCommitmentAsync(
        SandboxId sandboxId,
        CancellationToken ct);

    ValueTask UpsertSnapshotCommitmentAsync(
        SnapshotId snapshotId,
        decimal snapshotGb,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<bool> RemoveSnapshotCommitmentAsync(
        SnapshotId snapshotId,
        CancellationToken ct);

    ValueTask<MonthlyBudgetReconciliation> ReconcilePeriodAsync(
        SandboxBudgetPolicy policy,
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<IReadOnlyList<BudgetReservation>> GetActiveReservationsAsync(
        DateTimeOffset nowUtc,
        CancellationToken ct);

    ValueTask<IReadOnlyList<BudgetAccrualRecord>> GetAccrualsAsync(
        string? periodKey,
        CancellationToken ct);

    ValueTask<IReadOnlyList<MonthlyBudgetReconciliation>> GetReconciliationsAsync(
        CancellationToken ct);
}
