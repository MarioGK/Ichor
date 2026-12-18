using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Abstractions.Sandboxes;

/// <summary>
/// Placement scoring, atomic resource/budget reservation, trust-group enforcement, and execution-intent pre-wake (§10.9, S03).
/// </summary>
public interface ISandboxPlacementService
{
    ValueTask<NoeResult<PlacementDecision>> PlaceAndReserveAsync(ReservationRequest request, CancellationToken ct);
    ValueTask<bool> ReleaseReservationAsync(LeaseId reservationId, CancellationToken ct);
    ValueTask<bool> ExtendReservationAsync(LeaseId reservationId, TimeSpan additionalTtl, CancellationToken ct);
    ValueTask<IReadOnlyList<SandboxReservation>> ListActiveReservationsAsync(SandboxId sandboxId, CancellationToken ct);
    ValueTask<NoeResult<WakeOutcome?>> RequestPreWakeAsync(PreWakeRequest request, CancellationToken ct);
}
