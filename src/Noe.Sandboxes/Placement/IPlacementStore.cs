using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Candidate capacity and trust-group constraints captured at placement scoring time and revalidated
/// inside the committing store transaction against fresh active reservations (R-REVPN H3).
/// </summary>
public sealed record PlacementCommitConstraints(
    int MaxTurnSlots,
    int ActiveTurnSlots,
    int HostReportedReservedTurnSlots,
    double TotalRamMb,
    double MemoryUtilizationPercent,
    double MaxMemoryUtilizationPercent,
    int DiskGb,
    double FreeDiskGiB,
    double MinFreeDiskGiB,
    double MaxDiskUtilizationPercent,
    bool GuestSupportsUnixUidIsolation,
    IReadOnlyList<TrustGroup>? AllowedTrustGroups = null,
    IReadOnlyList<HostedProjectOccupancy>? HostedProjects = null);

/// <summary>
/// Stored atomic placement reservation record including idempotency metadata, runtime type, and linked budget lease (§10.9, S03).
/// </summary>
public sealed record StoredPlacementReservation(
    SandboxReservation Reservation,
    string IdempotencyKey,
    string RequestFingerprint,
    PlacementDecision Decision,
    SandboxPoolType RuntimeType,
    string? PoolName,
    LeaseId? BudgetReservationId = null,
    bool IsReleased = false,
    DateTimeOffset? ReleasedAtUtc = null,
    JournalGeneration? ExpectedSandboxGeneration = null,
    PlacementCommitConstraints? CommitConstraints = null)
{
    public bool IsActive(DateTimeOffset nowUtc) => !IsReleased && !Reservation.IsExpired(nowUtc);
}

/// <summary>
/// Exception thrown when a transactional SQLite placement persistence hook rejects a reservation
/// because the target sandbox transitioned to a non-placeable lifecycle state, changed generation,
/// or acquired an active evacuation hold (T19-H6).
/// </summary>
public sealed class PlacementLifecycleConflictException : InvalidOperationException
{
    public PlacementLifecycleConflictException(SandboxId sandboxId, string message)
        : base(message)
    {
        SandboxId = sandboxId;
    }

    public SandboxId SandboxId { get; }
}

/// <summary>
/// Optional persistence hook for mirroring atomic placement reservations to SQLite (<c>placement_reservations</c>).
/// </summary>
public interface IPlacementReservationPersistenceHook
{
    ValueTask OnCommittedAsync(StoredPlacementReservation record, CancellationToken ct);
    ValueTask OnReleasedAsync(LeaseId reservationId, DateTimeOffset releasedAtUtc, CancellationToken ct);
    ValueTask OnExtendedAsync(LeaseId reservationId, DateTimeOffset newExpiresAtUtc, CancellationToken ct);
    ValueTask OnExpiredAsync(IReadOnlyList<LeaseId> expiredReservationIds, DateTimeOffset expiredAtUtc, CancellationToken ct);
}

/// <summary>
/// Recorded when releasing a reserved budget lease fails during placement rollback/compensation (RMERGE-M9),
/// allowing hosts to log, alert, or enqueue a retryable cleanup action instead of silently losing the failure.
/// </summary>
public sealed record PlacementBudgetCompensationFailure(
    LeaseId BudgetReservationId,
    LeaseId PlacementReservationId,
    ProjectId ProjectId,
    ThreadId ThreadId,
    SandboxId? SandboxId,
    decimal ReservedUsd,
    string Reason,
    Exception Exception,
    DateTimeOffset OccurredAtUtc);

/// <summary>
/// Optional sink invoked when budget rollback compensation fails during placement commit rollback (RMERGE-M9).
/// </summary>
public interface IPlacementCompensationSink
{
    ValueTask OnBudgetRollbackFailedAsync(PlacementBudgetCompensationFailure failure, CancellationToken ct);
}

/// <summary>
/// Atomic backing store for active sandbox placement reservations with TTL expiry reclamation (§10.9, S03).
/// </summary>
public interface IPlacementStore
{
    ValueTask<T> ExecuteAtomicAsync<T>(Func<CancellationToken, ValueTask<T>> operation, CancellationToken ct);
    ValueTask<IReadOnlyList<StoredPlacementReservation>> ReclaimExpiredAsync(DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<StoredPlacementReservation?> TryGetActiveByIdempotencyKeyAsync(string idempotencyKey, DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<StoredPlacementReservation?> TryGetByIdAsync(LeaseId reservationId, CancellationToken ct);
    ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveAsync(DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForSandboxAsync(SandboxId sandboxId, DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<IReadOnlyList<StoredPlacementReservation>> ListActiveForHostAsync(PeerId hostPeerId, DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<bool> TryCommitAsync(StoredPlacementReservation record, DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<StoredPlacementReservation?> ReleaseAsync(LeaseId reservationId, DateTimeOffset releasedAtUtc, CancellationToken ct);
    ValueTask<bool> ExtendAsync(LeaseId reservationId, TimeSpan additionalTtl, DateTimeOffset nowUtc, CancellationToken ct);
    ValueTask<bool> TryExtendExactAsync(
        LeaseId reservationId,
        DateTimeOffset expectedExpiresAtUtc,
        DateTimeOffset newExpiresAtUtc,
        DateTimeOffset nowUtc,
        CancellationToken ct);
}
