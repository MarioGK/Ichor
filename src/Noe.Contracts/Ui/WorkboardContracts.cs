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
/// <param name="LocalPath">A folder of this host that was imported. Empty when servers clone <paramref name="RemoteUrl"/>.</param>
public sealed record ProjectRepoSummary(
    string RepoId,
    ProjectId ProjectId,
    string Alias,
    string LocalPath,
    string? RemoteUrl,
    string DefaultBranch,
    bool IsPrimary,
    DateTimeOffset CreatedAt)
{
    /// <summary>Where the repository came from, for people.</summary>
    public string Source => RemoteUrl ?? LocalPath;
}

/// <summary>
/// Durable checklist item managed by a Project Bot (Live Mission Checklist — zero Kanban).
/// Items sharing a <see cref="MissionId"/> render as a numbered Mission with a progress bar and live
/// 1-line worker heartbeats; standalone items (<see cref="MissionId"/> == null) render in the flat "Up Next" list.
/// Unchecked items remain pinned into the Bot's prompt across background compaction so no instruction is ever dropped.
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
    DateTimeOffset UpdatedAt,
    string? MissionId = null,
    string? MissionTitle = null,
    int StepOrder = 0,
    string? LiveStatusLine = null,
    DateTimeOffset? LastHeartbeatAt = null);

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

/// <param name="LocalPath">A Git address that servers clone, or a folder on this host that is imported once.</param>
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
    string? ApprovalReason = null,
    string? MissionId = null,
    string? MissionTitle = null,
    int StepOrder = 0);

public sealed record UpdateWorkItemRequest(
    WorkItemStatus? Status = null,
    string? Title = null,
    string? Goal = null,
    IReadOnlyList<string>? TargetRepoAliases = null,
    ThreadId? WorkerThreadId = null,
    string? TaskFolderId = null,
    string? ProofSummary = null,
    long? ExpectedRevision = null,
    string? LiveStatusLine = null);
