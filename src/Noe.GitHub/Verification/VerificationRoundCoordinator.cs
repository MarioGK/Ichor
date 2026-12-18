using System.Collections.Immutable;
using System.Text.Json;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.Data.Journals;
using Noe.GitHub.Evidence;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

/// <summary>The sole path from a trusted, round-bound event to a verified outbox intent.</summary>
public sealed class VerificationRoundCoordinator(
    IVerificationRoundStore store, VerificationRoundReducer reducer, TimeProvider clock,
    AttachmentCasStore? artifacts = null)
{
    public const string VerifiedEffectKind = "proof_of_work.verified";

    public ValueTask<VerificationDecision> OpenAsync(
        PolicySnapshot policy, string repositoryId, int prNumber, int roundNumber, GitRevision headSha,
        Sha256Digest treeDigest, bool isMergeGroup, bool protectedPathTriggered, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(treeDigest.Value);
        var snapshot = VerificationRoundSnapshot.CreatePending(policy.ProjectId, repositoryId, prNumber, roundNumber,
            headSha, policy.TrustedBase, policy.Digest, isMergeGroup, policy.MergePolicy.RequiredChecks, clock.GetUtcNow())
            with { ProtectedPathTriggered = protectedPathTriggered };
        var external = policy.MergePolicy.ExternalChecks.Select(c => new CheckSourceIdentity(c.Name, c.App)).ToImmutableArray();
        var next = new VerificationRound(snapshot, treeDigest, external, reducer.BlockingSeverity, [], []);

        return store.ApplyAsync(rows =>
        {
            if (rows.Get(snapshot.RoundKey) is { } existing)
            {
                var reason = next.Binding.CompareTo(existing.Snapshot);
                if (reason != VerificationReason.None) return Reject(existing, reason);
                if (existing.TreeDigest != treeDigest) return Reject(existing, VerificationReason.TreeMismatch);
                if (existing.Snapshot.ProtectedPathTriggered != protectedPathTriggered ||
                    !existing.ExpectedExternalChecks.SequenceEqual(external) ||
                    !existing.Snapshot.ExpectedRequiredChecks.SequenceEqual(snapshot.ExpectedRequiredChecks))
                    return Reject(existing, VerificationReason.PolicyMismatch);

                return new(VerificationRoundReducer.Evaluate(existing), []);
            }

            var last = rows.Latest(policy.ProjectId, repositoryId, prNumber);
            if (last != null && last.Snapshot.Round >= roundNumber)
                return Reject(last, VerificationReason.StaleRound);

            var decision = VerificationRoundReducer.Evaluate(next);
            if (last == null || VerificationRoundReducer.Closed(last.Snapshot.VerificationState))
                return new(decision, [decision.Round]);

            var closed = Close(last, VerificationState.Superseded, "Newer round opened", snapshot.UpdatedAtUtc);
            return new(decision, [closed, decision.Round]);
        }, ct);
    }

    public ValueTask<VerificationDecision> InvalidateAsync(RoundBinding binding, string reason, CancellationToken ct = default) =>
        UpdateAsync(binding, round => new(Close(round, VerificationState.Invalidated, reason, clock.GetUtcNow()),
            VerificationReason.RoundClosed), ct);

    private VerificationRound Close(VerificationRound round, VerificationState state, string reason, DateTimeOffset now) =>
        round with { Snapshot = reducer.Invalidate(round.Snapshot, state, reason, now), ClosedReason = reason };

    public async ValueTask<VerificationDecision> RecordCheckAsync(
        RoundBinding binding, EvidenceCheckResult result, int attempt, CancellationToken ct = default)
    {
        var check = result with { ArtifactDigests = result.ArtifactDigests.ToImmutableArray() };
        // Hash the runner's original execution (including its evidence ID) outside the writer.
        // UpdateAsync rechecks the binding against the stored round after the artifact reads.
        var receipt = artifacts == null ? null : await EvidenceReceipt.ReadVerifiedAsync(artifacts, binding, check, ct);
        return await UpdateAsync(binding, round =>
        {
            if (check.TreeShaBefore != round.TreeDigest) return new(round, VerificationReason.TreeMismatch);
            if (check.EnvDigest == default || check.CheckDefinitionDigest == default || check.DependencyInputsDigest == default)
                return new(round, VerificationReason.InvalidEvidence);
            if (receipt == null || !round.Snapshot.ExpectedRequiredChecks.Contains(check.CheckName, StringComparer.Ordinal))
                return new(round, VerificationReason.ReceiptBindingMismatch);

            var evidence = new EvidenceRecord(check.EvidenceId, binding.RoundKey, EvidenceKind.Check, check.CheckName,
                attempt, binding.HeadSha, round.TreeDigest, binding.PolicyDigest, check.EnvDigest,
                VerificationRoundReducer.Verdict(check), check.ArtifactDigests, null, check.ExecutedAtUtc);
            var decision = VerificationRoundReducer.Reduce(round, evidence);
            if (decision.Round == round) return decision;
            var recorded = decision.Round with { CheckResults = round.CheckResults.Add(check) };
            return check.TreeMutated
                ? new(recorded, VerificationReason.MutatedTree)
                : decision with { Round = recorded };
        }, ct);
    }

    /// <summary>
    /// Accept QA, Review and pending local attempts. Terminal runner verdicts must come through RecordCheckAsync.
    /// Review and its findings can be submitted together so publication cannot race the findings.
    /// </summary>
    public ValueTask<VerificationDecision> RecordEvidenceAsync(
        RoundBinding binding, EvidenceRecord evidence, IReadOnlyList<ReviewFinding>? findings = null,
        CancellationToken ct = default)
    {
        var frozen = evidence with { ArtifactRefs = evidence.ArtifactRefs.ToImmutableArray() };
        var review = findings?.ToImmutableArray() ?? [];
        return UpdateAsync(binding, round =>
        {
            if (frozen.Kind == EvidenceKind.Check && frozen.Verdict != EvidenceVerdict.Pending ||
                review.Length > 0 && frozen.Kind != EvidenceKind.Review)
                return new(round, VerificationReason.InvalidEvidence);

            var decision = VerificationRoundReducer.Reduce(round, frozen);
            if (review.IsEmpty || decision.Round == round) return decision;
            var joined = VerificationRoundReducer.ApplyFindings(decision.Round, review);
            return joined.Reason == VerificationReason.InvalidFinding ? new(round, joined.Reason) : joined;
        }, ct);
    }

    public ValueTask<VerificationDecision> RecordExternalCheckAsync(
        RoundBinding binding, ExternalCheckRecord check, CancellationToken ct = default) =>
        UpdateAsync(binding, round => VerificationRoundReducer.ReduceExternalCheck(round, check), ct);

    public ValueTask<VerificationDecision> ApplyFindingsAsync(
        RoundBinding binding, IReadOnlyList<ReviewFinding> findings, CancellationToken ct = default)
    {
        var frozen = findings.ToImmutableArray();
        return UpdateAsync(binding, round => VerificationRoundReducer.ApplyFindings(round, frozen), ct);
    }

    public ValueTask<VerificationDecision> TriageAsync(
        RoundBinding binding, FindingId findingId, FindingTriage triage, UserId actorUserId, CancellationToken ct = default) =>
        UpdateAsync(binding, round =>
        {
            var snapshot = round.Snapshot;
            var finding = snapshot.Findings.SingleOrDefault(f => f.FindingId == findingId);
            if (actorUserId == default || triage is not (FindingTriage.Resolved or FindingTriage.Irrelevant) ||
                finding?.Triage != FindingTriage.Open)
                return new(round, VerificationReason.InvalidTriage);

            var now = clock.GetUtcNow();
            return VerificationRoundReducer.Evaluate(round with
            {
                Triage = round.Triage.Add(new(findingId, triage, actorUserId, now)),
                Snapshot = snapshot with
                {
                    Findings = snapshot.Findings.Select(f => f == finding ? f with { Triage = triage } : f).ToImmutableArray(),
                    UpdatedAtUtc = VerificationRoundReducer.Latest(snapshot, now)
                }
            });
        }, ct);

    /// <summary>The owner principal must have been resolved by the trusted host.</summary>
    public ValueTask<VerificationDecision> ApproveAsync(
        RoundBinding binding, ApprovalRecord approval, CancellationToken ct = default) =>
        UpdateAsync(binding, round =>
        {
            var reason = approval.Binding.CompareTo(round.Snapshot);
            if (reason != VerificationReason.None) return new(round, reason);
            if (!approval.HasOwner || !round.Snapshot.ProtectedPathTriggered)
                return new(round, VerificationReason.InvalidOwner);
            if (round.Approval != null) return new(round, VerificationReason.DuplicateEvidence);

            return VerificationRoundReducer.Evaluate(round with
            {
                Approval = approval,
                Snapshot = round.Snapshot with
                {
                    ProtectedPathApproved = true,
                    UpdatedAtUtc = VerificationRoundReducer.Latest(round.Snapshot, approval.ApprovedAtUtc)
                }
            });
        }, ct);

    private static VerificationWrite Reject(VerificationRound round, VerificationReason reason) =>
        new(new(round, reason), []);

    private ValueTask<VerificationDecision> UpdateAsync(
        RoundBinding binding, Func<VerificationRound, VerificationDecision> reduce, CancellationToken ct) =>
        store.ApplyAsync(rows =>
        {
            var current = rows.Get(binding.RoundKey) ?? throw new KeyNotFoundException("Unknown verification round.");
            if (VerificationRoundReducer.Closed(current.Snapshot.VerificationState))
                return Reject(current, VerificationReason.RoundClosed);
            var mismatch = binding.CompareTo(current.Snapshot);
            if (mismatch != VerificationReason.None) return Reject(current, mismatch);

            var decision = reduce(current);
            if (decision.Round == current) return new(decision, []);

            // A retry may arrive already completed. Reopen Failed as Pending before applying
            // its successful completion, in the same write unit as the verification.
            var next = decision.Round;
            if (decision.Snapshot.VerificationState != VerificationState.Verified || current.VerifiedEffectPlanned)
                return new(decision, [next]);

            var pending = current.Snapshot.VerificationState == VerificationState.Failed
                ? current with { Snapshot = current.Snapshot with { VerificationState = VerificationState.Pending } }
                : current;
            if (pending.Snapshot.VerificationState != VerificationState.Pending)
                throw new InvalidOperationException("Only Pending can publish a verification.");

            var key = binding.RoundKey.Value;
            var intent = new EffectIntent(new IntentKey($"pow-verified:{key}"), VerifiedEffectKind, decision.Snapshot.ProjectId,
                JsonSerializer.Serialize(new { roundKey = key }), key);
            next = next with { VerifiedEffectPlanned = true };
            return new(decision with { Round = next }, pending == current ? [next] : [pending, next], intent);
        }, ct);
}
