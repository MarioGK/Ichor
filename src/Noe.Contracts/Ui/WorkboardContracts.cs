using Noe.Primitives;

namespace Noe.Contracts.Ui;

public enum WorkItemStatus
{
    Inbox,
    Queued,
    Running,
    NeedsYou,
    Done,
    Failed,
    Archived
}

/// <summary>
/// A Git repository attached to a multi-repo Project.
/// Each Project may own 0..N attached repositories while keeping exactly 1 Project Bot.
/// </summary>
public sealed record ProjectRepoSummary(
    string RepoId,
    ProjectId ProjectId,
    string Alias,
    string LocalPath,
    string? RemoteUrl,
    string DefaultBranch,
    bool IsPrimary,
    DateTimeOffset CreatedAt);

/// <summary>
/// Durable Workboard item managed by a Project Bot. Workers are auto-spawned from ready items;
/// destructive/external actions pause in <see cref="WorkItemStatus.NeedsYou"/>.
/// </summary>
public sealed record WorkItemSummary(
    string WorkItemId,
    ProjectId ProjectId,
    string Title,
    string Goal,
    WorkItemStatus Status,
    IReadOnlyList<string> TargetRepoAliases,
    IReadOnlyList<string> DependsOnWorkItemIds,
    ThreadId? WorkerThreadId,
    string? TaskFolderId,
    bool RequiresApproval,
    string? ApprovalReason,
    string? ProofSummary,
    long Revision,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public sealed record WorkboardSnapshot(
    ProjectId ProjectId,
    string ProjectSlug,
    ThreadId BotThreadId,
    IReadOnlyList<ProjectRepoSummary> Repositories,
    IReadOnlyList<WorkItemSummary> Items,
    long Revision,
    DateTimeOffset? LastCompactedAt);

public sealed record ProjectBotDigest(
    ProjectId ProjectId,
    string DigestMarkdown,
    int RepositoryCount,
    int ActiveWorkItemCount,
    int RunningWorkerCount,
    int NeedsYouCount,
    long Revision);

public sealed record AttachProjectRepoRequest(
    string Alias,
    string LocalPath,
    string? RemoteUrl = null,
    string DefaultBranch = "main",
    bool IsPrimary = false);

public sealed record CreateWorkItemRequest(
    string Title,
    string Goal,
    IReadOnlyList<string>? TargetRepoAliases = null,
    IReadOnlyList<string>? DependsOnWorkItemIds = null,
    bool AutoSpawn = true,
    bool RequiresApproval = false,
    string? ApprovalReason = null);

public sealed record UpdateWorkItemRequest(
    WorkItemStatus? Status = null,
    string? Title = null,
    string? Goal = null,
    IReadOnlyList<string>? TargetRepoAliases = null,
    ThreadId? WorkerThreadId = null,
    string? TaskFolderId = null,
    string? ProofSummary = null,
    long? ExpectedRevision = null);
