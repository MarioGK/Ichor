namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>threads</c>. A thread. Descriptor fields (title, status, visibility) are last-writer-wins; ownership lives in <c>thread_owners</c> (AUTH).
/// </summary>
public sealed class ThreadEntity
{
    /// <summary><c>thread_id</c>: Thread identifier (<c>ThreadId</c>).</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Workspace, when shared.</summary>
    public string? WorkspaceId { get; set; }

    /// <summary><c>parent_thread_id</c>: Parent thread for subagents, sides and forks.</summary>
    public string? ParentThreadId { get; set; }

    /// <summary><c>root_thread_id</c>: Root of the thread tree.</summary>
    public string? RootThreadId { get; set; }

    /// <summary><c>work_item_id</c>: Work item the thread serves.</summary>
    public string? WorkItemId { get; set; }

    /// <summary><c>kind</c>: <c>bot|specialist|subagent|side|fork</c>.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>specialist_role</c>: Specialist role, when <c>kind = specialist</c>.</summary>
    public string? SpecialistRole { get; set; }

    /// <summary><c>title</c>: Title.</summary>
    public string Title { get; set; } = "";

    /// <summary><c>status</c>: <c>working|waiting|failed|idle</c>.</summary>
    public string Status { get; set; } = "";

    /// <summary><c>visibility</c>: <c>active|settled|archived</c>.</summary>
    public string Visibility { get; set; } = "";

    /// <summary><c>created_by_user_id</c>: Creating user.</summary>
    public string? CreatedByUserId { get; set; }

    /// <summary><c>lww_hlc</c>: HLC stamp of the last descriptor write.</summary>
    public string LwwHlc { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>thread_owners</c>. Thread ownership history <c>(thread_id, owner_epoch) → owner_peer_id</c> (§4.4). Epochs change only through the authoritative transfer machine; a partial unique index allows exactly one current owner per thread.
/// </summary>
public sealed class ThreadOwnerEntity
{
    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch (&gt; 0).</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>owner_peer_id</c>: Owning peer for this epoch.</summary>
    public string OwnerPeerId { get; set; } = "";

    /// <summary><c>authority_term</c>: Authority term that committed the epoch.</summary>
    public long AuthorityTerm { get; set; }

    /// <summary><c>authority_log_index</c>: Authority log index of the commit.</summary>
    public long AuthorityLogIndex { get; set; }

    /// <summary><c>transfer_id</c>: Transfer that produced this epoch, if any.</summary>
    public string? TransferId { get; set; }

    /// <summary><c>committed_at_ms</c>: Unix ms of commit.</summary>
    public long CommittedAtMs { get; set; }

    /// <summary><c>superseded_at_ms</c>: Unix ms a newer epoch replaced this one; null = current owner.</summary>
    public long? SupersededAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>work_items</c>. A unit of work spanning one or more projects, driven by a Project Bot.
/// </summary>
public sealed class WorkItemEntity
{
    /// <summary><c>work_item_id</c>: Work item identifier (<c>WorkItemId</c>).</summary>
    public string WorkItemId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>primary_project_id</c>: Primary project.</summary>
    public string PrimaryProjectId { get; set; } = "";

    /// <summary><c>additional_project_ids_json</c>: JSON array of additional project IDs.</summary>
    public string AdditionalProjectIdsJson { get; set; } = "";

    /// <summary><c>bot_thread_id</c>: Driving Project Bot thread.</summary>
    public string BotThreadId { get; set; } = "";

    /// <summary><c>title</c>: Title.</summary>
    public string Title { get; set; } = "";

    /// <summary><c>summary</c>: Summary.</summary>
    public string? Summary { get; set; }

    /// <summary><c>state</c>: Work item state.</summary>
    public string State { get; set; } = "";

    /// <summary><c>active_specialist</c>: Active specialist role.</summary>
    public string? ActiveSpecialist { get; set; }

    /// <summary><c>pr_number</c>: Pull request number.</summary>
    public int? PrNumber { get; set; }

    /// <summary><c>head_sha</c>: Head revision.</summary>
    public string? HeadSha { get; set; }

    /// <summary><c>base_sha</c>: Base revision.</summary>
    public string? BaseSha { get; set; }

    /// <summary><c>owner_epoch</c>: Owner epoch of the bot thread.</summary>
    public long? OwnerEpoch { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}
