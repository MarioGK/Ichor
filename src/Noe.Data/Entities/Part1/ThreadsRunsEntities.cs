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
/// [ConsistencyClass: R-LWW] Table <c>provider_instances</c>. A configured provider instance. Name is unique per optional project scope via two partial unique indexes (§5.11 nullable uniqueness rule): project-scoped and global.
/// </summary>
public sealed class ProviderInstanceEntity
{
    /// <summary><c>instance_id</c>: Instance identifier (<c>ProviderInstanceId</c>).</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>project_id</c>: Project scope; null = global instance.</summary>
    public string? ProjectId { get; set; }

    /// <summary><c>name</c>: Instance name, unique within its scope.</summary>
    public string Name { get; set; } = "";

    /// <summary><c>provider_kind</c>: <c>direct_api|open_code|codex|claude_code|antigravity|pi</c>.</summary>
    public string ProviderKind { get; set; } = "";

    /// <summary><c>harness_parity</c>: Harness parity tag.</summary>
    public string HarnessParity { get; set; } = "";

    /// <summary><c>provider_account_id</c>: Provider account used for credentials.</summary>
    public string? ProviderAccountId { get; set; }

    /// <summary><c>peer_id</c>: Peer the instance runs on, if pinned.</summary>
    public string? PeerId { get; set; }

    /// <summary><c>generation_version</c>: Pinned provider generation version.</summary>
    public string? GenerationVersion { get; set; }

    /// <summary><c>config_json</c>: Instance configuration JSON (no secrets).</summary>
    public string ConfigJson { get; set; } = "";

    /// <summary><c>enabled</c>: Enabled flag.</summary>
    public bool Enabled { get; set; }

    /// <summary><c>lww_hlc</c>: HLC stamp of the last descriptor write.</summary>
    public string LwwHlc { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>provider_accounts</c>. A provider billing account with its rate windows (§12.4). External account references are unique per optional owner scope via two partial unique indexes: personal (owner set) and workspace-shared (owner null).
/// </summary>
public sealed class ProviderAccountEntity
{
    /// <summary><c>account_id</c>: Account identifier.</summary>
    public string AccountId { get; set; } = "";

    /// <summary><c>provider_kind</c>: Provider kind.</summary>
    public string ProviderKind { get; set; } = "";

    /// <summary><c>display_name</c>: Display name.</summary>
    public string DisplayName { get; set; } = "";

    /// <summary><c>owner_user_id</c>: Personal owner; null = workspace-shared account.</summary>
    public string? OwnerUserId { get; set; }

    /// <summary><c>workspace_id</c>: Workspace of a shared account.</summary>
    public string? WorkspaceId { get; set; }

    /// <summary><c>external_account_ref</c>: Provider-side account reference.</summary>
    public string ExternalAccountRef { get; set; } = "";

    /// <summary><c>auth_kind</c>: <c>api_key|subscription|oauth</c>.</summary>
    public string AuthKind { get; set; } = "";

    /// <summary><c>secret_id</c>: Vault secret holding the credential (never the credential itself).</summary>
    public string? SecretId { get; set; }

    /// <summary><c>rpm_limit</c>: Requests per minute limit.</summary>
    public int? RpmLimit { get; set; }

    /// <summary><c>tpm_limit</c>: Tokens per minute limit.</summary>
    public long? TpmLimit { get; set; }

    /// <summary><c>concurrency_limit</c>: Concurrent request limit.</summary>
    public int? ConcurrencyLimit { get; set; }

    /// <summary><c>cost_window_json</c>: Cost window configuration JSON.</summary>
    public string? CostWindowJson { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }

    /// <summary><c>disabled_at_ms</c>: Unix ms the account was disabled.</summary>
    public long? DisabledAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>provider_sessions</c>. A native provider session opened for <c>(thread_id, owner_epoch)</c> (§12.1). Written only by the owner; epoch-fenced.
/// </summary>
public sealed class ProviderSessionEntity
{
    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>native_session_id</c>: Native session identifier (<c>ProviderThreadId</c>).</summary>
    public string NativeSessionId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch the session is bound to.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>generation_version</c>: Provider generation version.</summary>
    public string GenerationVersion { get; set; } = "";

    /// <summary><c>resume_token</c>: Opaque resume token.</summary>
    public string? ResumeToken { get; set; }

    /// <summary><c>opened_at_ms</c>: Unix ms of open.</summary>
    public long OpenedAtMs { get; set; }

    /// <summary><c>closed_at_ms</c>: Unix ms of close.</summary>
    public long? ClosedAtMs { get; set; }

    /// <summary><c>close_reason</c>: Why the session closed.</summary>
    public string? CloseReason { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>native_heads</c>. Pointer to the current native session behind a provider thread, with its content digest. Compaction adoption recovery compares this digest with the adoption's source and copy digests (§14.2).
/// </summary>
public sealed class NativeHeadEntity
{
    /// <summary><c>provider_thread_id</c>: Provider thread.</summary>
    public string ProviderThreadId { get; set; } = "";

    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>native_session_id</c>: Current native session.</summary>
    public string NativeSessionId { get; set; } = "";

    /// <summary><c>head_digest</c>: SHA-256 hex of the native session at the pointer.</summary>
    public string HeadDigest { get; set; } = "";

    /// <summary><c>cursor</c>: Native transcript cursor.</summary>
    public long Cursor { get; set; }

    /// <summary><c>owner_epoch</c>: Owner epoch of the last write.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last swap.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>provider_threads</c>. A provider-side conversation bound to a Noe thread; retired on compaction adoption or provider switch.
/// </summary>
public sealed class ProviderThreadEntity
{
    /// <summary><c>provider_thread_id</c>: Provider thread identifier (<c>ProviderThreadId</c>).</summary>
    public string ProviderThreadId { get; set; } = "";

    /// <summary><c>thread_id</c>: Noe thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>provider_kind</c>: Provider kind.</summary>
    public string ProviderKind { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch at creation.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>parent_provider_thread_id</c>: Source provider thread for a compaction copy or fork.</summary>
    public string? ParentProviderThreadId { get; set; }

    /// <summary><c>state</c>: <c>active|copy|retired</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>retired_at_ms</c>: Unix ms of retirement.</summary>
    public long? RetiredAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>runs</c>. A run (one user/bot request executed on a thread). Owner-written and epoch-fenced.
/// </summary>
public sealed class RunEntity
{
    /// <summary><c>run_id</c>: Run identifier (<c>RunId</c>).</summary>
    public string RunId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>command_id</c>: Admitted command that started the run.</summary>
    public string? CommandId { get; set; }

    /// <summary><c>status</c>: <c>queued|running|completed|failed|interrupted|cancelled</c>.</summary>
    public string Status { get; set; } = "";

    /// <summary><c>actor_user_id</c>: Requesting user; null for system.</summary>
    public string? ActorUserId { get; set; }

    /// <summary><c>run_as_user_id</c>: Effective run-as user.</summary>
    public string? RunAsUserId { get; set; }

    /// <summary><c>run_as_policy</c>: <c>actor|bot_default|explicit_grant</c>.</summary>
    public string RunAsPolicy { get; set; } = "";

    /// <summary><c>grant_id</c>: Provider grant used.</summary>
    public string? GrantId { get; set; }

    /// <summary><c>foreground</c>: Foreground human turn.</summary>
    public bool Foreground { get; set; }

    /// <summary><c>owner_epoch</c>: Owner epoch.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>authority_term</c>: Authority term in force.</summary>
    public long AuthorityTerm { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>started_at_ms</c>: Unix ms execution began.</summary>
    public long? StartedAtMs { get; set; }

    /// <summary><c>ended_at_ms</c>: Unix ms execution ended.</summary>
    public long? EndedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>run_attempts</c>. One attempt at executing a run on a specific provider generation (E01).
/// </summary>
public sealed class RunAttemptEntity
{
    /// <summary><c>attempt_id</c>: Attempt identifier (<c>RunAttemptId</c>).</summary>
    public string AttemptId { get; set; } = "";

    /// <summary><c>run_id</c>: Run.</summary>
    public string RunId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>attempt_number</c>: 1-based attempt number.</summary>
    public int AttemptNumber { get; set; }

    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>generation_version</c>: Provider generation version.</summary>
    public string GenerationVersion { get; set; } = "";

    /// <summary><c>status</c>: <c>queued|running|completed|failed|interrupted|cancelled</c>.</summary>
    public string Status { get; set; } = "";

    /// <summary><c>is_gated_continuation</c>: Gated <c>continue</c> after an interrupted turn (max 3).</summary>
    public bool IsGatedContinuation { get; set; }

    /// <summary><c>input_tokens</c>: Input tokens.</summary>
    public long InputTokens { get; set; }

    /// <summary><c>output_tokens</c>: Output tokens.</summary>
    public long OutputTokens { get; set; }

    /// <summary><c>cache_read_tokens</c>: Cache-read tokens.</summary>
    public long CacheReadTokens { get; set; }

    /// <summary><c>cache_write_tokens</c>: Cache-write tokens.</summary>
    public long CacheWriteTokens { get; set; }

    /// <summary><c>started_at_ms</c>: Unix ms the attempt started.</summary>
    public long StartedAtMs { get; set; }

    /// <summary><c>ended_at_ms</c>: Unix ms the attempt ended.</summary>
    public long? EndedAtMs { get; set; }

    /// <summary><c>end_reason</c>: <c>completed|failed|interrupted|cancelled|retired_on_restart|stale_epoch</c>.</summary>
    public string? EndReason { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>provider_turns</c>. One provider turn within an attempt, with the journal span that recorded it.
/// </summary>
public sealed class ProviderTurnEntity
{
    /// <summary><c>turn_id</c>: Turn identifier.</summary>
    public string TurnId { get; set; } = "";

    /// <summary><c>run_id</c>: Run.</summary>
    public string RunId { get; set; } = "";

    /// <summary><c>attempt_id</c>: Attempt.</summary>
    public string AttemptId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>provider_thread_id</c>: Provider thread.</summary>
    public string ProviderThreadId { get; set; } = "";

    /// <summary><c>ordinal</c>: 0-based turn ordinal within the attempt.</summary>
    public int Ordinal { get; set; }

    /// <summary><c>native_turn_ref</c>: Native turn reference.</summary>
    public string? NativeTurnRef { get; set; }

    /// <summary><c>status</c>: Turn status.</summary>
    public string Status { get; set; } = "";

    /// <summary><c>journal_generation</c>: Journal generation holding the frames.</summary>
    public long JournalGeneration { get; set; }

    /// <summary><c>first_seq</c>: First journal frame sequence.</summary>
    public long FirstSeq { get; set; }

    /// <summary><c>last_seq</c>: Last journal frame sequence, once complete.</summary>
    public long? LastSeq { get; set; }

    /// <summary><c>started_at_ms</c>: Unix ms the turn started.</summary>
    public long StartedAtMs { get; set; }

    /// <summary><c>ended_at_ms</c>: Unix ms the turn ended.</summary>
    public long? EndedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>command_receipts</c>. Durable command admission receipt (§6.5), written in the command's own transaction. A replayed <c>command_id</c> returns the stored result; a different digest is rejected.
/// </summary>
public sealed class CommandReceiptEntity
{
    /// <summary><c>command_id</c>: Command identifier (<c>CommandId</c>).</summary>
    public string CommandId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>kind</c>: Thread command kind.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>owner_peer_id</c>: Owner peer at admission.</summary>
    public string OwnerPeerId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch at admission.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>payload_digest</c>: SHA-256 hex of the canonical payload.</summary>
    public string PayloadDigest { get; set; } = "";

    /// <summary><c>admission</c>: <c>admitted|replayed|rejected_stale_epoch|rejected_digest_mismatch|rejected_no_permit|rejected_not_owner|rejected_policy</c>.</summary>
    public string Admission { get; set; } = "";

    /// <summary><c>result_json</c>: Stored result JSON.</summary>
    public string? ResultJson { get; set; }

    /// <summary><c>authority_term</c>: Authority term in force.</summary>
    public long AuthorityTerm { get; set; }

    /// <summary><c>recorded_at_ms</c>: Unix ms of admission.</summary>
    public long RecordedAtMs { get; set; }
}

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
