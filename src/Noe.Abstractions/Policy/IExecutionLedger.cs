using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Abstractions.Policy;

public interface IExecutionLedger
{
    /// <summary>Plan once per intent key in the authoritative command transaction.</summary>
    ValueTask<EffectRecord> PlanAsync(EffectIntent intent, CancellationToken ct);

    /// <summary>Reject stale terms and durably record dispatch before making the external call.</summary>
    ValueTask<EffectRecord> MarkDispatchedAsync(EffectId id, AuthorityTerm term, CancellationToken ct);
    ValueTask<EffectRecord> ConfirmAsync(EffectId id, ExternalReceipt receipt, CancellationToken ct);
    ValueTask<EffectRecord> FailAsync(EffectId id, EffectFailure failure, CancellationToken ct);
    ValueTask<EffectRecord> MarkOutcomeUnknownAsync(EffectId id, string reason, CancellationToken ct);
    ValueTask<ReconcileResult> ReconcileAsync(EffectId id, CancellationToken ct);
    IAsyncEnumerable<EffectRecord> ListUnsettledAsync(CancellationToken ct);

    /// <summary>
    /// Persist before execution. Reconcile uncertain non-resumable calls before returning a result.
    /// Only New permits a fresh invocation.
    /// </summary>
    ValueTask<CallReplay> BeginCallAsync(CallIdentity identity, StoredValidation validation, bool resumable, CancellationToken ct);
    ValueTask CompleteCallAsync(CallIdentity identity, CallResult result, CancellationToken ct);
}

public interface IEffectReconciler
{
    string EffectKind { get; }
    ValueTask<ReconcileResult> ReconcileAsync(EffectRecord record, CancellationToken ct);
}
