using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Contracts.Sandboxes;
using Noe.Ledger;
using Noe.Primitives;
using Result = Noe.Primitives.NoeResult<Noe.Contracts.Providers.ThreadTransferRecord>;

namespace Noe.Compaction.Transfer;

public sealed class ThreadTransferOrchestrator(
    ITransferStore store, ITransferSourceAgent source, ITransferDestinationAgent destination,
    IAuthorityLog authority, IExecutionLedger ledger, TimeProvider clock,
    ISandboxLifecycleArbiter? arbiter = null, Func<PeerId, SandboxId>? sandboxFor = null) : IThreadTransferService
{
    // Serialize participant calls across local service scopes. The durable store also
    // compares versions, including the mutually exclusive abort/commit reservations.
    private static readonly SemaphoreSlim[] Gates = Enumerable.Range(0, 127).Select(_ => new SemaphoreSlim(1, 1)).ToArray();
    private enum Operation { Step, Run, Abort, Recover }

    public async ValueTask<Result> RequestAsync(TransferRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.FromPeer == request.ToPeer || request.TransferId == default || request.CommandId == default ||
            request.ThreadId == default || request.FromPeer == default || request.ToPeer == default ||
            request.FromEpoch.Value is 0 or long.MaxValue || !Enum.IsDefined(request.Trigger))
            return Result.Failure(NoeErrorCode.ValidationFailed, "Invalid transfer request or destination.");
        // Never stamp a reservation with a successor's term read after a positive
        // authority check. The in-memory store reserves synchronously. SQLite also
        // checks the captured term and holder once its writer has been acquired.
        var term = authority.CurrentTerm;
        if (!authority.IsAuthority) return Unavailable();
        if (authority.CurrentTerm != term) return Stale();
        if (store is SqliteTransferStore sqlite) return await sqlite.ReserveAsync(request, term, authority, ct);
        if (authority is IAsyncAuthorityDispatchGuard guard &&
            (!await guard.EnsureCanDispatchAsync(term, ct) || !authority.IsAuthority || authority.CurrentTerm != term))
            return Stale();
        return await store.ReserveAsync(request, term, ct);
    }

    public async ValueTask<ThreadTransferRecord?> GetAsync(TransferId transferId, CancellationToken ct = default) =>
        (await store.ReadAsync(transferId, ct))?.Record;

    public async ValueTask<TransferPackageManifest?> GetManifestAsync(TransferId transferId, CancellationToken ct = default) =>
        (await store.ReadAsync(transferId, ct))?.Package?.Manifest;

    public async ValueTask<ThreadTransferRecord?> LookupReceiptAsync(TransferId transferId, Sha256Digest packageDigest,
        CancellationToken ct = default)
    {
        var row = await GetAsync(transferId, ct);
        if (row == null || !row.MatchesReceipt(transferId, packageDigest)) return null;
        var receipt = await destination.LookupReceiptAsync(transferId, packageDigest, ct);
        return receipt != null && row.MatchesReceipt(receipt.TransferId, receipt.PackageDigest) ? row : null;
    }

    public ValueTask<Result> AdvanceAsync(TransferId transferId, CancellationToken ct = default) =>
        DriveAsync(transferId, Operation.Step, null, ct);

    /// <summary>Drive a requested transfer to completion under one pair of migration holds.</summary>
    public ValueTask<Result> RunAsync(TransferId transferId, CancellationToken ct = default) =>
        DriveAsync(transferId, Operation.Run, null, ct);

    public ValueTask<Result> AbortAsync(TransferId transferId, string reason, CancellationToken ct = default) =>
        DriveAsync(transferId, Operation.Abort, reason, ct);

    public ValueTask<Result> RecoverTransferAsync(TransferId transferId, CancellationToken ct = default) =>
        DriveAsync(transferId, Operation.Recover, "Interrupted before ownership commit.", ct);

    /// <summary>Retry outstanding participant cleanup left by replicated ownership commits.</summary>
    public async ValueTask<IReadOnlyList<Result>> RecoverAsync(CancellationToken ct = default)
    {
        if (store is not SqliteTransferStore sqlite) return [];
        var results = new List<Result>();
        foreach (var id in await sqlite.ListCleanupAsync(ct))
        {
            ct.ThrowIfCancellationRequested();
            try { results.Add(await RecoverTransferAsync(id, ct)); }
            catch (Exception e) when (e is not OperationCanceledException || !ct.IsCancellationRequested)
            {
                // Completion deletes the obligation only after all participants
                // acknowledge. Report this failure and allow other IDs to progress.
                results.Add(Conflict($"Cleanup for transfer {id} failed ({e.GetType().Name}). Retry required."));
            }
        }
        return results;
    }

    private async ValueTask<Result> DriveAsync(TransferId id, Operation operation, string? reason, CancellationToken ct)
    {
        var gate = Gates[(uint)id.GetHashCode() % Gates.Length];
        await gate.WaitAsync(ct);
        try
        {
            var current = await store.ReadAsync(id, ct);
            if (current == null) return Result.Failure(NoeErrorCode.NotFound, "Unknown transfer.");
            var row = current.Record;
            if (operation == Operation.Abort && TransferStateMachine.IsCommitted(row.State))
                return Result.Failure(NoeErrorCode.PolicyDenied, "PointOfNoReturnPassed");
            if (operation == Operation.Recover && row.State == TransferState.RolledBack &&
                store is SqliteTransferStore durable && await durable.ReadCleanupAsync(current, ct) is { } cleanup)
            {
                if (!authority.IsAuthority) return Unavailable();
                var fence = new TransferFence(cleanup, authority.CurrentTerm, authority, store);
                await CleanupAsync(fence, ct);
                await durable.CompleteCleanupAsync(fence, ct);
                return Result.Success(row);
            }
            if (TransferStateMachine.IsTerminal(row.State))
                return operation == Operation.Step ? Conflict("Terminal transfer.") : Result.Success(row);
            if (!authority.IsAuthority) return Unavailable();
            if (authority.CurrentTerm < row.AuthorityTerm) return Stale();
            if (current.CommitPending && operation is Operation.Abort or Operation.Recover &&
                store is SqliteTransferStore sqlite &&
                await sqlite.TryCancelUnsubmittedAsync(new(current, authority.CurrentTerm, authority, store), ct))
                current = current with { CommitPending = false, Version = current.Version + 1 };
            if (operation == Operation.Abort && current.CommitPending)
                return Conflict("Ownership outcome unknown. Resolve the original command before aborting.");
            if (current.AbortReason != null || operation == Operation.Abort ||
                (operation == Operation.Recover && !current.CommitPending && TransferStateMachine.CanAbort(row.State)))
                return await RollBackAsync(current, current.AbortReason ?? reason ?? "Cancelled.", ct);

            return await WithHoldsAsync(row, async () =>
            {
                while (true)
                {
                    if (!authority.IsAuthority) return Unavailable();
                    var term = authority.CurrentTerm;
                    if (term < current.Record.AuthorityTerm) return Stale();
                    var result = await StepAsync(current, term, ct);
                    if (!result.IsSuccess || operation == Operation.Step || TransferStateMachine.IsTerminal(result.Value.State))
                        return result;
                    current = (await store.ReadAsync(id, ct))!;
                }
            }, ct);
        }
        catch (TransferFencedException e) { return Result.Failure(e.Code, e.Message); }
        catch (StaleAuthorityTermException) { return Stale(); }
        catch (EffectIntentConflictException) { return Mismatch(); }
        catch (InvalidDataException e) { return Result.Failure(NoeErrorCode.ValidationFailed, e.Message); }
        finally { gate.Release(); }
    }

    private async ValueTask<Result> WithHoldsAsync(ThreadTransferRecord row, Func<ValueTask<Result>> run, CancellationToken ct)
    {
        if (arbiter == null) return await run();
        HoldRequest Request(PeerId peer) => new(sandboxFor?.Invoke(peer) ?? new SandboxId(peer.Value),
            HoldKind.Migration, $"xfer:{row.TransferId}", authority.CurrentTerm, TimeSpan.FromMinutes(30), row.ThreadId);
        var first = await arbiter.AcquireHoldAsync(Request(row.FromPeer), ct);
        if (!first.IsSuccess) return Result.Failure(first.Error);
        try
        {
            var second = await arbiter.AcquireHoldAsync(Request(row.ToPeer), ct);
            if (!second.IsSuccess) return Result.Failure(second.Error);
            try { return await run(); }
            finally { await arbiter.ReleaseHoldAsync(second.Value.HoldId, CancellationToken.None); }
        }
        finally { await arbiter.ReleaseHoldAsync(first.Value.HoldId, CancellationToken.None); }
    }

    private async ValueTask<Result> RollBackAsync(TransferSnapshot current, string reason, CancellationToken ct)
    {
        var term = authority.CurrentTerm;
        var fence = new TransferFence(current, term, authority, store);
        var rollback = current.Record.Abort(term, clock.GetUtcNow(), reason);
        if (!rollback.IsSuccess) return rollback;
        if (current.AbortReason == null)
        {
            var reserved = current with { AbortReason = reason };
            if (!await store.TrySaveAsync(fence, reserved, null, ct)) return Changed();
            current = reserved with { Version = current.Version + 1 };
            fence = new(current, term, authority, store);
        }
        await CleanupAsync(fence, ct);
        return await SaveAsync(fence, current with { Record = rollback.Value }, ct);
    }

    // Keep the reservation or supersession obligation until both participants
    // and the ledger acknowledge cleanup. Each operation is scoped to this ID.
    private async ValueTask CleanupAsync(TransferFence fence, CancellationToken ct)
    {
        if (fence.Record.State is TransferState.PackageDurable or TransferState.DestinationPrepared)
        {
            await fence.RequireCleanupAsync(ct);
            await destination.DiscardAsync(fence, ct);
        }
        await fence.RequireCleanupAsync(ct);
        await source.UnfreezeAsync(fence, ct);
        if (fence.Record.State == TransferState.DestinationPrepared &&
            await FindUnsettledAsync(fence.Record, ct) is { } effect)
        {
            await fence.RequireCleanupAsync(ct);
            var failure = new EffectFailure("Transfer cancelled before ownership commit.");
            if (SettlementFor(effect) is { } settlement)
                await settlement.FailAsync(effect.EffectId, failure, effect.Attempts, ct);
            else
                await ledger.FailAsync(effect.EffectId, failure, ct);
        }
    }

    private async ValueTask<Result> StepAsync(TransferSnapshot current, AuthorityTerm term, CancellationToken ct)
    {
        var row = current.Record;
        var next = current;
        if (current.Package != null && !current.Package.Matches(row)) return Mismatch();
        var fence = new TransferFence(current, term, authority, store);
        await fence.RequireCurrentAsync(ct);
        TransferState target;
        switch (row.State)
        {
            case TransferState.Requested:
                var frozen = await source.FreezeAsync(fence, ct);
                if (!frozen.IsSuccess) return Result.Failure(frozen.Error);
                if (frozen.Value.ThreadId != row.ThreadId) return Mismatch();
                next = current with { Frozen = frozen.Value };
                target = TransferState.SourceFrozen;
                break;

            case TransferState.SourceFrozen:
                var package = await source.ExportAsync(fence, current.Frozen!, ct);
                if (!package.Matches(row) || package.Journal != current.Frozen) return Mismatch();
                next = current with { Package = package };
                target = TransferState.PackageDurable;
                break;

            case TransferState.PackageDurable:
                var prepared = await PrepareAsync(fence, current.Package!, ct);
                if (!prepared.IsSuccess) return Result.Failure(prepared.Error);
                if (!row.MatchesReceipt(prepared.Value.TransferId, prepared.Value.PackageDigest)) return Mismatch();
                target = TransferState.DestinationPrepared;
                break;

            case TransferState.DestinationPrepared:
            case TransferState.OwnershipCommitted:
                var observed = row.State == TransferState.OwnershipCommitted ? await FindUnsettledAsync(row, ct) : null;
                var receipt = await destination.LookupReceiptAsync(row.TransferId, row.PackageDigest!.Value, ct);
                if (receipt == null) return Conflict("Missing durable destination receipt.");
                if (!row.MatchesReceipt(receipt.TransferId, receipt.PackageDigest)) return Mismatch();
                if (row.State == TransferState.DestinationPrepared)
                    return await CommitAsync(fence, receipt, ct);

                await ConfirmAsync(current, receipt, observed, ct);
                await fence.RequireCurrentAsync(ct);
                var activated = await destination.ActivateAsync(fence, receipt, ct);
                if (!activated.IsSuccess) return Result.Failure(activated.Error);
                if (activated.Value == HandoffState.ConfirmedUnsent)
                    return Conflict("Handoff confirmed unsent. Retry destination activation.");
                if (activated.Value != HandoffState.Inline) return Conflict("Handoff delivery has not completed.");
                target = TransferState.DestinationActivated;
                break;

            case TransferState.DestinationActivated:
                await source.RetireAsync(fence, ct);
                target = TransferState.SourceRetired;
                break;

            default: return Conflict("Terminal transfer.");
        }
        var result = row.Advance(target, term, clock.GetUtcNow(), next.Package?.Manifest.PackageDigest);
        if (!result.IsSuccess) return result;
        return await SaveAsync(fence, next with { Record = result.Value }, ct);
    }

    private async ValueTask<NoeResult<DestinationReceipt>> PrepareAsync(TransferFence fence, TransferPackage package,
        CancellationToken ct)
    {
        var row = fence.Record;
        try { return await destination.PrepareAsync(fence, package, ct); }
        catch (Exception e) when (e is IOException or TimeoutException)
        {
            var receipt = await destination.LookupReceiptAsync(row.TransferId, row.PackageDigest!.Value, ct);
            if (receipt == null) throw;
            return NoeResult<DestinationReceipt>.Success(receipt);
        }
    }

    private async ValueTask<Result> CommitAsync(TransferFence fence, DestinationReceipt receipt, CancellationToken ct)
    {
        var current = fence.Snapshot;
        var term = fence.ExpectedTerm;
        var row = current.Record;
        await fence.RequireCurrentAsync(ct);
        var replay = current.CommitPending;
        var intent = ThreadTransferReconciler.Intent(row);
        var effect = await ledger.PlanAsync(intent, ct);
        if (effect.EffectState == EffectState.Failed) return Conflict("Transfer effect already failed.");
        if (effect.EffectState == EffectState.Planned)
            effect = await ledger.MarkDispatchedAsync(effect.EffectId, term, ct);
        // Reconciliation can confirm the destination before we submit ownership.
        // Reject conflicting evidence while the prepared transfer can still abort.
        if (effect.EffectState == EffectState.Confirmed)
            RequireEvidence(intent, ThreadTransferReconciler.Evidence(receipt), effect);
        var settlement = SettlementFor(effect);
        if (!authority.IsAuthority || authority.CurrentTerm != term) return Stale();
        if (!current.CommitPending)
        {
            var pending = current with { CommitPending = true };
            if (!await store.TrySaveAsync(fence, pending, null, ct)) return Changed();
            current = pending with { Version = current.Version + 1 };
            fence = new(current, term, authority, store);
        }

        // A pending/ambiguous response must never reopen the source. Replaying the SAME
        // command ID and payload obtains the original commit after a lost acknowledgement.
        await fence.RequireCurrentAsync(ct);
        CommandResult result;
        try { result = await authority.SubmitAsync(current.OwnershipCommand(), ct); }
        catch
        {
            if (effect.EffectState == EffectState.Dispatched)
            {
                const string reason = "Ownership reply lost.";
                if (settlement != null)
                    await settlement.MarkOutcomeUnknownAsync(effect.EffectId, reason, effect.Attempts, CancellationToken.None);
                else
                    await ledger.MarkOutcomeUnknownAsync(effect.EffectId, reason, CancellationToken.None);
            }
            throw;
        }
        if (result.CommandId != current.Request.CommandId) return Mismatch();
        if (result.Status == CommandStatus.Rejected)
        {
            // A rejected replay does not disprove an earlier, unacknowledged commit.
            if (!replay && !await store.TrySaveAsync(fence, current with { CommitPending = false }, null, CancellationToken.None))
                return Changed();
            return Result.Failure(result.Error!);
        }
        if (result.Commit is not { } entry) return Unavailable();
        if (entry.Term < row.AuthorityTerm || (!replay && entry.Term < term)) return Stale();
        var committed = current.Committed(entry);
        if (!await store.TrySaveAsync(fence, committed, entry, CancellationToken.None))
        {
            // Mode A may already have applied this projection in the log transaction.
            var saved = await GetAsync(row.TransferId, CancellationToken.None);
            if (saved != committed.Record) return Changed();
        }
        if (effect.EffectState != EffectState.Confirmed)
            await ConfirmAsync(committed, receipt, effect, CancellationToken.None);
        return Result.Success(committed.Record);
    }

    private IAttemptSettlement? SettlementFor(EffectRecord effect)
    {
        if (ledger is IAttemptSettlement settlement) return settlement;
        if (effect.Attempts > 1) throw new TransferFencedException(NoeErrorCode.CapabilityNotSupported);
        return null;
    }

    private async ValueTask<EffectRecord?> FindUnsettledAsync(ThreadTransferRecord row, CancellationToken ct)
    {
        var intent = ThreadTransferReconciler.Intent(row);
        await foreach (var effect in ledger.ListUnsettledAsync(ct))
        {
            if (effect.IntentKey != intent.IntentKey) continue;
            if (effect.EffectKind != intent.EffectKind || effect.PayloadJson != intent.PayloadJson)
                throw new EffectIntentConflictException(intent.IntentKey);
            return effect;
        }
        return null;
    }

    private async ValueTask ConfirmAsync(TransferSnapshot committed, DestinationReceipt receipt, EffectRecord? observed,
        CancellationToken ct)
    {
        var intent = ThreadTransferReconciler.Intent(committed.Record);
        var evidence = ThreadTransferReconciler.Evidence(receipt);
        if (observed != null)
        {
            if (observed.IntentKey != intent.IntentKey || observed.EffectKind != intent.EffectKind ||
                observed.PayloadJson != intent.PayloadJson)
                throw new EffectIntentConflictException(intent.IntentKey);
            if (observed.EffectState is not (EffectState.Dispatched or EffectState.OutcomeUnknown))
                throw new EffectIntentConflictException(intent.IntentKey);
            var settlement = SettlementFor(observed);
            try
            {
                var settled = settlement != null
                    ? await settlement.ConfirmAsync(observed.EffectId, evidence, observed.Attempts, ct)
                    : await ledger.ConfirmAsync(observed.EffectId, evidence, ct);
                RequireEvidence(intent, evidence, settled, observed);
                return;
            }
            catch (InvalidOperationException ex) when (ex is not (EffectIntentConflictException or StaleAuthorityTermException))
            {
                // Reconciliation may have won. Re-read the exact observed attempt below.
            }
        }
        if (committed.Package == null || committed.CommittedBySuccessor)
        {
            if (store is not SqliteTransferStore sqlite)
                throw new EffectIntentConflictException(intent.IntentKey);
            await sqlite.ValidateFollowerEvidenceAsync(intent, evidence, observed, ct);
            return;
        }
        RequireEvidence(intent, evidence, await ledger.PlanAsync(intent, ct), observed);
    }

    private static void RequireEvidence(EffectIntent intent, ExternalReceipt evidence, EffectRecord settled,
        EffectRecord? observed = null)
    {
        if ((observed != null && (settled.EffectId != observed.EffectId || settled.Attempts != observed.Attempts)) ||
            settled.IntentKey != intent.IntentKey ||
            settled.EffectKind != intent.EffectKind || settled.PayloadJson != intent.PayloadJson ||
            settled.EffectState != EffectState.Confirmed || settled.ReceiptJson != evidence.ReceiptJson)
            throw new EffectIntentConflictException(intent.IntentKey);
    }

    private async ValueTask<Result> SaveAsync(TransferFence fence, TransferSnapshot next, CancellationToken ct)
        => await store.TrySaveAsync(fence, next, null, ct) ? Result.Success(next.Record) : Changed();

    private static Result Conflict(string reason) => Result.Failure(NoeErrorCode.Conflict, reason);
    private static Result Changed() => Conflict("Concurrent transfer change.");
    private static Result Unavailable() => Result.Failure(NoeErrorCode.AuthorityUnavailable, "Awaiting authority.");
    private static Result Stale() => Result.Failure(NoeErrorCode.StaleTerm, "Stale authority term.");
    private static Result Mismatch() => Result.Failure(NoeErrorCode.IdempotencyConflict, "Transfer identity or digest mismatch.");
}
