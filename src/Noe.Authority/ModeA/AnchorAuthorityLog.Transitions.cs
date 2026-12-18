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

            long last = ModeAStore.LastIndex(unit);
            if (!targetReachable || targetAckedLogIndex != last)
                return Deny(NoeErrorCode.AuthorityUnavailable, "The target must acknowledge the full log before transfer.");

            var entry = ControlEntry(Transfer, request, last, state.Term);
            ModeAStore.Append(unit, entry);
            ModeAStore.StartTerm(unit, request.NextTerm, request.Target, Transfer, entry.CommittedAtMs);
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

            var entry = ControlEntry(Recover, request, ModeAStore.LastIndex(unit), state.Highest.Next());
            ModeAStore.StartTerm(unit, entry.Term, Local, Recover, entry.CommittedAtMs);
            ModeAStore.Quarantine(unit, null);
            ModeAStore.Append(unit, entry);
            if (options.OnForcedRecovery is not null)
                await options.OnForcedRecovery(unit, entry);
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

    /// <summary>Leave restore quarantine only after syncing with the authenticated remote holder.</summary>
    public ValueTask<bool> RejoinAsync(PeerId holder, AuthorityTerm term, long remoteLastIndex,
        CancellationToken ct = default) =>
        ChangeAsync((unit, state) =>
        {
            if (holder == Local || holder != state.Holder || !Eligible(holder) || term != state.Term ||
                term != state.Highest || term.Value < Volatile.Read(ref _observed) ||
                remoteLastIndex != ModeAStore.LastIndex(unit))
                return ValueTask.FromResult(false);
            ModeAStore.Quarantine(unit, null);
            return ValueTask.FromResult(true);
        }, ct);
}
