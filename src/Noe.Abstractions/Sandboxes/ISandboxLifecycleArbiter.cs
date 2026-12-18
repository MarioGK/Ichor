using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Abstractions.Sandboxes;

/// <summary>
/// Sandbox lifecycle arbiter managing protected holds, activity heartbeats while held, drain, atomic sleep, and explicit wake (§10.4, §10.5, S04a).
/// </summary>
public interface ISandboxLifecycleArbiter
{
    ValueTask<NoeResult<LifecycleHold>> AcquireHoldAsync(HoldRequest request, CancellationToken ct);
    ValueTask<bool> ReleaseHoldAsync(LeaseId holdId, CancellationToken ct);
    ValueTask<bool> RenewHoldAsync(LeaseId holdId, TimeSpan ttl, CancellationToken ct);
    ValueTask<IReadOnlyList<LifecycleHold>> ListActiveHoldsAsync(SandboxId sandboxId, CancellationToken ct);
    ValueTask<bool> SendActivityHeartbeatIfHeldAsync(SandboxId sandboxId, CancellationToken ct);
    ValueTask<SleepEligibility> EvaluateSleepEligibilityAsync(SandboxId sandboxId, DateTimeOffset? warmCacheExpiryUtc, CancellationToken ct);
    ValueTask<NoeResult<SandboxState>> BeginDrainAsync(SandboxId sandboxId, AuthorityTerm term, string reason, CancellationToken ct);
    ValueTask<NoeResult<SleepOutcome>> TryAtomicSleepAsync(SandboxId sandboxId, AuthorityTerm term, CancellationToken ct);
    ValueTask<NoeResult<WakeOutcome>> WakeAsync(SandboxId sandboxId, AuthorityTerm term, string reason, CancellationToken ct);
}
