using System.Text.Json;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeA;

public sealed partial class AnchorAuthorityLog
{
    /// <summary>Step-up and the target's acknowledgement must be verified by the caller for this request.</summary>
    public ValueTask<NoeResult<CommittedCommand>> TransferAsync(AuthorityTransferRequest request,
        bool stepUpVerified, bool targetReachable, long targetAckedLogIndex, CancellationToken ct = default) =>
        ChangeAsync((unit, state) =>
        {
            if (!stepUpVerified || request.Target == Local || !Eligible(request.Target))
                return Deny(NoeErrorCode.PolicyDenied, "Transfer requires owner step-up and another eligible peer.");
            if (!CanWrite(state) || request.ExpectedTerm != state.Term || request.CurrentAnchor != Local)
                return Deny(NoeErrorCode.StaleTerm, "The expected anchor no longer holds this term.");

            long last = state.LastIndex;
            if (!targetReachable || targetAckedLogIndex != last)
                return Deny(NoeErrorCode.AuthorityUnavailable, "The target must acknowledge the full log before transfer.");

            var entry = ControlEntry(Transfer, request, last, state.Term);
            // Resolving the remote role can outlive the initial restore snapshot.
            if (ObserveRestore(state, unit).RestoreQuarantined)
                return Deny(NoeErrorCode.AuthorityUnavailable, "Explicitly clear restore quarantine before transfer.");
            ModeAStore.Append(unit, entry);
            ModeAStore.StartTerm(unit, request.NextTerm, request.Target, "transfer", entry.CommittedAtMs);
            ModeAStore.SetAppliedIndex(unit, entry.Index);
            return ValueTask.FromResult(NoeResult<CommittedCommand>.Success(entry));
        }, ct);

    /// <summary>The caller verifies the owner's step-up receipt. Recovery and the ledger's
    /// transition to outcome_unknown either commit together or leave the peer fenced.</summary>
    public ValueTask<NoeResult<CommittedCommand>> ForceRecoverAsync(AuthorityRecoverRequest request,
        bool stepUpVerified, CancellationToken ct = default) =>
        ChangeAsync<NoeResult<CommittedCommand>>(async (unit, state) =>
        {
            if (!stepUpVerified || !request.ConfirmAnchorDown || request.Target != Local || !Eligible(Local))
                return NoeResult<CommittedCommand>.Failure(NoeErrorCode.PolicyDenied,
                    "Recovery requires owner step-up, anchor-down confirmation and an eligible local target.");
            if (CanWrite(state) || request.ExpectedTerm != state.Highest || request.PreviousAnchor != state.Holder ||
                state.Highest.Value < Volatile.Read(ref _observed))
                return NoeResult<CommittedCommand>.Failure(NoeErrorCode.StaleTerm,
                    "Recovery requires the latest observed epoch and previous anchor.");

            bool hasEffects = ModeAStore.HasEffects(unit);
            if (!state.ProjectionsReady || (hasEffects && options.OnForcedRecovery is null))
                return NoeResult<CommittedCommand>.Failure(NoeErrorCode.AuthorityUnavailable,
                    "Recovery requires current projections and a ledger recovery callback when effects exist.");

            var entry = ControlEntry(Recover, request, state.LastIndex, state.Highest.Next());
            if (ObserveRestore(state, unit).RestoreQuarantined)
                return NoeResult<CommittedCommand>.Failure(NoeErrorCode.AuthorityUnavailable,
                    "Explicitly clear restore quarantine before recovery.");
            ModeAStore.Append(unit, entry);
            ModeAStore.StartTerm(unit, entry.Term, Local, "recover", entry.CommittedAtMs);
            if (options.OnForcedRecovery is not null)
                await options.OnForcedRecovery(unit, entry);
            if (hasEffects)
                ModeAStore.VerifyRecovery(unit);
            ModeAStore.SetAppliedIndex(unit, entry.Index);
            ModeAStore.Quarantine(unit, null);
            return NoeResult<CommittedCommand>.Success(entry);
        }, ct);

    private static ValueTask<NoeResult<CommittedCommand>> Deny(NoeErrorCode code, string message) =>
        ValueTask.FromResult(NoeResult<CommittedCommand>.Failure(code, message));

    private CommittedCommand ControlEntry<T>(string kind, T request, long last, AuthorityTerm term)
    {
        var payload = JsonSerializer.SerializeToElement(request, NoeJsonConventions.Options);
        return new(checked(last + 1), term, Local,
            new(CommandId.New(), kind, Sha256Digest.Compute(payload.GetRawText()), payload), Now);
    }

    public async ValueTask QuarantineAsync(string reason, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        await ChangeAsync((unit, _) =>
        {
            ModeAStore.Quarantine(unit, reason);
            return ValueTask.FromResult(true);
        }, ct);
    }

    /// <summary>The caller verifies owner step-up and restore reconciliation. Independent
    /// authority quarantine still requires rejoin or recovery.</summary>
    public async ValueTask<bool> ClearRestoreQuarantineAsync(string reason, bool stepUpVerified, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        if (!stepUpVerified)
            return false;

        // Commit the SQLite fence first, even for a manifest discovered after startup.
        // Unlink the file before releasing that fence in a second FULL transaction.
        // A failed unlink, rollback or crash leaves at least one fence and permits retry.
        if (!await ChangeAsync((_, state) => ValueTask.FromResult(state.RestoreQuarantined), ct))
            return false;
        return await ChangeAsync((unit, state) =>
        {
            if (!state.RestoreQuarantined)
                return ValueTask.FromResult(false);
            ModeAStore.ClearRestoreQuarantine(unit, state, reason);
            return ValueTask.FromResult(true);
        }, ct);
    }

    /// <summary>Leave ordinary authority quarantine after syncing with the authenticated remote holder.</summary>
    public ValueTask<bool> RejoinAsync(PeerId holder, AuthorityTerm term, long remoteLastIndex,
        CancellationToken ct = default) =>
        ChangeAsync((unit, state) =>
        {
            if (state.RestoreQuarantined || !state.ProjectionsReady || holder == Local || holder != state.Holder ||
                !Eligible(holder) || term != state.Term || term != state.Highest ||
                term.Value < Volatile.Read(ref _observed) || remoteLastIndex != state.LastIndex ||
                ObserveRestore(state, unit).RestoreQuarantined)
                return ValueTask.FromResult(false);
            ModeAStore.Quarantine(unit, null);
            return ValueTask.FromResult(true);
        }, ct);
}
