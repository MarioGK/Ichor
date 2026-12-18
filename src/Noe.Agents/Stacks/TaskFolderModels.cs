using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Configuration options for <see cref="TaskFolderService"/>.
/// </summary>
public sealed class TaskFolderServiceOptions
{
    /// <summary>
    /// Optional root directory for real-Git multi-repo task folders (<c>&lt;root&gt;/tasks/&lt;taskId&gt;/&lt;repoSlug&gt;</c>).
    /// </summary>
    public string? WorktreeRoot { get; set; }

    /// <summary>
    /// Default TTL for combined multi-repo worktree mutation leases.
    /// </summary>
    public TimeSpan DefaultLeaseTtl { get; set; } = TimeSpan.FromMinutes(5);

    /// <summary>
    /// Optional wait timeout when acquiring combined multi-repo worktree leases.
    /// </summary>
    public TimeSpan? DefaultLeaseWaitTimeout { get; set; }
}

/// <summary>
/// Per-repository specification used to provision a real-Git multi-repo task folder.
/// </summary>
public sealed record TaskFolderRepoProvisionSpec(
    ProjectId ProjectId,
    string RepositoryId,
    string RepoSlug,
    string LocalRepositoryPath,
    string Revision,
    int MergeOrder,
    string? BranchName = null,
    string BaseBranch = "main");

/// <summary>
/// Request to provision a multi-repo task folder with coordinated Git worktrees and a combined sorted-order lease.
/// </summary>
public sealed record TaskFolderProvisionRequest(
    WorkItemId WorkItemId,
    WorkspaceId WorkspaceId,
    SandboxId SandboxId,
    ThreadId OwnerThreadId,
    OwnerEpoch OwnerEpoch,
    IReadOnlyList<TaskFolderRepoProvisionSpec> Repositories,
    StackMergePolicy MergePolicy = StackMergePolicy.AllOrNone,
    RunId? RunId = null,
    LeaseMode LeaseMode = LeaseMode.Write,
    TimeSpan? LeaseTtl = null,
    TimeSpan? LeaseWaitTimeout = null,
    string LeaseReason = "multi-repo task folder");

/// <summary>
/// Outcome status of coordinating merges across repositories in a multi-repo task folder (§20.9).
/// </summary>
public enum TaskFolderMergeStatus
{
    AllMerged,
    PartiallyMergedIndependent,
    HeldWaitingForVerification,
    FailedBeforeAnyMerge,
    PartialFailureNeedsYou,
    PendingMergeQueue,
    ReconciliationRequired
}

/// <summary>
/// Ready-to-submit revert-PR action generated for an already-merged repository when a later repository fails
/// during a non-atomic cross-repository merge (§20.9).
/// </summary>
public sealed record RevertPrAction(
    ProjectId ProjectId,
    string RepositoryId,
    int OriginalPrNumber,
    GitRevision MergeCommitSha,
    string BaseBranch,
    string RevertBranchName,
    string Title,
    string Body);

/// <summary>
/// Record of a repository PR that merged during a task-folder merge run.
/// </summary>
public sealed record MergedTaskRepoPr(
    ProjectId ProjectId,
    string RepositoryId,
    int MergeOrder,
    int PrNumber,
    GitRevision HeadSha,
    GitRevision MergeCommitSha,
    MergeOutcome Outcome,
    RevertPrAction? RevertAction = null);

/// <summary>
/// Record of a repository PR whose merge failed.
/// </summary>
public sealed record FailedTaskRepoPr(
    ProjectId ProjectId,
    string RepositoryId,
    int MergeOrder,
    int PrNumber,
    GitRevision HeadSha,
    MergeStatus? MergeStatus,
    NoeError? Error,
    string Reason,
    MergeOutcome? Outcome = null);

/// <summary>
/// Record of a repository PR that was skipped or held during a task-folder merge run.
/// </summary>
public sealed record SkippedTaskRepoPr(
    ProjectId ProjectId,
    string RepositoryId,
    int MergeOrder,
    int? PrNumber,
    VerificationState VerificationState,
    string Reason);

/// <summary>
/// Request to execute policy-driven merges across a multi-repo task folder.
/// </summary>
public sealed record TaskFolderMergeRequest(
    WorkItemId WorkItemId,
    AuthorityTerm AuthorityTerm,
    Sha256Digest PolicyDigest,
    UserId? RequestedByUserId = null,
    IReadOnlyDictionary<ProjectId, string>? BaseBranchesByProject = null,
    IReadOnlyDictionary<ProjectId, Sha256Digest>? PolicyDigestsByProject = null,
    bool IsMergeGroup = false,
    string DefaultBaseBranch = "main");

/// <summary>
/// Optional read-only queue lookup for merge executors. Only an explicit observation
/// that the PR left the queue without landing can authorize a partial-failure plan.
/// </summary>
public interface IQueuedMergeReconciler
{
    Task<QueuedMergeObservation> ReconcileQueuedMergeAsync(MergeRequest original, CancellationToken ct);
}

public sealed record QueuedMergeObservation(MergeOutcome Outcome, bool RemovedWithoutMerge = false);

/// <summary>
/// Result of executing a multi-repo task folder merge pass, including explicit non-atomic partial-failure
/// escalation (<see cref="TaskFolderMergeStatus.PartialFailureNeedsYou"/>) and revert-PR actions (§20.9).
/// </summary>
public sealed record TaskFolderMergeOutcome(
    WorkItemId WorkItemId,
    StackMergePolicy MergePolicy,
    TaskFolderMergeStatus Status,
    bool RaisesNeedsYou,
    NeedsYouKind? NeedsYouKind,
    IReadOnlyList<MergedTaskRepoPr> AlreadyMergedPrs,
    FailedTaskRepoPr? FailedPr,
    IReadOnlyList<SkippedTaskRepoPr> SkippedPrs,
    IReadOnlyList<RevertPrAction> RevertActions,
    TaskFolderDescriptor UpdatedFolder,
    string Summary,
    DateTimeOffset CompletedAtUtc);
