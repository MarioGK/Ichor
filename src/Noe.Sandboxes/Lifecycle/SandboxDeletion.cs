using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Policy;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.StaticHost;

namespace Noe.Sandboxes.Lifecycle;

internal sealed record SandboxDelete(SandboxExternalId ExternalId, DeletionReceiptId ReceiptId);
internal sealed record PeerDelete(string NetBirdPeerId, SandboxId SandboxId, JournalGeneration Generation);

public sealed class SandboxDeleteReconciler([FromKeyedServices("managed")] ISandboxProvider provider) : IEffectReconciler
{
    public string EffectKind => "sbx-delete";

    public async ValueTask<ReconcileResult> ReconcileAsync(EffectRecord record, CancellationToken ct)
    {
        if (provider is StaticHostProvider)
            return new(ReconcileOutcome.StillUnknown);
        var target = JsonSerializer.Deserialize<SandboxDelete>(record.PayloadJson)!;
        try
        {
            if (await provider.GetAsync(target.ExternalId, ct) is { State: not SandboxState.Deleted })
                return new(ReconcileOutcome.Retryable);
        }
        catch (Exception ex) when (IsNotFound(ex)) { }
        return new(ReconcileOutcome.Confirmed, new("""{"sandbox":"absent"}""", 404));
    }

    internal static bool IsNotFound(Exception ex) =>
        ex is Agent37ApiException { StatusCode: HttpStatusCode.NotFound } or HttpRequestException { StatusCode: HttpStatusCode.NotFound };
}

public sealed class NetBirdPeerDeleteReconciler(IMeshProvider mesh) : IEffectReconciler
{
    public string EffectKind => "nb-delete";

    public async ValueTask<ReconcileResult> ReconcileAsync(EffectRecord record, CancellationToken ct)
    {
        var target = JsonSerializer.Deserialize<PeerDelete>(record.PayloadJson)!;
        var peers = await mesh.ListPeersAsync(ct);
        return peers.Any(p => p.Identity.ExternalPeerId == target.NetBirdPeerId)
            ? new(ReconcileOutcome.Retryable)
            : new(ReconcileOutcome.Confirmed, new("""{"peer":"absent"}"""));
    }
}

public sealed partial class SandboxEvacuationService
{
    private sealed record DeletePlan(DeletionReceipt Receipt, EffectIntent Sandbox, EffectIntent? Peer);
    private readonly ConcurrentDictionary<SandboxId, SemaphoreSlim> _deleteGates = new();
    private SemaphoreSlim DeleteGate(SandboxId id) => _deleteGates.GetOrAdd(id, _ => new(1, 1));

    public ValueTask<NoeResult<DeletionReceipt>> EvacuateAndDeleteAsync(SandboxId sandboxId, AuthorityTerm term,
        CancellationToken ct) => DeleteWithEvacuationAsync(sandboxId, term, ct);

    public ValueTask<NoeResult<DeletionReceipt>> DeleteWithEvacuationAsync(SandboxId sandboxId,
        AuthorityTerm term, CancellationToken ct = default) =>
        DeleteWithDeadlineAsync(sandboxId, term, null, ct);

    internal async ValueTask<NoeResult<DeletionReceipt>> DeleteWithDeadlineAsync(SandboxId sandboxId,
        AuthorityTerm term, SandboxDeadline? deadline, CancellationToken ct)
    {
        var gate = DeleteGate(sandboxId);
        await gate.WaitAsync(ct);
        try { return await DeleteCore(sandboxId, term, deadline, ct); }
        finally { gate.Release(); }
    }

    private async ValueTask<NoeResult<DeletionReceipt>> DeleteCore(SandboxId sandboxId, AuthorityTerm term,
        SandboxDeadline? deadline, CancellationToken ct)
    {
        var status = await store.GetStatusAsync(sandboxId, ct);
        if (provider() is StaticHostProvider)
            return Refuse<DeletionReceipt>("Managed deletion requires a managed provider.");
        var execution = ledger();
        LifecycleHold? hold = null;
        if (status.State == SandboxState.Sleeping)
        {
            var acquired = await arbiter().AcquireHoldAsync(
                new(sandboxId, HoldKind.Evacuation, "evacuation", term, Reason: "Verified deletion"), status.OwnerEpoch, ct);
            if (!acquired.IsSuccess)
                return acquired.Error.Code == NoeErrorCode.Conflict
                    ? Refuse<DeletionReceipt>(acquired.Error.Message)
                    : NoeResult<DeletionReceipt>.Failure(acquired.Error);
            hold = acquired.Value;
        }
        try
        {
            var prepared = await store.WithSandbox(sandboxId, box => Prepare(box, term, hold, execution, deadline), ct);
            if (!prepared.IsSuccess)
                return Refuse<DeletionReceipt>(prepared.Error.Message);
            hold = null; // The Deleting transaction consumed the lease.
            var plan = prepared.Value;
            var effect = await execution.PlanAsync(plan.Sandbox, ct);
            var peer = plan.Peer is null ? null : await execution.PlanAsync(plan.Peer, ct);
            var receipt = plan.Receipt;
            if (status.State == SandboxState.Deleting && receipt.AuthorityTerm < term &&
                effect.EffectState != EffectState.Confirmed)
            {
                // A new authority may confirm absence without new evidence. A still-present
                // VM needs a fresh anchor acknowledgement, drill, receipt and dispatch.
                SandboxInfo? present;
                try { present = await provider().GetAsync(receipt.ExternalId, ct); }
                catch (Exception ex) when (SandboxDeleteReconciler.IsNotFound(ex)) { present = null; }
                if (present is null || present.State == SandboxState.Deleted)
                {
                    if (effect.EffectState == EffectState.Planned)
                        effect = await execution.MarkDispatchedAsync(effect.EffectId, term, ct);
                    effect = await ConfirmAttempt(execution, effect, new("""{"sandbox":"absent"}""", 404), ct);
                }
                else
                {
                    var settlement = effect.EffectState == EffectState.Failed ? null : SettlementFor(execution, effect.Attempts);
                    var renewed = await store.WithSandbox(sandboxId, box =>
                        Reauthorize(box, term, receipt, present, execution), ct);
                    if (!renewed.IsSuccess)
                        return Refuse<DeletionReceipt>(renewed.Error.Message);
                    if (effect.EffectState != EffectState.Failed)
                    {
                        var failure = new EffectFailure("Superseded after management confirmed presence.");
                        if (settlement is not null)
                            await settlement.FailAsync(effect.EffectId, failure, effect.Attempts, ct);
                        else
                            await execution.FailAsync(effect.EffectId, failure, ct);
                    }
                    receipt = renewed.Value.Receipt;
                    effect = await execution.PlanAsync(renewed.Value.Sandbox, ct);
                }
            }
            else if (status.State == SandboxState.Deleting && effect.EffectState == EffectState.Planned)
            {
                // A crash can precede even the first dispatch. Observe existence before deciding
                // whether a destructive call is still needed, including after a term change.
                var observed = await new SandboxDeleteReconciler(provider()).ReconcileAsync(effect, ct);
                if (observed.Outcome == ReconcileOutcome.Confirmed)
                {
                    effect = await execution.MarkDispatchedAsync(effect.EffectId, term, ct);
                    effect = await ConfirmAttempt(execution, effect, observed.Receipt!, ct);
                }
            }
            if (!await Dispatch(execution, effect, term,
                attempt => store.Write(db => ValidReceipt(db, receipt.ExternalId, receipt.ReceiptId,
                    dispatch: true, allowPlanned: attempt.EffectState == EffectState.Planned,
                    expectedAttemptNo: attempt.Attempts) is not null, ct),
                (attempt, token) => provider() switch
                {
                    IAttemptBoundSandboxDeleter bound => bound.DeleteAsync(receipt.ExternalId, receipt.ReceiptId, attempt, token),
                    var legacy => legacy.DeleteAsync(receipt.ExternalId, receipt.ReceiptId, token)
                }, ct))
                return Refuse<DeletionReceipt>("Sandbox deletion lacks current authorization or is unconfirmed. Reconciliation required.");

            await store.WithSandbox(sandboxId, box =>
            {
                if (box.Generation != receipt.SandboxGeneration || box.ExternalId != receipt.ExternalId || !box.Authoritative(term))
                    throw new InvalidOperationException("Sandbox generation or authority changed after deletion.");
                if (box.State == SandboxState.Deleting)
                {
                    box.Transition(SandboxState.Deleted);
                    box.Row.DeletedAtMs = box.NowMs;
                    box.Db.Set<DeletionReceiptEntity>().Find(receipt.ReceiptId.Value)!.ConfirmedDeletedAtMs = box.NowMs;
                    // Cover a crash after the VM was confirmed but before the peer call. The immediate
                    // attempt retires this timer on success. Otherwise the queue owns retry/backoff.
                    if (peer is not null)
                        box.SetDeadline(new(box.Id, box.Generation, "peer", box.Now.AddMinutes(1).ToUnixTimeMilliseconds()));
                }
                return true;
            }, CancellationToken.None);

            if (peer is not null)
                await DeletePeer(peer, term, ct);
            return NoeResult<DeletionReceipt>.Success(receipt);
        }
        finally
        {
            if (hold is not null)
                await arbiter().ReleaseHoldAsync(hold.HoldId, CancellationToken.None);
        }
    }

    private NoeResult<DeletePlan> Prepare(SandboxTransaction box, AuthorityTerm term, LifecycleHold? hold,
        IExecutionLedger execution, SandboxDeadline? deadline)
    {
        if (deadline is not null && (!box.Matches(deadline) ||
            (deadline.Action == "delete" ? box.State != SandboxState.Sleeping : box.State != SandboxState.Deleting)))
            return Refuse<DeletePlan>("Superseded deletion deadline.");
        if (!box.Authoritative(term))
            return Refuse<DeletePlan>("Stale deletion authority.");
        DeletionReceipt receipt;
        if (box.State == SandboxState.Sleeping && hold is not null &&
            box.Holds.Find(h => h.HoldId == hold.HoldId.Value && h.AuthorityTerm == term.Value &&
                SandboxTransaction.IsKind(h, HoldKind.Evacuation)) is { } lease)
        {
            var manifest = Current(box, rebuild: deadline is not null, evacuationHoldId: hold.HoldId);
            if (!manifest.IsSuccess)
                return Refuse<DeletePlan>(manifest.Error.Message);
            var ack = Verify(box, manifest.Value, term, hold.HoldId);
            if (!ack.IsSuccess)
                return Refuse<DeletePlan>(ack.Error.Message);
            var issued = Issue(box, manifest.Value, ack.Value, hold.HoldId);
            if (!issued.IsSuccess)
                return Refuse<DeletePlan>(issued.Error.Message);
            receipt = issued.Value;
            lease.State = "released";
            lease.ReleasedAtMs = box.NowMs;
            box.Holds.Remove(lease);
            box.Transition(SandboxState.Deleting);
        }
        else if (box.State is SandboxState.Deleting or SandboxState.Deleted)
        {
            var existing = ActiveReceipt(box);
            if (ReadReceipt(box.Db, existing) is not { } previous || previous.ExternalId != box.ExternalId)
                return Refuse<DeletePlan>("No verified receipt for deletion recovery.");
            receipt = previous;
        }
        else
            return Refuse<DeletePlan>("Deletion requires a sleeping sandbox and an evacuation lease.");

        return PlanDeletion(box, receipt, execution);
    }

    private NoeResult<DeletePlan> Reauthorize(SandboxTransaction box, AuthorityTerm term,
        DeletionReceipt previous, SandboxInfo present, IExecutionLedger execution)
    {
        if (!box.Authoritative(term) || box.State != SandboxState.Deleting ||
            box.Row.AuthorityTerm != previous.AuthorityTerm.Value || previous.AuthorityTerm >= term ||
            ActiveReceipt(box)?.ReceiptId != previous.ReceiptId.Value ||
            present.SandboxId != box.Id || present.ExternalId != box.ExternalId ||
            present.Generation != box.Generation || present.State is SandboxState.Deleting or SandboxState.Deleted)
            return Refuse<DeletePlan>("Management did not confirm the pending sandbox generation.");
        var manifest = Current(box);
        if (!manifest.IsSuccess)
            return Refuse<DeletePlan>(manifest.Error.Message);
        var ack = Verify(box, manifest.Value, term);
        if (!ack.IsSuccess)
            return Refuse<DeletePlan>(ack.Error.Message);
        var issued = Issue(box, manifest.Value, ack.Value, reauthorizing: true);
        if (!issued.IsSuccess)
            return Refuse<DeletePlan>(issued.Error.Message);
        box.Control.DeleteIntentKey = $"sbx-delete:{box.Id}:{box.Generation}:{term}";
        box.Transition(SandboxState.Deleting);
        return PlanDeletion(box, issued.Value, execution);
    }

    private static EffectIntent DeleteIntent(SandboxTransaction box, DeletionReceipt receipt)
    {
        var key = box.Control.DeleteIntentKey ?? $"sbx-delete:{box.Id}:{box.Generation}";
        return new(new(key), "sbx-delete", default,
            JsonSerializer.Serialize(new SandboxDelete(box.ExternalId, receipt.ReceiptId)), key);
    }

    private static NoeResult<DeletePlan> PlanDeletion(SandboxTransaction box, DeletionReceipt receipt, IExecutionLedger execution)
    {
        var sandbox = DeleteIntent(box, receipt);
        var peer = PeerIntent(box);
        // Commit both intents with the receipt and Deleting transition, including in Mode B.
        if (execution is ITransactionalEffectPlanner planner)
        {
            planner.Plan(box.Db.Unit, sandbox);
            if (peer is not null)
                planner.Plan(box.Db.Unit, peer);
        }
        if (peer is not null)
        {
            box.Db.Set<DeletionReceiptEntity>().Find(receipt.ReceiptId.Value)!.NetBirdPeerCleanupScheduled = true;
            receipt = receipt with { NetBirdPeerCleanupScheduled = true };
        }
        return NoeResult<DeletePlan>.Success(new(receipt, sandbox, peer));
    }

    private static EffectIntent? PeerIntent(SandboxTransaction box) => box.Control.NetBirdPeerId is { } peerId
        ? new EffectIntent(new($"nb-delete:{peerId}"), "nb-delete", default,
            JsonSerializer.Serialize(new PeerDelete(peerId, box.Id, box.Generation)), $"sbx-delete:{box.Id}:{box.Generation}")
        : null;

    /// <summary>Resume an unsettled ledger entry without accessing the guest or repeating sandbox deletion.</summary>
    public ValueTask<bool> RetryNetBirdPeerDeleteAsync(EffectRecord record, AuthorityTerm term, CancellationToken ct)
    {
        if (record.EffectKind != "nb-delete")
            return ValueTask.FromResult(false);
        var target = JsonSerializer.Deserialize<PeerDelete>(record.PayloadJson)!;
        return RetryPeer(target.SandboxId, term, ct, record);
    }

    internal async ValueTask<bool> RetryPeer(SandboxId id, AuthorityTerm term, CancellationToken ct, EffectRecord? prior = null)
    {
        var gate = DeleteGate(id);
        await gate.WaitAsync(ct);
        try
        {
            var intent = await store.WithSandbox(id, box =>
                box.Authoritative(term) && box.State == SandboxState.Deleted ? PeerIntent(box) : null, ct);
            if (intent is null || prior is not null && prior.IntentKey != intent.IntentKey)
                return false;
            var record = await ledger().PlanAsync(intent, ct);
            return (prior is null || prior.EffectId == record.EffectId && prior.Attempts == record.Attempts) &&
                await DeletePeer(record, term, ct);
        }
        finally { gate.Release(); }
    }

    private async ValueTask<bool> DeletePeer(EffectRecord record, AuthorityTerm term, CancellationToken ct)
    {
        var target = JsonSerializer.Deserialize<PeerDelete>(record.PayloadJson)!;
        if (!await Dispatch(ledger(), record, term,
            attempt => store.WithSandbox(target.SandboxId, box =>
                box.State == SandboxState.Deleted && box.Generation == target.Generation && box.Authoritative(term) &&
                box.Control.NetBirdPeerId == target.NetBirdPeerId && DrillVerified(box) &&
                PeerIntent(box) is { } intent && HasActiveIntent(box, intent, record.PlannedTerm,
                    attempt.EffectState == EffectState.Planned, attempt.Attempts, attempt.DispatchedTerm), ct),
            (_, token) => mesh.DeletePeerAsync(target.NetBirdPeerId, token), ct))
            return false;
        return await store.WithSandbox(target.SandboxId, box =>
        {
            if (box.Generation == target.Generation && box.Control.DeadlineAction == "peer")
                box.SetDeadline(null);
            return true;
        }, CancellationToken.None);
    }

    private static IAttemptSettlement? SettlementFor(IExecutionLedger ledger, int attemptNo) => ledger switch
    {
        IAttemptSettlement settlement => settlement,
        _ when attemptNo is 0 or 1 => null, // Legacy ledgers can abort a plan or settle the first dispatch.
        _ => throw new InvalidOperationException("Deletion retries require attempt-pinned settlement.")
    };

    private static ValueTask<EffectRecord> ConfirmAttempt(IExecutionLedger ledger, EffectRecord effect,
        ExternalReceipt receipt, CancellationToken ct) =>
        SettlementFor(ledger, effect.Attempts) is { } settlement
            ? settlement.ConfirmAsync(effect.EffectId, receipt, effect.Attempts, ct)
            : ledger.ConfirmAsync(effect.EffectId, receipt, ct);

    private static async ValueTask<bool> Dispatch(IExecutionLedger ledger, EffectRecord effect, AuthorityTerm term,
        Func<EffectRecord, ValueTask<bool>> authorized, Func<int, CancellationToken, Task> delete, CancellationToken ct)
    {
        if (effect.EffectState == EffectState.Confirmed)
            return true;
        IAttemptSettlement? settlement;
        if (effect.EffectState == EffectState.Planned)
        {
            if (!await authorized(effect))
                return false;
            effect = await ledger.MarkDispatchedAsync(effect.EffectId, term, ct);
            settlement = SettlementFor(ledger, effect.Attempts);
        }
        else if (effect.EffectState is EffectState.Dispatched or EffectState.OutcomeUnknown)
        {
            // Reconciliation itself can settle an attempt started by another worker.
            settlement = SettlementFor(ledger, effect.Attempts);
            var result = await ledger.ReconcileAsync(effect.EffectId, ct);
            if (result.Outcome != ReconcileOutcome.Retryable)
                return result.Outcome == ReconcileOutcome.Confirmed;
            // A present peer can be retried under a newer authority. Check the prior attempt
            // exactly before requesting a new one. VM receipts remain bound to the current term.
            if (effect.DispatchedTerm > term || ledger is not IDispatchRetryAuthorizer authorizer || !await authorized(effect))
                return false;
            if (settlement is null)
                throw new InvalidOperationException("Cannot dispatch a deletion retry without attempt-pinned settlement.");
            EffectRecord retry;
            try { retry = await authorizer.AuthorizeDispatchRetryAsync(effect.EffectId, effect.Attempts, term, ct); }
            catch (InvalidOperationException) { return false; } // Authority or attempt changed after the lookup.
            if (retry is not { EffectState: EffectState.Dispatched } || retry.EffectId != effect.EffectId ||
                retry.DispatchedTerm != term || retry.Attempts != effect.Attempts + 1)
                return false;
            effect = retry;
        }
        else
            return false;

        // A lost response may be reconciled even if the drill expired. Only the actual
        // destructive call (including a retry after GET) requires live authorization.
        if (effect.EffectState != EffectState.Dispatched || effect.DispatchedTerm != term || !await authorized(effect))
            return false;
        int? response = null;
        try { await delete(effect.Attempts, ct); }
        catch (Agent37DeletionRefusedException) { return false; } // No request was sent. A newer attempt may own settlement.
        catch (Exception ex) when (SandboxDeleteReconciler.IsNotFound(ex)) { response = 404; }
        catch (Exception ex)
        {
            var reason = $"Unconfirmed DELETE ({ex.GetType().Name}).";
            if (settlement is not null)
                await settlement.MarkOutcomeUnknownAsync(effect.EffectId, reason, effect.Attempts, CancellationToken.None);
            else
                await ledger.MarkOutcomeUnknownAsync(effect.EffectId, reason, CancellationToken.None);
            if (ex is OperationCanceledException && ct.IsCancellationRequested)
                throw;
            return false;
        }
        await ConfirmAttempt(ledger, effect, new("""{"deleted":true}""", response), CancellationToken.None);
        return true;
    }
}
