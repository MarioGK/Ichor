namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>projects</c>. A project; descriptor fields are last-writer-wins by HLC.
/// </summary>
public sealed class ProjectEntity
{
    /// <summary><c>project_id</c>: Project identifier (<c>ProjectId</c>).</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>name</c>: Project name.</summary>
    public string Name { get; set; } = "";

    /// <summary><c>description</c>: Description.</summary>
    public string? Description { get; set; }

    /// <summary><c>accent_token</c>: Accent token.</summary>
    public string AccentToken { get; set; } = "";

    /// <summary><c>default_branch</c>: Default Git branch.</summary>
    public string DefaultBranch { get; set; } = "";

    /// <summary><c>lww_hlc</c>: HLC stamp of the last descriptor write.</summary>
    public string LwwHlc { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }

    /// <summary><c>archived_at_ms</c>: Unix ms of archival.</summary>
    public long? ArchivedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: DET-ID] Table <c>project_bots</c>. The one Project Bot per project: <c>bot_thread_id = ThreadId.ForProjectBot(project_id)</c> plus <c>UNIQUE (project_id)</c>, so duplicate creation converges to one row.
/// </summary>
public sealed class ProjectBotEntity
{
    /// <summary><c>bot_thread_id</c>: Deterministic bot thread identifier.</summary>
    public string BotThreadId { get; set; } = "";

    /// <summary><c>project_id</c>: Project (unique).</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>repository_id</c>: Repository the bot serves.</summary>
    public string RepositoryId { get; set; } = "";

    /// <summary><c>accent_token</c>: Accent token.</summary>
    public string AccentToken { get; set; } = "";

    /// <summary><c>default_branch</c>: Default Git branch.</summary>
    public string DefaultBranch { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-CAS] Table <c>drive_files</c>. Drive document head (§4.1): <c>UNIQUE (project_id, path)</c> and <c>version</c> as the CAS concurrency token. A concurrent edit produces a visible conflict copy.
/// </summary>
public sealed class DriveFileEntity
{
    /// <summary><c>file_id</c>: Stable file identifier.</summary>
    public string FileId { get; set; } = "";

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>path</c>: Drive path (unique per project).</summary>
    public string Path { get; set; } = "";

    /// <summary><c>kind</c>: <c>bot_md|team_md|notes_md|digest_md|agents_md|page</c>.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>version</c>: CAS version (concurrency token).</summary>
    public long Version { get; set; }

    /// <summary><c>content</c>: Current content.</summary>
    public string Content { get; set; } = "";

    /// <summary><c>content_digest</c>: SHA-256 hex of <c>content</c>.</summary>
    public string ContentDigest { get; set; } = "";

    /// <summary><c>is_private</c>: Visible only to <c>owner_user_id</c>.</summary>
    public bool IsPrivate { get; set; }

    /// <summary><c>owner_user_id</c>: Owner of a private document.</summary>
    public string? OwnerUserId { get; set; }

    /// <summary><c>conflict_of_path</c>: For a conflict copy: the path it diverged from.</summary>
    public string? ConflictOfPath { get; set; }

    /// <summary><c>base_version</c>: For a conflict copy: the base version it was written against.</summary>
    public long? BaseVersion { get; set; }

    /// <summary><c>updated_by_user_id</c>: Last writer.</summary>
    public string UpdatedByUserId { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }

    /// <summary><c>deleted_at_ms</c>: Unix ms of deletion.</summary>
    public long? DeletedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>drive_revisions</c>. Retained immutable Drive revision <c>(file_id, version)</c>.
/// </summary>
public sealed class DriveRevisionEntity
{
    /// <summary><c>file_id</c>: Drive file.</summary>
    public string FileId { get; set; } = "";

    /// <summary><c>version</c>: Revision version.</summary>
    public long Version { get; set; }

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>path</c>: Path at this revision.</summary>
    public string Path { get; set; } = "";

    /// <summary><c>content</c>: Content at this revision.</summary>
    public string Content { get; set; } = "";

    /// <summary><c>content_digest</c>: SHA-256 hex of <c>content</c>.</summary>
    public string ContentDigest { get; set; } = "";

    /// <summary><c>base_version</c>: Version this revision was written against.</summary>
    public long? BaseVersion { get; set; }

    /// <summary><c>updated_by_user_id</c>: Writer.</summary>
    public string UpdatedByUserId { get; set; } = "";

    /// <summary><c>origin_peer_id</c>: Peer the write originated on.</summary>
    public string? OriginPeerId { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of the write.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-CAS] Table <c>drive_conflicts</c>. Visible conflict copy created when a CAS write lost (§4.1).
/// </summary>
public sealed class DriveConflictEntity
{
    /// <summary><c>conflict_id</c>: Conflict identifier.</summary>
    public string ConflictId { get; set; } = "";

    /// <summary><c>file_id</c>: Original file.</summary>
    public string FileId { get; set; } = "";

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>path</c>: Original path.</summary>
    public string Path { get; set; } = "";

    /// <summary><c>conflict_path</c>: Path of the conflict copy.</summary>
    public string ConflictPath { get; set; } = "";

    /// <summary><c>base_version</c>: Base version of the losing write.</summary>
    public long BaseVersion { get; set; }

    /// <summary><c>winning_version</c>: Version that won.</summary>
    public long WinningVersion { get; set; }

    /// <summary><c>winning_digest</c>: SHA-256 hex of the winning content.</summary>
    public string WinningDigest { get; set; } = "";

    /// <summary><c>losing_digest</c>: SHA-256 hex of the losing content.</summary>
    public string LosingDigest { get; set; } = "";

    /// <summary><c>created_by_user_id</c>: Author of the losing write.</summary>
    public string CreatedByUserId { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of detection.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>resolved_by_user_id</c>: Resolving user.</summary>
    public string? ResolvedByUserId { get; set; }

    /// <summary><c>resolved_at_ms</c>: Unix ms of resolution.</summary>
    public long? ResolvedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>repositories</c>. A Git repository attached to a project.
/// </summary>
public sealed class RepositoryEntity
{
    /// <summary><c>repository_id</c>: Repository identifier.</summary>
    public string RepositoryId { get; set; } = "";

    /// <summary><c>project_id</c>: Owning project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>host</c>: Forge host, e.g. <c>github.com</c>.</summary>
    public string Host { get; set; } = "";

    /// <summary><c>owner</c>: Repository owner/organization.</summary>
    public string Owner { get; set; } = "";

    /// <summary><c>name</c>: Repository name.</summary>
    public string Name { get; set; } = "";

    /// <summary><c>remote_url</c>: Clone URL.</summary>
    public string RemoteUrl { get; set; } = "";

    /// <summary><c>default_branch</c>: Default branch.</summary>
    public string DefaultBranch { get; set; } = "";

    /// <summary><c>github_installation_id</c>: GitHub App installation, if any.</summary>
    public long? GithubInstallationId { get; set; }

    /// <summary><c>lww_hlc</c>: HLC stamp of the last descriptor write.</summary>
    public string LwwHlc { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: DET-ID] Table <c>task_folders</c>. Multi-repository task folder for a work item (§20): one row per work item at <c>/home/node/tasks/&lt;taskId&gt;/</c>, with one combined lease.
/// </summary>
public sealed class TaskFolderEntity
{
    /// <summary><c>work_item_id</c>: Work item (deterministic key).</summary>
    public string WorkItemId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>sandbox_id</c>: Sandbox hosting the folder.</summary>
    public string SandboxId { get; set; } = "";

    /// <summary><c>folder_path</c>: Absolute folder path in the sandbox.</summary>
    public string FolderPath { get; set; } = "";

    /// <summary><c>merge_policy</c>: Stack merge policy.</summary>
    public string MergePolicy { get; set; } = "";

    /// <summary><c>combined_lease_id</c>: Combined worktree lease.</summary>
    public string CombinedLeaseId { get; set; } = "";

    /// <summary><c>repositories_json</c>: JSON array of <c>TaskFolderRepoEntry</c>.</summary>
    public string RepositoriesJson { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}
