using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

/// <summary>
/// Protected hold categories persisted in <c>lifecycle_holds</c> that prevent idle sleep and sustain guest heartbeats (§10.4, §10.5).
/// </summary>
public enum HoldKind
{
    ActiveTurn,
    Compaction,
    NativeTask,
    Migration,
    Evacuation,
    InteractivePty,
    Manual
}

/// <summary>
/// Persisted lifecycle hold preventing sandbox sleep until released or expired (§10.5).
/// </summary>
public sealed record LifecycleHold(
    LeaseId HoldId,
    SandboxId SandboxId,
    HoldKind Kind,
    string OwnerRef,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset AcquiredAtUtc,
    DateTimeOffset? ExpiresAtUtc = null,
    ThreadId? ThreadId = null,
    string? Reason = null)
{
    public bool IsActiveAt(DateTimeOffset nowUtc) =>
        ExpiresAtUtc is null || nowUtc < ExpiresAtUtc.Value;
}

/// <summary>
/// Request to acquire a lifecycle hold on a sandbox.
/// </summary>
public sealed record HoldRequest(
    SandboxId SandboxId,
    HoldKind Kind,
    string OwnerRef,
    AuthorityTerm AuthorityTerm,
    TimeSpan? Ttl = null,
    ThreadId? ThreadId = null,
    string? Reason = null)
{
    public NoeResult<HoldRequest> Validate()
    {
        if (string.IsNullOrEmpty(SandboxId.Value))
            return NoeResult<HoldRequest>.Failure(NoeErrorCode.ValidationFailed, "SandboxId is required.");
        if (string.IsNullOrWhiteSpace(OwnerRef))
            return NoeResult<HoldRequest>.Failure(NoeErrorCode.ValidationFailed, "OwnerRef is required.");
        if (Ttl is { Ticks: <= 0 })
            return NoeResult<HoldRequest>.Failure(NoeErrorCode.ValidationFailed, "Hold Ttl must be positive when specified.");

        return NoeResult<HoldRequest>.Success(this);
    }
}

/// <summary>
/// Evaluation of whether a sandbox is eligible to drain and sleep, including Claude warm-cache deadline (§10.5).
/// </summary>
public sealed record SleepEligibility(
    SandboxId SandboxId,
    bool CanSleep,
    int ActiveHoldCount,
    int ActiveReservationCount,
    DateTimeOffset? ScheduledSleepAtUtc,
    DateTimeOffset? WarmCacheCompactionDeadlineUtc,
    string Reason);

/// <summary>
/// Outcome of an atomic sleep sequence (mutex check -> drain -> flush -> stop heartbeat -> close peer -> sleep) (§10.5).
/// </summary>
public sealed record SleepOutcome(
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    bool Slept,
    SandboxState ResultingState,
    JournalGeneration FlushedGeneration,
    bool HeartbeatStopped,
    bool PeerConnectionClosedCleanly,
    DateTimeOffset CompletedAtUtc,
    string? Reason = null);
