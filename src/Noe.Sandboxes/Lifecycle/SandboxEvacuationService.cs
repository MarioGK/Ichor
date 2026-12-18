using Microsoft.EntityFrameworkCore;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Policy;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using static Noe.Sandboxes.Lifecycle.EvacuationChecks;

namespace Noe.Sandboxes.Lifecycle;

public sealed partial class SandboxEvacuationService(
    SandboxLifecycleStore store, ISandboxEvacuationInventory inventory, Func<SandboxLifecycleArbiter> arbiter,
    Func<ISandboxProvider> provider, Func<IExecutionLedger> ledger, IMeshProvider mesh, IRestoreDrillGate? restoreDrill = null)
    : ISandboxEvacuationService, IGenerationBoundDeletionReceiptVerifier
{
    private static NoeResult<T> Refuse<T>(string reason) =>
        NoeResult<T>.Failure(NoeErrorCode.EvacuationIncomplete, reason);

    private static EvacuationManifest Compose(SandboxTransaction box, SandboxInventory data,
        IReadOnlyList<EvacuationExclusion> exclusions, DateTimeOffset created)
    {
        var threads = data.Threads.OrderBy(t => t.ThreadId).Select(t => t.Entry(exclusions)).ToArray();
        var scratch = data.ScratchDirectories.Where(path => !exclusions.Any(e => e.ItemPathOrRef == $"scratch/{path}"))
            .Order(StringComparer.Ordinal).ToArray();
        var manifest = new EvacuationManifest(box.Id, box.ExternalId, box.Generation, new(box.Row.OwnerEpoch),
            threads, scratch, data.RetainedArtifactDigests.Order().ToArray(), exclusions, default, created);
        return manifest with { ManifestDigest = ManifestDigest(manifest) };
    }

    private static EvacuationManifest Persist(SandboxTransaction box, EvacuationManifest m)
    {
        var id = m.ManifestDigest.Value;
        if (box.Db.Set<EvacuationManifestEntity>().Find(id) is null)
            box.Db.Add(new EvacuationManifestEntity
            {
                ManifestId = id, ManifestDigest = id, SandboxId = box.Id.Value, ExternalId = box.ExternalId.Value,
                SandboxGeneration = box.Generation.Value, OwnerEpoch = box.Row.OwnerEpoch,
                ThreadsJson = JsonSerializer.Serialize(m.Threads),
                ScratchDirectoriesJson = JsonSerializer.Serialize(m.ScratchDirectories),
                RetainedArtifactDigestsJson = JsonSerializer.Serialize(m.RetainedArtifactDigests),
                UserApprovedExclusionsJson = JsonSerializer.Serialize(m.UserApprovedExclusions),
                HasUnresolvedGaps = m.HasUnresolvedCheckpointGaps, AllMandatoryAccountedFor = m.AllMandatoryItemsAccountedFor,
                AuthorityTerm = box.Term.Value, CreatedAtMs = m.CreatedAtUtc.ToUnixTimeMilliseconds()
            });
        box.Control.ManifestId = id;
        box.Control.AckId = null;
        if (box.State == SandboxState.Running)
            box.PublishPeerState();
        return m;
    }

    private static EvacuationEvidence? Evidence(LifecycleDb db, string? id)
    {
        if (id is null || db.Set<TransferEvidence>().Find(id) is not { } row ||
            db.Set<EvacuationAckEntity>().Find(id) is not { } summary ||
            Sha256Digest.Compute(row.EvidenceJson).Value != id)
            return null;
        var proof = JsonSerializer.Deserialize<EvacuationEvidence>(row.EvidenceJson);
        if (proof is null)
            return null;
        var ack = proof.Ack;
        return summary.ManifestId == ack.ManifestDigest.Value && summary.ManifestDigest == ack.ManifestDigest.Value &&
            summary.SandboxId == ack.SandboxId.Value && summary.SandboxGeneration == ack.SandboxGeneration.Value &&
            summary.AuthorityTerm == ack.AuthorityTerm.Value && summary.ReplicatedToPeerId == ack.ReplicatedToPeerId.Value &&
            summary.AcknowledgedAtMs == ack.AcknowledgedAtUtc.ToUnixTimeMilliseconds() &&
            summary.AllTransfersCertain == ack.AllTransfersCertain && summary.AnchorReachable == ack.AnchorReachable &&
            summary.AcknowledgedThreadsJson == JsonSerializer.Serialize(ack.AcknowledgedThreads) ? proof : null;
    }

    private NoeResult<EvacuationManifest> Current(SandboxTransaction box, bool rebuild = false, LeaseId? evacuationHoldId = null)
    {
        var data = inventory.Read(box.Db.Unit, box.Id, box.Generation);
        if (data is null || data.Threads.DistinctBy(t => t.ThreadId).Count() != data.Threads.Count ||
            data.Threads.Any(t => t.ThreadId == default || t.ProjectId == default || t.CommittedByteEnd < 0 ||
                t.LastFrameSha256 == default || t.AttachmentDigests.Contains(default)))
            return Refuse<EvacuationManifest>("Missing or incomplete sandbox thread inventory.");

        if (box.Control.ManifestId is { } id)
        {
            var row = box.Db.Set<EvacuationManifestEntity>().Find(id);
            if (row is null || row.ManifestDigest != id || !Sha256Digest.TryParse(id, out var digest))
                return Refuse<EvacuationManifest>("Missing or damaged persisted evacuation manifest.");
            var saved = new EvacuationManifest(new(row.SandboxId), new(row.ExternalId), new(row.SandboxGeneration),
                new(row.OwnerEpoch), JsonSerializer.Deserialize<EvacuationThreadEntry[]>(row.ThreadsJson)!,
                JsonSerializer.Deserialize<string[]>(row.ScratchDirectoriesJson)!,
                JsonSerializer.Deserialize<Sha256Digest[]>(row.RetainedArtifactDigestsJson)!,
                JsonSerializer.Deserialize<EvacuationExclusion[]>(row.UserApprovedExclusionsJson)!,
                digest, DateTimeOffset.FromUnixTimeMilliseconds(row.CreatedAtMs));
            if (ManifestDigest(saved) != saved.ManifestDigest)
                return Refuse<EvacuationManifest>("Persisted evacuation manifest digest mismatch.");

            var live = Compose(box, data, saved.UserApprovedExclusions, saved.CreatedAtUtc);
            if (live.ManifestDigest == saved.ManifestDigest)
            {
                var evidence = Evidence(box.Db, box.Control.AckId);
                if (evidence is not null && Evaluate(box, live, evidence, evacuationHoldId).Eligible)
                    live = live with { Threads = live.Threads.Select(t => t with { Status = EvacuationItemStatus.Replicated }).ToArray() };
                return NoeResult<EvacuationManifest>.Success(live);
            }
        }
        if (!rebuild || box.State is SandboxState.Deleting or SandboxState.Deleted)
            return Refuse<EvacuationManifest>("Sandbox inventory or generation changed. Rebuild the evacuation manifest.");
        if (box.WorkHeld)
            return Refuse<EvacuationManifest>("Cannot begin evacuation during an active turn or compaction.");
        return NoeResult<EvacuationManifest>.Success(Persist(box, Compose(box, data, [], box.Now)));
    }

    public ValueTask<NoeResult<EvacuationManifest>> BuildManifestAsync(SandboxId sandboxId, CancellationToken ct) =>
        store.WithSandbox(sandboxId, box => Current(box, rebuild: true), ct);

    public ValueTask<NoeResult<EvacuationManifest>> RecordExclusionAsync(SandboxId sandboxId,
        JournalGeneration generation, EvacuationExclusion exclusion, CancellationToken ct) =>
        store.WithSandbox(sandboxId, box =>
        {
            var result = Current(box);
            if (!result.IsSuccess)
                return result;
            var m = result.Value;
            if (generation != box.Generation || box.State is SandboxState.Deleting or SandboxState.Deleted ||
                exclusion.ApprovedByUserId == default || string.IsNullOrWhiteSpace(exclusion.Reason) ||
                string.IsNullOrWhiteSpace(exclusion.AuditEntryId) || exclusion.ApprovedAtUtc == default ||
                exclusion.ApprovedAtUtc.ToUnixTimeMilliseconds() > box.NowMs ||
                m.UserApprovedExclusions.Any(x => x.AuditEntryId == exclusion.AuditEntryId))
                return Refuse<EvacuationManifest>("Current generation and explicit audited user approval required.");

            var references = m.Threads.SelectMany(t => (t.CheckpointGaps ?? []).Select(g => HostedThread.GapRef(t.ThreadId, g)))
                .Concat(m.ScratchDirectories.Select(path => $"scratch/{path}"));
            if (!references.Contains(exclusion.ItemPathOrRef))
                return Refuse<EvacuationManifest>("Exclusion must identify one unresolved thread gap or scratch directory.");
            var data = inventory.Read(box.Db.Unit, sandboxId, generation)!;
            var revised = Compose(box, data, [.. m.UserApprovedExclusions, exclusion], box.Now);
            return NoeResult<EvacuationManifest>.Success(Persist(box, revised));
        }, ct);

    public ValueTask<NoeResult<EvacuationAck>> RecordAckAsync(EvacuationEvidence evidence, CancellationToken ct = default) =>
        store.WithSandbox(evidence.Ack.SandboxId, box =>
        {
            var result = Current(box);
            if (!result.IsSuccess)
                return Refuse<EvacuationAck>(result.Error.Message);
            if (Mismatch(box, result.Value, evidence) is { } mismatch)
                return Refuse<EvacuationAck>(mismatch);
            var ack = evidence.Ack;
            if (!box.Authoritative(ack.AuthorityTerm) || box.State == SandboxState.Deleted ||
                (box.State == SandboxState.Deleting && box.Row.AuthorityTerm >= ack.AuthorityTerm.Value))
                return Refuse<EvacuationAck>("Deletion already in progress or stale authority.");
            var id = Digest(evidence).Value;
            if (box.Control.AckId is { } previousId && previousId != id)
            {
                var previous = Evidence(box.Db, previousId);
                // Compare the proof itself. Temporary holds must not turn a tied partial
                // acknowledgement into permission to accept a replayed success later.
                if (previous is null || ack.AcknowledgedAtUtc < previous.Ack.AcknowledgedAtUtc ||
                    (ack.AcknowledgedAtUtc == previous.Ack.AcknowledgedAtUtc &&
                     !Evaluate(box, result.Value, previous, evidenceOnly: true).Eligible &&
                     Evaluate(box, result.Value, evidence, evidenceOnly: true).Eligible))
                    return Refuse<EvacuationAck>("Stale acknowledgement or conflicting evidence at the same timestamp.");
            }
            if (box.Db.Set<EvacuationAckEntity>().Find(id) is null)
            {
                box.Db.Add(new TransferEvidence { AckId = id, EvidenceJson = JsonSerializer.Serialize(evidence) });
                box.Db.Add(new EvacuationAckEntity
                {
                    AckId = id, ManifestId = ack.ManifestDigest.Value, SandboxId = ack.SandboxId.Value,
                    SandboxGeneration = ack.SandboxGeneration.Value, ManifestDigest = ack.ManifestDigest.Value,
                    ReplicatedToPeerId = ack.ReplicatedToPeerId.Value, AuthorityTerm = ack.AuthorityTerm.Value,
                    AnchorReachable = ack.AnchorReachable, AllTransfersCertain = ack.AllTransfersCertain,
                    AcknowledgedThreadsJson = JsonSerializer.Serialize(ack.AcknowledgedThreads),
                    AcknowledgedAtMs = ack.AcknowledgedAtUtc.ToUnixTimeMilliseconds()
                });
            }
            box.Control.AckId = id;
            return NoeResult<EvacuationAck>.Success(ack);
        }, ct);

    public ValueTask<DeletionEligibility> EvaluateDeletionEligibilityAsync(SandboxId sandboxId, CancellationToken ct = default) =>
        store.WithSandbox(sandboxId, box =>
        {
            var previous = Evidence(box.Db, box.Control.AckId);
            var result = Current(box, rebuild: true);
            if (!result.IsSuccess)
                return new DeletionEligibility([result.Error.Message]);
            if (previous is null || box.Control.AckId is not null)
                return Evaluate(box, result.Value, previous);
            var generations = previous.Threads.ToDictionary(t => t.ThreadId, t => t.JournalGeneration);
            var changed = result.Value.Threads.Where(t => generations.TryGetValue(t.ThreadId, out var g) &&
                g != t.JournalGeneration).Select(t => $"Thread {t.ThreadId}: journal generation changed. New acknowledgement required.");
            return new DeletionEligibility([.. changed, .. Evaluate(box, result.Value, null).BlockingReasons]);
        }, ct);

    private static NoeResult<EvacuationAck> Verify(SandboxTransaction box, EvacuationManifest live, AuthorityTerm term,
        LeaseId? evacuationHoldId = null)
    {
        var proof = Evidence(box.Db, box.Control.AckId);
        var check = Evaluate(box, live, proof, evacuationHoldId);
        if (!check.Eligible)
            return Refuse<EvacuationAck>(string.Join(" ", check.BlockingReasons));
        if (!box.Authoritative(term) || proof is null || !proof.Ack.IsCompleteFor(live))
            return Refuse<EvacuationAck>("Incomplete acknowledgement or stale authority.");
        return NoeResult<EvacuationAck>.Success(proof.Ack);
    }

    public ValueTask<NoeResult<EvacuationAck>> VerifyEvacuationAsync(EvacuationManifest manifest,
        AuthorityTerm term, CancellationToken ct) => store.WithSandbox(manifest.SandboxId, box =>
    {
        var result = Current(box);
        return result.IsSuccess && Matches(manifest, result.Value)
            ? Verify(box, result.Value, term) : Refuse<EvacuationAck>("Stale or tampered manifest.");
    }, ct);

    private static DeletionReceiptId ReceiptId(DeletionReceipt receipt, string proofId) =>
        new(Digest(new { receipt.SandboxId, receipt.ExternalId, receipt.SandboxGeneration, receipt.EvacuationManifestDigest,
            receipt.VerificationAck, receipt.AuthorityTerm, receipt.IssuedAtUtc, receipt.IssuedBy, proofId }).Value);

    private static DeletionReceipt? ReadReceipt(LifecycleDb db, DeletionReceiptEntity? row)
    {
        if (row is null || Evidence(db, row.VerificationAckId) is not { } proof ||
            !Sha256Digest.TryParse(row.EvacuationManifestDigest, out var digest) ||
            !SandboxExternalId.TryParse(row.ExternalId, out var externalId))
            return null;
        var receipt = new DeletionReceipt(new(row.ReceiptId), new(row.SandboxId), externalId,
            new(row.SandboxGeneration), digest, proof.Ack, new(row.AuthorityTerm),
            DateTimeOffset.FromUnixTimeMilliseconds(row.IssuedAtMs), row.NetBirdPeerCleanupScheduled, row.IssuedBy);
        return receipt.ReceiptId == ReceiptId(receipt, row.VerificationAckId) &&
            row.EvacuationManifestId == row.EvacuationManifestDigest ? receipt : null;
    }

    private bool DrillVerified(SandboxTransaction box) =>
        restoreDrill?.IsVerified(box.Db.Unit, box.Id, box.Generation, box.Now) == true;

    private static DeletionReceiptEntity? ActiveReceipt(SandboxTransaction box) =>
        box.Db.Set<DeletionReceiptEntity>().SingleOrDefault(r => r.SandboxId == box.Row.SandboxId &&
            r.SandboxGeneration == box.Row.Generation && EF.Property<long?>(r, "superseded_at_ms") == null);

    private NoeResult<DeletionReceipt> Issue(SandboxTransaction box, EvacuationManifest m, EvacuationAck ack,
        LeaseId? evacuationHoldId = null, bool reauthorizing = false)
    {
        var verified = Verify(box, m, ack.AuthorityTerm, evacuationHoldId);
        if (!verified.IsSuccess)
            return Refuse<DeletionReceipt>(verified.Error.Message);
        if (Digest(verified.Value) != Digest(ack))
            return Refuse<DeletionReceipt>("Unrecorded or altered anchor acknowledgement.");
        if (!DrillVerified(box))
            return Refuse<DeletionReceipt>("Current T21 restore drill verification required.");
        var existing = ActiveReceipt(box);
        if (existing is not null)
        {
            if (ReadReceipt(box.Db, existing) is not { } old || old.ExternalId != box.ExternalId)
                return Refuse<DeletionReceipt>("Stored receipt is invalid.");
            if (existing.VerificationAckId == box.Control.AckId && old.AuthorityTerm == box.Term &&
                old.ValidateFor(m).IsSuccess)
                return NoeResult<DeletionReceipt>.Success(old);
        }
        if (box.State == SandboxState.Deleted || (box.State == SandboxState.Deleting && !reauthorizing))
            return Refuse<DeletionReceipt>("Cannot replace a receipt after deletion has begun.");
        var receipt = new DeletionReceipt(default, box.Id, box.ExternalId, box.Generation, m.ManifestDigest,
            verified.Value, box.Term, box.Now, IssuedBy: "noe-lifecycle");
        receipt = receipt with { ReceiptId = ReceiptId(receipt, box.Control.AckId!) };
        var validated = receipt.ValidateFor(m);
        if (!validated.IsSuccess)
            return validated;
        if (existing is not null)
        {
            // Retire the old authorization first, within the same writer transaction. The
            // immutable manifest and transfer evidence remain available for audit.
            box.Db.Entry(existing).Property<long?>("superseded_at_ms").CurrentValue = box.NowMs;
            box.Db.SaveChanges();
        }
        box.Db.Add(new DeletionReceiptEntity
        {
            ReceiptId = receipt.ReceiptId.Value, SandboxId = box.Id.Value, ExternalId = box.ExternalId.Value,
            SandboxGeneration = box.Generation.Value, EvacuationManifestId = m.ManifestDigest.Value,
            EvacuationManifestDigest = m.ManifestDigest.Value, VerificationAckId = box.Control.AckId!,
            AuthorityTerm = box.Term.Value, IssuedAtMs = box.NowMs, IssuedBy = receipt.IssuedBy
        });
        return validated;
    }

    public ValueTask<NoeResult<DeletionReceipt>> IssueDeletionReceiptAsync(EvacuationManifest manifest,
        EvacuationAck ack, CancellationToken ct) => store.WithSandbox(manifest.SandboxId, box =>
    {
        var current = Current(box);
        return current.IsSuccess && Matches(manifest, current.Value) ? Issue(box, current.Value, ack)
            : Refuse<DeletionReceipt>("Stale or tampered manifest.");
    }, ct);

    public ValueTask<DeletionReceipt?> GetDeletionReceiptAsync(DeletionReceiptId receiptId, CancellationToken ct) =>
        store.Write(db => ReadReceipt(db, db.Set<DeletionReceiptEntity>().Find(receiptId.Value)), ct);

    // A valid receipt may predate the decision to delete. Only the provider-facing check
    // also requires a committed Deleting fence and a live dispatch for this exact receipt.
    private DeletionReceipt? ValidReceipt(LifecycleDb db, SandboxExternalId id, DeletionReceiptId receiptId,
        bool dispatch, bool allowPlanned = false, int? expectedAttemptNo = null)
    {
        var row = db.Set<DeletionReceiptEntity>().Find(receiptId.Value);
        if (row is null || db.Entry(row).Property<long?>("superseded_at_ms").CurrentValue.HasValue ||
            ReadReceipt(db, row) is not { } receipt || receipt.ExternalId != id ||
            db.Set<SandboxEntity>().Find(receipt.SandboxId.Value) is not { } sandbox ||
            sandbox.Generation != receipt.SandboxGeneration.Value || sandbox.ExternalId != id.Value ||
            db.Set<LifecycleControl>().Find(sandbox.SandboxId) is not { } control ||
            control.OwnerEpoch != sandbox.OwnerEpoch || control.Generation != sandbox.Generation)
            return null;
        var box = store.Load(db, receipt.SandboxId);
        if (box.Control.AckId != row.VerificationAckId || !box.Authoritative(receipt.AuthorityTerm) || !DrillVerified(box))
            return null;
        if (dispatch && (box.State != SandboxState.Deleting || sandbox.AuthorityTerm != receipt.AuthorityTerm.Value ||
            !HasActiveIntent(box, receipt, allowPlanned, expectedAttemptNo)))
            return null;
        var current = Current(box);
        return current.IsSuccess && receipt.ValidateFor(current.Value).IsSuccess &&
            Verify(box, current.Value, receipt.AuthorityTerm).IsSuccess ? receipt : null;
    }

    private static bool HasActiveIntent(SandboxTransaction box, DeletionReceipt receipt, bool allowPlanned, int? expectedAttemptNo)
    {
        var intent = DeleteIntent(box, receipt);
        var key = $"sbx-delete:{receipt.SandboxId}:{receipt.SandboxGeneration}";
        if (intent.IntentKey.Value != key && intent.IntentKey.Value != $"{key}:{receipt.AuthorityTerm}")
            return false;
        return HasActiveIntent(box, intent, receipt.AuthorityTerm, allowPlanned, expectedAttemptNo, box.Term);
    }

    private static bool HasActiveIntent(SandboxTransaction box, EffectIntent intent, AuthorityTerm plannedTerm,
        bool allowPlanned, int? expectedAttemptNo, AuthorityTerm? dispatchedTerm) =>
        box.Db.Database.SqlQuery<int>($"""
            SELECT 1 AS Value FROM effects
            WHERE intent_key = {intent.IntentKey.Value} AND effect_kind = {intent.EffectKind}
              AND payload_json = {intent.PayloadJson} AND payload_digest = {Sha256Digest.Compute(intent.PayloadJson).Value}
              AND planned_term = {plannedTerm.Value}
              AND ({expectedAttemptNo} IS NULL OR attempts = {expectedAttemptNo})
              AND ((effect_state IN ('dispatched', 'outcome_unknown') AND dispatched_term IS {dispatchedTerm?.Value})
                OR ({allowPlanned} AND effect_state = 'planned' AND dispatched_term IS NULL))
            """).Any();

    public Task<DeletionReceiptVerification> VerifyAuthorizationAsync(SandboxExternalId id,
        DeletionReceiptId receiptId, CancellationToken ct) =>
        VerifyAuthorizationAsync(id, receiptId, ct, expectedAttemptNo: null);

    public Task<DeletionReceiptVerification> VerifyAuthorizationAsync(SandboxExternalId id,
        DeletionReceiptId receiptId, CancellationToken ct, int? expectedAttemptNo) =>
        store.Write(db => ValidReceipt(db, id, receiptId, dispatch: true, expectedAttemptNo: expectedAttemptNo) is { } receipt
            ? DeletionReceiptVerification.Verified(receipt.SandboxId, id, receipt.SandboxGeneration)
            : DeletionReceiptVerification.Rejected(id, "No current, generation-bound deletion dispatch."), ct).AsTask();

    public async Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct) =>
        (await VerifyAuthorizationAsync(id, receiptId, ct)).IsVerified;

    public ValueTask<bool> VerifyAsync(DeletionReceipt receipt, CancellationToken ct = default) =>
        store.Write(db => ValidReceipt(db, receipt.ExternalId, receipt.ReceiptId, dispatch: false) is { } stored &&
            Digest(stored) == Digest(receipt), ct);
}
