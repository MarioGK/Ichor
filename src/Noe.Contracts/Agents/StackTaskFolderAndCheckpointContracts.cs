using Noe.Primitives;

namespace Noe.Contracts.Agents;

public enum StackMergePolicy
{
    AllOrNone,
    Independent
}

public enum CheckpointGapKind
{
    LfsObject,
    OversizedFile,
    NestedRepository,
    Symlink,
    Other
}

public enum RollbackStatus
{
    RolledBack,
    RefusedActiveTurn,
    RefusedLeaseHeld,
    RefusedGapsUnacknowledged,
    RefusedNotFound,
    RefusedStaleEpoch
}

public sealed record PrStackNode(
    int Position,
    int PrNumber,
    string BranchName,
    string BaseBranchName,
    GitRevision HeadSha,
    GitRevision BaseSha,
    RoundKey? ActiveRoundKey,
    VerificationState VerificationState,
    bool IsMerged,
    GitRevision? MergeCommitSha = null);

public sealed record PrStackDescriptor(
    WorkItemId WorkItemId,
    ProjectId ProjectId,
    string RepositoryId,
    string RootBaseBranch,
    StackMergePolicy MergePolicy,
    IReadOnlyList<PrStackNode> Nodes,
    DateTimeOffset UpdatedAtUtc);

public sealed record TaskFolderRepoEntry(
    ProjectId ProjectId,
    string RepositoryId,
    string RelativePath,
    string WorktreeId,
    LeaseId? LeaseId,
    int? PrNumber,
    GitRevision? HeadSha,
    GitRevision? BaseSha,
    RoundKey? ActiveRoundKey,
    VerificationState VerificationState,
    int MergeOrder,
    bool IsMerged);

public sealed record TaskFolderDescriptor(
    WorkItemId WorkItemId,
    WorkspaceId WorkspaceId,
    SandboxId SandboxId,
    string FolderPath,
    StackMergePolicy MergePolicy,
    LeaseId CombinedLeaseId,
    IReadOnlyList<TaskFolderRepoEntry> Repositories,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record CheckpointGap(
    string Path,
    CheckpointGapKind Kind,
    long? SizeBytes,
    string Reason);

public sealed record CheckpointRecord(
    ThreadId ThreadId,
    int Ordinal,
    string RefName,
    GitRevision Revision,
    Sha256Digest? TreeDigest,
    OwnerEpoch OwnerEpoch,
    bool IsPreRollback,
    IReadOnlyList<CheckpointGap> Gaps,
    DateTimeOffset CreatedAtUtc);

public sealed record RollbackRequest(
    RequestId RequestId,
    ThreadId ThreadId,
    string WorktreeId,
    int TargetOrdinal,
    long ExpectedFenceToken,
    OwnerEpoch ExpectedOwnerEpoch,
    UserId ActorUserId,
    bool AcknowledgeGaps);

public sealed record RollbackOutcome(
    RollbackStatus Status,
    ThreadId ThreadId,
    int TargetOrdinal,
    CheckpointRecord? PreRollbackCheckpoint,
    IReadOnlyList<CheckpointGap> NonRestorableGaps,
    string? EffectKey = null,
    string? Reason = null);
