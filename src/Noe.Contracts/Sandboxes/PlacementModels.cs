using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

/// <summary>
/// Placement priority classes in scoring order (§10.9).
/// </summary>
public enum PlacementCandidateKind
{
    AwakeByoHost,
    AwakeSandboxWithRepoAffinity,
    AwakeSandboxWithRoom,
    SleepingSandbox,
    NewSandbox
}

/// <summary>
/// Execution-intent triggers allowed to pre-wake a sleeping sandbox (§10.9).
/// Opening, reading, pinning, settling, or archiving never triggers wake.
/// </summary>
public enum PreWakeTrigger
{
    ComposerFocusWithDraft,
    AttachmentProcessing,
    Run,
    Steer,
    Terminal,
    Preview,
    TakeOver
}

/// <summary>
/// Point-in-time host utilization metrics evaluated against placement admission thresholds (§10.9).
/// </summary>
public sealed record SandboxHostMetrics(
    int VCpus,
    int ActiveTurnSlots,
    int ReservedTurnSlots,
    double MemoryUtilizationPercent,
    double FreeDiskGiB,
    DateTimeOffset SampledAtUtc)
{
    public bool MeetsAdmissionThresholds(int additionalTurns = 1, double requiredDiskGiB = 0d) =>
        VCpus > 0 &&
        additionalTurns > 0 &&
        requiredDiskGiB >= 0d &&
        ActiveTurnSlots + ReservedTurnSlots + additionalTurns <= VCpus * SandboxDefaults.MaxTurnsPerVCpu &&
        MemoryUtilizationPercent < SandboxDefaults.MaxMemoryUtilizationPercent &&
        FreeDiskGiB - requiredDiskGiB >= SandboxDefaults.MinFreeDiskGiB;
}

/// <summary>
/// Request to atomically reserve CPU turn slots, RAM, disk growth, and budget prior to dispatch (§10.9).
/// </summary>
public sealed record ReservationRequest(
    ProjectId ProjectId,
    ThreadId ThreadId,
    TrustGroup TrustGroup,
    string PreferredPoolName,
    int TurnSlots,
    long EstimatedRamMb,
    double EstimatedDiskGrowthGiB,
    decimal EstimatedBudgetUsd,
    TimeSpan Ttl,
    AuthorityTerm AuthorityTerm,
    string? RepositoryId = null,
    SandboxId? PreferredSandboxId = null,
    bool RequiresVmRuntime = false)
{
    public NoeResult<ReservationRequest> Validate()
    {
        if (string.IsNullOrEmpty(ProjectId.Value))
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (string.IsNullOrEmpty(ThreadId.Value))
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "ThreadId is required.");
        if (string.IsNullOrWhiteSpace(PreferredPoolName))
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "PreferredPoolName is required.");
        if (TurnSlots <= 0)
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "TurnSlots must be positive.");
        if (EstimatedRamMb < 0)
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "EstimatedRamMb cannot be negative.");
        if (EstimatedDiskGrowthGiB < 0d)
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "EstimatedDiskGrowthGiB cannot be negative.");
        if (EstimatedBudgetUsd < 0m)
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "EstimatedBudgetUsd cannot be negative.");
        if (Ttl <= TimeSpan.Zero)
            return NoeResult<ReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "Reservation Ttl must be positive.");

        return NoeResult<ReservationRequest>.Success(this);
    }
}

/// <summary>
/// Committed atomic placement reservation persisted in <c>placement_reservations</c> (§10.9).
/// </summary>
public sealed record SandboxReservation(
    LeaseId ReservationId,
    SandboxId? SandboxId,
    PeerId? HostPeerId,
    ProjectId ProjectId,
    ThreadId ThreadId,
    TrustGroup TrustGroup,
    int TurnSlots,
    long EstimatedRamMb,
    double EstimatedDiskGrowthGiB,
    decimal ReservedBudgetUsd,
    AuthorityTerm AuthorityTerm,
    OwnerEpoch OwnerEpoch,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc)
{
    public bool IsExpired(DateTimeOffset nowUtc) => nowUtc >= ExpiresAtUtc;
}

/// <summary>
/// Outcome of sandbox placement scoring and atomic reservation (§10.9).
/// </summary>
public sealed record PlacementDecision(
    bool IsPlaced,
    PlacementCandidateKind? CandidateKind,
    SandboxId? SandboxId,
    PeerId? HostPeerId,
    string? PoolName,
    bool RequiresWake,
    bool RequiresProvisioning,
    SandboxReservation? Reservation,
    string Reason,
    NoeErrorCode? DenialCode = null);

/// <summary>
/// Explicit pre-wake request triggered only on verified execution intent (§10.9).
/// </summary>
public sealed record PreWakeRequest(
    SandboxId SandboxId,
    ProjectId ProjectId,
    ThreadId? ThreadId,
    PreWakeTrigger Trigger,
    DateTimeOffset RequestedAtUtc);
