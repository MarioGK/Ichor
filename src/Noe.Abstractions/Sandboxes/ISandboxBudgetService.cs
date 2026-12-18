using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Abstractions.Sandboxes;

/// <summary>
/// Monthly budget tracking, projected-cost reservations, soft/dispatch cap enforcement, and disk/snapshot accrual (§10.10, S08).
/// </summary>
public interface ISandboxBudgetService
{
    ValueTask<SandboxBudgetSnapshot> GetSnapshotAsync(CancellationToken ct);
    ValueTask<NoeResult<BudgetReservation>> ReserveAsync(BudgetReservationRequest request, CancellationToken ct);
    ValueTask<bool> ReleaseReservationAsync(LeaseId reservationId, CancellationToken ct);
    ValueTask RecordAccrualAsync(SandboxCostEstimate accrual, SandboxId? sandboxId, CancellationToken ct);
    ValueTask<SandboxCostEstimate> EstimatePlacementAsync(
        SandboxPoolConfig pool,
        TimeSpan expectedAwakeDuration,
        decimal snapshotGb,
        decimal estimatedTokenUsd,
        CancellationToken ct);
}
