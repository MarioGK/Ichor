namespace Noe.Data.Entities;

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
