using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeA;

public sealed partial class AnchorAuthorityLog
{
    // Fence dispatch synchronously, including while the writer is busy. A heartbeat alone
    // never installs a holder. Only a committed transfer or explicit recovery can do that.
    private void Fence(AuthorityTerm epoch)
    {
        long previous;
        do
        {
            previous = Volatile.Read(ref _observed);
            if (epoch.Value <= previous)
                return;
        }
        while (Interlocked.CompareExchange(ref _observed, epoch.Value, previous) != previous);
    }

    /// <summary>Accept epochs only from authenticated mesh traffic. Once observed the fence
    /// must reach disk even if the connection is cancelled.</summary>
    public async ValueTask ObserveHigherTermAsync(AuthorityTerm epoch, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (_state is { } current && epoch <= current.Highest)
            return;
        Fence(epoch);
        await ChangeAsync((unit, state) =>
        {
            if (epoch > state.Highest)
                ModeAStore.SetHighest(unit, epoch);
            return ValueTask.FromResult(true);
        }, CancellationToken.None);
    }

    public async ValueTask<NoeResult<long>> ApplyReplicatedEntriesAsync(
        IReadOnlyList<CommittedCommand> entries, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var batch = entries.ToArray();
        AuthorityTerm seen = default;
        foreach (var entry in batch)
            if (entry.Term > seen)
                seen = entry.Term;
        Fence(seen);

        var result = await ChangeAsync((unit, state) =>
        {
            // A gap or corrupt payload must not roll back knowledge of a newer epoch.
            if (seen > state.Highest)
                ModeAStore.SetHighest(unit, seen);
            return ValueTask.FromResult(ApplyBatch(unit, state, batch));
        }, CancellationToken.None);
        if (result.IsSuccess)
            await CatchUpProjectionsAsync(ct);
        return result;
    }

    // Run in the same transaction as the projection cursor, including on restart.
    // A former holder can still have active effects even though this command was issued remotely.
    private async ValueTask ProjectRecoveryAsync(IWriteUnit unit, CommittedCommand entry, bool historical = false)
    {
        if (options.OnForcedRecovery is not null)
            await options.OnForcedRecovery(unit, entry);
        else if (recoveryLedger?.Invoke() is { } ledger)
        {
            if (!ModeAStore.HasEffects(unit))
                return;
            if (historical)
                ledger.MarkPriorTermsUnknown(unit, "Historical forced authority recovery.", entry.Term);
            else
                ledger.MarkAllNonTerminalUnknown(unit, "Replicated forced authority recovery.");
        }
        else
            throw new InvalidOperationException("Recovery replay requires a ledger or recovery callback.");

        if (ModeAStore.HasEffects(unit))
            ModeAStore.VerifyRecovery(unit, historical ? entry.Term : null);
    }

    private NoeResult<long> ApplyBatch(IWriteUnit unit, ModeAState state, CommittedCommand[] batch)
    {
        long index = state.LastIndex;
        var term = state.Term;
        var holder = state.Holder;
        HashSet<CommandId> ids = [];
        Dictionary<long, (AuthorityTerm Term, PeerId Holder, string Reason)> changes = [];

        // Validate the entire page against the prefix that existed when it arrived. A valid
        // page can contain entries on both sides of a transfer, but never a partial suffix.
        foreach (var entry in batch)
        {
            // A heartbeat may already have advertised the term installed by a missing transfer.
            // The committed prefix determines historical validity; Highest only fences live work.
            if (entry.Term < term)
                return NoeResult<long>.Failure(NoeErrorCode.StaleTerm, "Entry predates the committed term.");
            if (entry.Index != checked(index + 1) || !Valid(entry.Command) ||
                !ids.Add(entry.Command.CommandId) || ModeAStore.Find(unit, entry.Command.CommandId) is not null)
                return NoeResult<long>.Failure(NoeErrorCode.ReplayDivergence, "Gap, duplicate ID or invalid payload.");
            if (entry.AuthorityPeerId == Local || !Eligible(entry.AuthorityPeerId))
                return NoeResult<long>.Failure(NoeErrorCode.PolicyDenied, "Ineligible remote authority.");

            if (entry.Command.Kind == Recover)
            {
                var request = Parse<AuthorityRecoverRequest>(entry);
                if (request is null || entry.Term <= term || request.ExpectedTerm.Value != entry.Term.Value - 1 ||
                    request.PreviousAnchor != holder || request.Target != entry.AuthorityPeerId || !request.ConfirmAnchorDown)
                    return NoeResult<long>.Failure(NoeErrorCode.StaleTerm, "Invalid recovery transition.");
                term = entry.Term;
                holder = request.Target;
                changes.Add(entry.Index, (term, holder, "recover"));
            }
            else
            {
                if (entry.Term != term || entry.AuthorityPeerId != holder)
                    return NoeResult<long>.Failure(NoeErrorCode.StaleTerm, "Entry does not match the committed holder.");
                if (entry.Command.Kind == Transfer)
                {
                    var request = Parse<AuthorityTransferRequest>(entry);
                    if (request is null || request.ExpectedTerm != term || request.CurrentAnchor != holder ||
                        request.Target == holder || !Eligible(request.Target) || term.Value == long.MaxValue)
                        return NoeResult<long>.Failure(NoeErrorCode.PolicyDenied, "Invalid transfer transition.");
                    term = request.NextTerm;
                    holder = request.Target;
                    changes.Add(entry.Index, (term, holder, "transfer"));
                }
            }
            index = entry.Index;
        }

        foreach (var entry in batch)
        {
            ModeAStore.Append(unit, entry);
            if (changes.TryGetValue(entry.Index, out var change))
                ModeAStore.StartTerm(unit, change.Term, change.Holder, change.Reason, entry.CommittedAtMs);
        }
        return NoeResult<long>.Success(index);
    }

    private static T? Parse<T>(CommittedCommand entry) where T : class
    {
        try
        {
            return entry.Command.Payload.Deserialize<T>(NoeJsonConventions.Options);
        }
        catch (Exception error) when (error is JsonException or ArgumentException)
        {
            return null;
        }
    }
}
