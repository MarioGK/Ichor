using System.Collections.Immutable;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

/// <summary>
/// Pure projection over trusted records. Snapshot-only callers supply external requirements,
/// the tree and any protected-path approval at construction. The coordinator uses the stored round.
/// </summary>
public sealed class VerificationRoundReducer : IVerificationRoundReducer
{
    private readonly ImmutableArray<CheckSourceIdentity> _external;
    private readonly Sha256Digest? _tree;
    private readonly ApprovalRecord? _approval;

    public VerificationRoundReducer(
        FindingSeverity blockingSeverity = FindingSeverity.High,
        IReadOnlyList<CheckSourceIdentity>? expectedExternalChecks = null,
        Sha256Digest? treeDigest = null,
        ApprovalRecord? approval = null)
    {
        if (!Enum.IsDefined(blockingSeverity)) throw new ArgumentOutOfRangeException(nameof(blockingSeverity));
        BlockingSeverity = blockingSeverity;
        _external = expectedExternalChecks?.ToImmutableArray() ?? [];
        _tree = treeDigest;
        _approval = approval;
    }

    internal FindingSeverity BlockingSeverity { get; }

    private VerificationRound Bind(VerificationRoundSnapshot snapshot) =>
        new(snapshot, _tree ?? snapshot.Evidence.FirstOrDefault()?.TreeDigest ?? default,
            _external, BlockingSeverity, [], [], _approval);

    public VerificationRoundSnapshot Reduce(VerificationRoundSnapshot current, EvidenceRecord evidence) =>
        Reduce(Bind(current), evidence).Snapshot;

    public VerificationRoundSnapshot ReduceExternalCheck(VerificationRoundSnapshot current, ExternalCheckRecord check) =>
        ReduceExternalCheck(Bind(current), check).Snapshot;

    public VerificationRoundSnapshot ApplyFindings(VerificationRoundSnapshot current, IReadOnlyList<ReviewFinding> findings) =>
        ApplyFindings(Bind(current), findings).Snapshot;

    public VerificationRoundSnapshot Invalidate(
        VerificationRoundSnapshot current, VerificationState newState, string reason, DateTimeOffset timestampUtc)
    {
        if (!Closed(newState)) throw new ArgumentOutOfRangeException(nameof(newState));
        ArgumentException.ThrowIfNullOrWhiteSpace(reason);
        return Closed(current.VerificationState) ? current : current with
        {
            VerificationState = newState,
            UpdatedAtUtc = Latest(current, timestampUtc)
        };
    }

    public NoeResult<ProofOfWorkPacket> BuildProofOfWork(
        VerificationRoundSnapshot snapshot, PowId powId, WorkItemId workItemId, Sha256Digest treeDigest,
        IReadOnlyList<EvidenceCheckResult> checkResults, IReadOnlyList<ProofOfWorkClaim> claims, DateTimeOffset generatedAtUtc)
    {
        if (_tree.HasValue && treeDigest != _tree)
            return NoeResult<ProofOfWorkPacket>.Failure(NoeErrorCode.ValidationFailed, "Wrong round tree.");
        var round = Bind(snapshot) with { TreeDigest = treeDigest, CheckResults = checkResults.ToImmutableArray() };
        return ProofOfWorkPacketBuilder.Build(round, powId, workItemId, claims, generatedAtUtc);
    }

    internal static EvidenceVerdict Verdict(EvidenceCheckResult check) =>
        check.Passed && check.FaultKind == null ? EvidenceVerdict.Passed : EvidenceVerdict.Failed;

    internal static bool Closed(VerificationState state) =>
        state is VerificationState.Superseded or VerificationState.Invalidated;

    internal static DateTimeOffset Latest(VerificationRoundSnapshot snapshot, DateTimeOffset timestamp) =>
        timestamp > snapshot.UpdatedAtUtc ? timestamp.ToUniversalTime() : snapshot.UpdatedAtUtc;

    private static bool HasValidKey(VerificationRoundSnapshot snapshot) =>
        snapshot.RoundKey == RoundKey.Create(snapshot.ProjectId, snapshot.RepositoryId, snapshot.PrNumber,
            snapshot.HeadSha, snapshot.BaseSha, snapshot.PolicyDigest, snapshot.Round);

    internal static bool Consistent(VerificationRound round) =>
        HasValidKey(round.Snapshot) && round.Snapshot.HasConsistentEvidence &&
        round.Snapshot.Evidence.All(e => e.TreeDigest == round.TreeDigest && e.SourceIdentity == null) &&
        round.Snapshot.ExternalChecks.All(c => round.ExpectedExternalChecks.Contains(c.Source));

    private static bool Seen(VerificationRoundSnapshot snapshot, EvidenceId id) =>
        snapshot.Evidence.Any(e => e.EvidenceId == id) || snapshot.ExternalChecks.Any(c => c.EvidenceId == id);

    internal static VerificationDecision Reduce(VerificationRound round, EvidenceRecord evidence)
    {
        var current = round.Snapshot;
        if (Closed(current.VerificationState)) return new(round, VerificationReason.RoundClosed);
        if (evidence.HeadSha != current.HeadSha) return new(round, VerificationReason.HeadMismatch);
        if (evidence.PolicyDigest != current.PolicyDigest) return new(round, VerificationReason.PolicyMismatch);
        if (evidence.RoundKey != current.RoundKey || !HasValidKey(current)) return new(round, VerificationReason.RoundMismatch);
        if (round.TreeDigest != default && evidence.TreeDigest != round.TreeDigest)
            return new(round, VerificationReason.TreeMismatch);
        if (evidence.EvidenceId == default || evidence.TreeDigest == default || evidence.Attempt < 0 ||
            string.IsNullOrWhiteSpace(evidence.Subject) || evidence.SourceIdentity is not null ||
            evidence.Kind is not (EvidenceKind.Check or EvidenceKind.Qa or EvidenceKind.Review) ||
            !Enum.IsDefined(evidence.Verdict))
            return new(round, VerificationReason.InvalidEvidence);
        if (Seen(current, evidence.EvidenceId)) return new(round, VerificationReason.DuplicateEvidence);

        var frozen = evidence with { ArtifactRefs = evidence.ArtifactRefs.ToImmutableArray() };
        return Evaluate(round with
        {
            TreeDigest = evidence.TreeDigest,
            Snapshot = current with
            {
                Evidence = current.Evidence.Append(frozen).ToImmutableArray(),
                UpdatedAtUtc = Latest(current, evidence.CreatedAtUtc)
            }
        });
    }

    internal static VerificationDecision ReduceExternalCheck(VerificationRound round, ExternalCheckRecord check)
    {
        var current = round.Snapshot;
        if (Closed(current.VerificationState)) return new(round, VerificationReason.RoundClosed);
        if (!HasValidKey(current)) return new(round, VerificationReason.RoundMismatch);
        if (check.HeadSha != current.HeadSha) return new(round, VerificationReason.HeadMismatch);
        if (check.Source.IsNoeSelfCheck || !round.ExpectedExternalChecks.Contains(check.Source))
            return new(round, VerificationReason.UnexpectedSource);
        if (check.EvidenceId == default || check.Attempt < 0 || !Enum.IsDefined(check.Verdict))
            return new(round, VerificationReason.InvalidEvidence);
        if (Seen(current, check.EvidenceId)) return new(round, VerificationReason.DuplicateEvidence);

        return Evaluate(round with
        {
            Snapshot = current with
            {
                ExternalChecks = current.ExternalChecks.Append(check).ToImmutableArray(),
                UpdatedAtUtc = Latest(current, check.RecordedAtUtc)
            }
        });
    }

    internal static VerificationDecision ApplyFindings(VerificationRound round, IReadOnlyList<ReviewFinding> findings)
    {
        var current = round.Snapshot;
        if (Closed(current.VerificationState)) return new(round, VerificationReason.RoundClosed);
        if (!HasValidKey(current)) return new(round, VerificationReason.RoundMismatch);
        var byId = current.Findings.ToDictionary(f => f.FindingId);
        foreach (var finding in findings)
        {
            // Replaying Review must neither overwrite human triage nor silently downgrade a finding.
            if (finding.FindingId == default || finding.Triage != FindingTriage.Open || !Enum.IsDefined(finding.Severity))
                return new(round, VerificationReason.InvalidFinding);
            if (!byId.TryAdd(finding.FindingId, finding) &&
                byId[finding.FindingId] with { Triage = FindingTriage.Open } != finding)
                return new(round, VerificationReason.InvalidFinding);
        }

        return Evaluate(round with { Snapshot = current with { Findings = byId.Values.ToImmutableArray() } });
    }

    internal static VerificationDecision Evaluate(VerificationRound round)
    {
        var current = round.Snapshot;
        if (Closed(current.VerificationState)) return new(round, VerificationReason.RoundClosed);

        var reason = Gate(round);
        var state = reason switch
        {
            VerificationReason.None => VerificationState.Verified,
            VerificationReason.CheckFailed => VerificationState.Failed,
            _ => VerificationState.Pending
        };
        return new(round with { Snapshot = current with { VerificationState = state } }, reason);
    }

    private static VerificationReason Gate(VerificationRound round)
    {
        var snapshot = round.Snapshot;
        if (snapshot.ExpectedRequiredChecks.Count == 0) return VerificationReason.EmptyRequiredChecksRefused;
        if (!Consistent(round)) return VerificationReason.InvalidEvidence;

        bool pending = false;
        foreach (var verdict in RequiredVerdicts(round))
        {
            if (verdict == EvidenceVerdict.Pending) pending = true;
            else if (verdict != EvidenceVerdict.Passed) return VerificationReason.CheckFailed;
        }

        if (pending) return VerificationReason.AwaitingChecks;
        // Severity is declared in descending order, starting at Critical.
        if (snapshot.Findings.Any(f => f.Triage == FindingTriage.Open && f.Severity <= round.BlockingSeverity))
            return VerificationReason.BlockingFinding;
        if (snapshot.ProtectedPathTriggered &&
            (!snapshot.ProtectedPathApproved || round.Approval is not { HasOwner: true } || round.Approval.Binding != round.Binding))
            return VerificationReason.OwnerApprovalRequired;
        return VerificationReason.None;
    }

    private static IEnumerable<EvidenceVerdict> RequiredVerdicts(VerificationRound round)
    {
        var snapshot = round.Snapshot;
        var local = snapshot.Evidence.Where(e => e.Kind == EvidenceKind.Check).ToLookup(e => e.Subject);
        foreach (var name in snapshot.ExpectedRequiredChecks)
            yield return LatestAttempt(local[name].Select(e => (e.Attempt, e.Verdict)));

        foreach (var kind in new[] { EvidenceKind.Qa, EvidenceKind.Review })
        {
            var subjects = snapshot.Evidence.Where(e => e.Kind == kind).ToLookup(e => e.Subject);
            if (subjects.Count == 0) yield return EvidenceVerdict.Pending;
            foreach (var subject in subjects)
                yield return LatestAttempt(subject.Select(e => (e.Attempt, e.Verdict)));
        }

        var external = snapshot.ExternalChecks.ToLookup(c => c.Source);
        foreach (var source in round.ExpectedExternalChecks)
            yield return LatestAttempt(external[source].Select(c => (c.Attempt, c.Verdict)));
    }

    private static EvidenceVerdict LatestAttempt(IEnumerable<(int Attempt, EvidenceVerdict Verdict)> records)
    {
        // Delivery order does not decide the winner. Completion beats pending for the same
        // attempt, and contradictory terminal results fail closed.
        int latest = -1;
        var verdict = EvidenceVerdict.Pending;
        foreach (var entry in records)
        {
            if (entry.Attempt > latest)
                (latest, verdict) = entry;
            else if (entry.Attempt == latest && entry.Verdict != EvidenceVerdict.Pending)
                verdict = verdict == EvidenceVerdict.Pending || verdict == entry.Verdict
                    ? entry.Verdict : EvidenceVerdict.Failed;
        }
        return verdict;
    }
}
