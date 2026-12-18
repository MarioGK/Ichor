using System.Collections.Immutable;
using Noe.Contracts.Agents;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

/// <summary>
/// Captured when dispatching work, never reconstructed from the active PR on delivery.
/// RoundKey covers the repository and round number. The contract stores merge-group status separately.
/// </summary>
public readonly record struct RoundBinding(
    RoundKey RoundKey, GitRevision HeadSha, GitRevision BaseSha, Sha256Digest PolicyDigest, bool IsMergeGroup)
{
    public static RoundBinding From(VerificationRoundSnapshot snapshot) =>
        new(snapshot.RoundKey, snapshot.HeadSha, snapshot.BaseSha, snapshot.PolicyDigest, snapshot.IsMergeGroup);

    internal VerificationReason CompareTo(VerificationRoundSnapshot snapshot)
    {
        if (HeadSha != snapshot.HeadSha) return VerificationReason.HeadMismatch;
        if (BaseSha != snapshot.BaseSha) return VerificationReason.BaseMismatch;
        if (PolicyDigest != snapshot.PolicyDigest) return VerificationReason.PolicyMismatch;
        if (IsMergeGroup != snapshot.IsMergeGroup) return VerificationReason.MergeGroupMismatch;
        return RoundKey != snapshot.RoundKey ? VerificationReason.RoundMismatch : VerificationReason.None;
    }
}

public sealed record ApprovalRecord(RoundBinding Binding, Principal Owner, DateTimeOffset ApprovedAtUtc)
{
    internal bool HasOwner => Owner is { Kind: PrincipalKind.User, WorkspaceRole: WorkspaceRole.Owner, UserId: { } id }
        && id != default;
}

public sealed record TriageRecord(FindingId FindingId, FindingTriage Triage, UserId ActorUserId, DateTimeOffset TriagedAtUtc);

/// <summary>Additional policy and runner inputs absent from the public snapshot contract.</summary>
public sealed record VerificationRound(
    VerificationRoundSnapshot Snapshot,
    Sha256Digest TreeDigest,
    ImmutableArray<CheckSourceIdentity> ExpectedExternalChecks,
    FindingSeverity BlockingSeverity,
    ImmutableArray<EvidenceCheckResult> CheckResults,
    ImmutableArray<TriageRecord> Triage,
    ApprovalRecord? Approval = null,
    bool VerifiedEffectPlanned = false,
    string? ClosedReason = null)
{
    public RoundBinding Binding => RoundBinding.From(Snapshot);
}

public enum VerificationReason
{
    None,
    EmptyRequiredChecksRefused,
    AwaitingChecks,
    CheckFailed,
    BlockingFinding,
    OwnerApprovalRequired,
    RoundClosed,
    StaleRound,
    RoundMismatch,
    HeadMismatch,
    BaseMismatch,
    PolicyMismatch,
    MergeGroupMismatch,
    TreeMismatch,
    MutatedTree,
    UnexpectedSource,
    InvalidEvidence,
    DuplicateEvidence,
    InvalidFinding,
    InvalidTriage,
    InvalidOwner,
    ReceiptBindingMismatch
}

public sealed record VerificationDecision(VerificationRound Round, VerificationReason Reason)
{
    public VerificationRoundSnapshot Snapshot => Round.Snapshot;
}
