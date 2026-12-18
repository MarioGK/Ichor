using Noe.Contracts.Providers;
using Noe.Primitives;
using static Noe.Compaction.Background.CompactionAdoptionStatus;

namespace Noe.Compaction.Background;

public sealed partial class BackgroundCompactionService
{
    public async ValueTask<NoeResult<CompactionAdoptionIntent>> RecordAdoptionIntentAsync(
        CompactionAdoptionIntent intent, CancellationToken ct)
    {
        var key = CompactionAdoptionRecord.Key(intent.ProviderThreadId, intent.CopyId);
        var row = await store.GetAsync(key, ct);
        if (row == null || intent != row.Begin(intent.CreatedAt))
            return NoeResult<CompactionAdoptionIntent>.Failure(NoeErrorCode.IdempotencyConflict,
                "No matching Noe-created preparation for this intent.");
        if (row.State == FallbackNative)
            return NoeResult<CompactionAdoptionIntent>.Failure(NoeErrorCode.Conflict, "Uncertain swap. Use native compaction.");
        if (row.Intent != null) return NoeResult<CompactionAdoptionIntent>.Success(row.Intent);

        using var flight = flights.TryEnter(row.Handle);
        if (flight == null)
            return NoeResult<CompactionAdoptionIntent>.Failure(NoeErrorCode.Conflict, "Compaction in progress.");
        var context = await sessions.GetCurrentAsync(row.ThreadId, ct);
        if (context == null || !IsCurrent(row, context) || Support(context.Session) == null)
            return NoeResult<CompactionAdoptionIntent>.Failure(NoeErrorCode.ValidationFailed, "Preparation is stale.");
        return await TryBeginAsync(row, intent, ct) is { } pending
            ? NoeResult<CompactionAdoptionIntent>.Success(pending.Intent!)
            : NoeResult<CompactionAdoptionIntent>.Failure(NoeErrorCode.Conflict, "Adoption already claimed.");
    }

    private async ValueTask<CompactionAdoptionRecord?> TryBeginAsync(
        CompactionAdoptionRecord row, CompactionAdoptionIntent intent, CancellationToken ct)
    {
        var pending = row with { State = Adopting, Intent = intent, UpdatedAt = clock.GetUtcNow() };
        return await store.TryReplaceAsync(row, pending, ct) ? pending : null;
    }

    public async ValueTask<CompactionOutcome> AdoptAsync(PreparedCompactionHandle handle, CancellationToken ct = default)
    {
        using var flight = flights.TryEnter(handle);
        if (flight == null) return SkipBusy();
        var row = await store.GetAsync(CompactionAdoptionRecord.Key(handle.SourceSessionId, handle.CopySessionId), ct);
        if (row == null || row.Handle != handle) return Fallback("Unknown or altered prepared copy.");
        if (row.State == Completed)
            return new(CompactionOutcomeKind.Skipped, 0, 0, null, null, row.Intent!.CompletionReceipt);
        if (row.State == Adopting) return SkipBusy();
        if (row.State != Prepared) return Fallback("Adoption already aborted or uncertain.");

        var context = await sessions.GetCurrentAsync(handle.ThreadId, ct);
        if (context == null) return Fallback("No current native session.");
        var validity = handle.CheckValidity(context.Cursor, context.Session.OwnerEpoch);
        if (!IsCurrent(row, context) || Support(context.Session) is not { } support)
        {
            await FinishAsync(row, Aborted);
            return Fallback(validity != PreparedCompactionValidity.Valid ? validity.ToString() :
                "Source, version, capability or preparation lifetime changed.");
        }

        await using var hold = await AcquireAsync(context, ct);
        if (context.SandboxId != null && hold == null) return SkipBusy();
        var token = hold?.Token ?? ct;
        var pending = await TryBeginAsync(row, row.Begin(clock.GetUtcNow()), token);
        if (pending == null) return SkipBusy();

        // Native checks include provider-specific cut, tail fit and source identity.
        // Only the adapter can atomically fence the final swap against concurrent native changes.
        CompactionContext? current;
        try
        {
            validity = await support.CheckValidityAsync(handle, context.Cursor, context.Session.OwnerEpoch, token);
            current = await sessions.GetCurrentAsync(handle.ThreadId, token);
            token.ThrowIfCancellationRequested();
        }
        catch (Exception e)
        {
            // No swap has been attempted yet, even if validation was cancelled.
            await FinishAsync(pending, Aborted);
            if (e is OperationCanceledException) throw;
            return Fallback($"Native validation failed ({e.GetType().Name}).");
        }
        if (validity != PreparedCompactionValidity.Valid || current == null || !IsCurrent(pending, current) ||
            current.AuthorityTerm != context.AuthorityTerm || Support(current.Session) == null)
        {
            await FinishAsync(pending, Aborted);
            return Fallback(validity == PreparedCompactionValidity.Valid ? "Session changed during validation." : validity.ToString());
        }

        CompactionOutcome outcome;
        try
        {
            outcome = await support.AdoptAsync(current.Session, handle, pending.Intent!, token);
        }
        catch (Exception e) when (e is not OperationCanceledException)
        {
            // A lost response can be a committed swap. Never retry it or assume rollback.
            var action = Resolve(pending, await sessions.GetCurrentAsync(handle.ThreadId, CancellationToken.None));
            await FinishAsync(pending, Status(action));
            return action == AdoptionRecoveryAction.RollForward
                ? new(CompactionOutcomeKind.Compacted, 0, 0, null, null, "Confirmed by native pointer.")
                : Fallback($"Adoption failed ({e.GetType().Name}, {action}).");
        }

        if (outcome.Kind != CompactionOutcomeKind.Compacted)
        {
            await FinishAsync(pending, Aborted);
            return outcome with { Kind = CompactionOutcomeKind.FellBackToNative, Reason = outcome.Reason ?? "Provider rejected adoption." };
        }
        await FinishAsync(pending, Completed);
        return outcome;
    }

    private async ValueTask<CompactionAdoptionRecord> FinishAsync(CompactionAdoptionRecord row, CompactionAdoptionStatus state)
    {
        var intent = state switch
        {
            Completed => row.Intent! with { State = CompactionAdoptionState.Adopted, CompletionReceipt = row.IntentId },
            Aborted when row.Intent != null => row.Intent with { State = CompactionAdoptionState.RolledBack },
            _ => row.Intent
        };
        var next = row with { State = state, Intent = intent, UpdatedAt = clock.GetUtcNow() };
        if (!await store.TryReplaceAsync(row, next, CancellationToken.None))
            throw new InvalidOperationException("Stale adoption transition.");
        return next;
    }
}
