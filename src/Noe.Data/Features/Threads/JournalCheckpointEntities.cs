namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>journal_generations</c>. A journal file generation <c>journals/&lt;threadId&gt;/&lt;generation&gt;.jsonl</c> (§5.9).
/// </summary>
public sealed class JournalGenerationEntity
{
    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>generation</c>: Journal generation (<c>JournalGeneration</c>).</summary>
    public long Generation { get; set; }

    /// <summary><c>owner_peer_id</c>: Peer that writes the generation.</summary>
    public string OwnerPeerId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch of the writer.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>relative_path</c>: Path relative to the data directory.</summary>
    public string RelativePath { get; set; } = "";

    /// <summary><c>state</c>: <c>open|sealed|quarantined</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>last_seq</c>: Last committed frame sequence (0 = none).</summary>
    public long LastSeq { get; set; }

    /// <summary><c>byte_end</c>: Committed byte end.</summary>
    public long ByteEnd { get; set; }

    /// <summary><c>last_sha256</c>: SHA-256 hex of the last committed frame.</summary>
    public string? LastSha256 { get; set; }

    /// <summary><c>opened_at_ms</c>: Unix ms of open.</summary>
    public long OpenedAtMs { get; set; }

    /// <summary><c>sealed_at_ms</c>: Unix ms of seal.</summary>
    public long? SealedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>journal_refs</c>. Committed journal frame reference <c>(thread_id, generation, seq, byte_end, sha256)</c> (§5.9): written only after the frame is flushed to disk.
/// </summary>
public sealed class JournalRefEntity
{
    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>generation</c>: Journal generation.</summary>
    public long Generation { get; set; }

    /// <summary><c>seq</c>: Frame sequence.</summary>
    public long Seq { get; set; }

    /// <summary><c>frame_id</c>: Frame identifier.</summary>
    public string FrameId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch of the frame.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>byte_end</c>: Byte offset just past the frame.</summary>
    public long ByteEnd { get; set; }

    /// <summary><c>frame_sha256</c>: SHA-256 hex of the frame.</summary>
    public string FrameSha256 { get; set; } = "";

    /// <summary><c>prev_sha256</c>: SHA-256 hex of the previous frame (hash chain).</summary>
    public string? PrevSha256 { get; set; }

    /// <summary><c>recovered_orphan</c>: Re-committed by recovery as orphaned but durable.</summary>
    public bool RecoveredOrphan { get; set; }

    /// <summary><c>committed_at_ms</c>: Unix ms of commit.</summary>
    public long CommittedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>attachment_manifests</c>. Attachment staged in the content-addressed store <c>attachments/cas/sha256/…</c> (§5.9).
/// </summary>
public sealed class AttachmentManifestEntity
{
    /// <summary><c>attachment_id</c>: Attachment identifier.</summary>
    public string AttachmentId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>run_id</c>: Run, when attached to one.</summary>
    public string? RunId { get; set; }

    /// <summary><c>content_digest</c>: SHA-256 hex (CAS key).</summary>
    public string ContentDigest { get; set; } = "";

    /// <summary><c>cas_path</c>: Relative CAS path.</summary>
    public string CasPath { get; set; } = "";

    /// <summary><c>media_type</c>: MIME type.</summary>
    public string MediaType { get; set; } = "";

    /// <summary><c>size_bytes</c>: Size in bytes.</summary>
    public long SizeBytes { get; set; }

    /// <summary><c>file_name</c>: Original file name.</summary>
    public string? FileName { get; set; }

    /// <summary><c>created_by_user_id</c>: Uploading user.</summary>
    public string? CreatedByUserId { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of commit.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>checkpoints</c>. Git checkpoint of a thread's worktree <c>(thread_id, ordinal)</c>.
/// </summary>
public sealed class CheckpointEntity
{
    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>ordinal</c>: Checkpoint ordinal.</summary>
    public int Ordinal { get; set; }

    /// <summary><c>ref_name</c>: Git ref name.</summary>
    public string RefName { get; set; } = "";

    /// <summary><c>revision</c>: Git revision (40 or 64 hex).</summary>
    public string Revision { get; set; } = "";

    /// <summary><c>tree_digest</c>: SHA-256 hex of the tree.</summary>
    public string? TreeDigest { get; set; }

    /// <summary><c>worktree_id</c>: Worktree.</summary>
    public string? WorktreeId { get; set; }

    /// <summary><c>owner_epoch</c>: Owner epoch.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>is_pre_rollback</c>: Taken automatically before a rollback.</summary>
    public bool IsPreRollback { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>checkpoint_gaps</c>. Non-restorable path recorded with a checkpoint; surfaced unless the user approved an exclusion (§21).
/// </summary>
public sealed class CheckpointGapEntity
{
    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>ordinal</c>: Checkpoint ordinal.</summary>
    public int Ordinal { get; set; }

    /// <summary><c>path</c>: Path that could not be captured.</summary>
    public string Path { get; set; } = "";

    /// <summary><c>kind</c>: Gap kind.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>size_bytes</c>: Size in bytes, when known.</summary>
    public long? SizeBytes { get; set; }

    /// <summary><c>reason</c>: Reason.</summary>
    public string Reason { get; set; } = "";

    /// <summary><c>excluded_by_user_id</c>: User that approved the exclusion.</summary>
    public string? ExcludedByUserId { get; set; }

    /// <summary><c>excluded_at_ms</c>: Unix ms of the approval.</summary>
    public long? ExcludedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>worktree_leases</c>. Worktree mutation lease (§13): exactly one live writer per worktree, fenced by a monotonic token.
/// </summary>
public sealed class WorktreeLeaseEntity
{
    /// <summary><c>lease_id</c>: Lease identifier (<c>LeaseId</c>).</summary>
    public string LeaseId { get; set; } = "";

    /// <summary><c>worktree_id</c>: Worktree.</summary>
    public string WorktreeId { get; set; } = "";

    /// <summary><c>holder_id</c>: Lease holder.</summary>
    public string HolderId { get; set; } = "";

    /// <summary><c>fence_token</c>: Monotonic fence token (&gt; 0).</summary>
    public long FenceToken { get; set; }

    /// <summary><c>is_takeover</c>: Human takeover lease.</summary>
    public bool IsTakeover { get; set; }

    /// <summary><c>human_user_id</c>: Taking-over user.</summary>
    public string? HumanUserId { get; set; }

    /// <summary><c>thread_id</c>: Holding thread.</summary>
    public string? ThreadId { get; set; }

    /// <summary><c>authority_term</c>: Authority term that granted the lease.</summary>
    public long? AuthorityTerm { get; set; }

    /// <summary><c>acquired_at_ms</c>: Unix ms of acquisition.</summary>
    public long AcquiredAtMs { get; set; }

    /// <summary><c>expires_at_ms</c>: Unix ms of expiry.</summary>
    public long ExpiresAtMs { get; set; }

    /// <summary><c>released_at_ms</c>: Unix ms of release; null = live.</summary>
    public long? ReleasedAtMs { get; set; }
}
