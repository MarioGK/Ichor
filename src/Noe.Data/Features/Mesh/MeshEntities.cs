namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>peers</c>. A mesh peer identity <c>(peer_id, incarnation)</c>. A restore mints a new incarnation (§4.6). Descriptor fields are last-writer-wins by HLC; retirement (<c>noe peer retire</c>) is an AUTH command.
/// </summary>
public sealed class PeerEntity
{
    /// <summary><c>peer_id</c>: Stable peer identifier (<c>PeerId</c>).</summary>
    public string PeerId { get; set; } = "";

    /// <summary><c>incarnation</c>: 16-hex-char incarnation (<c>PeerIncarnationId</c>), fresh on install and on every restore.</summary>
    public string Incarnation { get; set; } = "";

    /// <summary><c>role</c>: <c>anchor|desktop|worker|sandbox</c>.</summary>
    public string Role { get; set; } = "";

    /// <summary><c>trust_level</c>: <c>trusted_admin|worker|sandbox</c>.</summary>
    public string TrustLevel { get; set; } = "";

    /// <summary><c>display_name</c>: Human-readable peer name.</summary>
    public string DisplayName { get; set; } = "";

    /// <summary><c>is_voter</c>: Mode B voting member. Sandboxes never vote.</summary>
    public bool IsVoter { get; set; }

    /// <summary><c>netbird_peer_ref</c>: NetBird peer reference, when meshed.</summary>
    public string? NetbirdPeerRef { get; set; }

    /// <summary><c>lww_hlc</c>: HLC stamp of the last descriptor write (fixed-width, ordinal-sortable).</summary>
    public string LwwHlc { get; set; } = "";

    /// <summary><c>first_seen_at_ms</c>: Unix ms when this incarnation was first observed.</summary>
    public long FirstSeenAtMs { get; set; }

    /// <summary><c>last_seen_at_ms</c>: Unix ms of the most recent contact.</summary>
    public long LastSeenAtMs { get; set; }

    /// <summary><c>retired_at_ms</c>: Unix ms of the AUTH retirement; removes the peer from causal-stability math.</summary>
    public long? RetiredAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>oplog</c>. Immutable replicated operation keyed by its dot <c>(origin_peer_id, incarnation, seq)</c> (§4.5). Never updated.
/// </summary>
public sealed class OplogEntryEntity
{
    /// <summary><c>origin_peer_id</c>: Origin peer of the dot.</summary>
    public string OriginPeerId { get; set; } = "";

    /// <summary><c>incarnation</c>: Origin incarnation of the dot.</summary>
    public string Incarnation { get; set; } = "";

    /// <summary><c>seq</c>: Per-incarnation contiguous sequence, starting at 1.</summary>
    public long Seq { get; set; }

    /// <summary><c>hlc</c>: HLC timestamp string (fixed-width, ordinal-sortable).</summary>
    public string Hlc { get; set; } = "";

    /// <summary><c>hlc_physical_ms</c>: Physical component of <c>hlc</c>, for range scans and skew quarantine.</summary>
    public long HlcPhysicalMs { get; set; }

    /// <summary><c>entity_type</c>: Target entity type (usually its table name).</summary>
    public string EntityType { get; set; } = "";

    /// <summary><c>entity_id</c>: Target entity key, canonical text form.</summary>
    public string EntityId { get; set; } = "";

    /// <summary><c>op_kind</c>: <c>setField|addToSet|removeFromSet|compareExchange|appendContent|applyCommit</c>.</summary>
    public string OpKind { get; set; } = "";

    /// <summary><c>consistency_class</c>: <c>R-LWW|R-SET|R-CAS|R-APPEND|AUTH</c>.</summary>
    public string ConsistencyClass { get; set; } = "";

    /// <summary><c>mutation_json</c>: Canonical JSON of the <c>OplogMutation</c>.</summary>
    public string MutationJson { get; set; } = "";

    /// <summary><c>mutation_digest</c>: SHA-256 hex of <c>mutation_json</c>.</summary>
    public string MutationDigest { get; set; } = "";

    /// <summary><c>owner_thread_id</c>: Ownership fence: thread.</summary>
    public string? OwnerThreadId { get; set; }

    /// <summary><c>owner_peer_id</c>: Ownership fence: owning peer.</summary>
    public string? OwnerPeerId { get; set; }

    /// <summary><c>owner_epoch</c>: Ownership fence: owner epoch.</summary>
    public long? OwnerEpoch { get; set; }

    /// <summary><c>quarantined</c>: Held because its HLC was more than 5 minutes ahead (§4.6).</summary>
    public bool Quarantined { get; set; }

    /// <summary><c>received_at_ms</c>: Unix ms when stored locally.</summary>
    public long ReceivedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>peer_cursors</c>. Contiguous sequence watermark that <c>peer_id</c> has applied for each origin incarnation (§4.5). Monotone max; gaps are detected, never skipped. Drives tombstone retirement by causal stability.
/// </summary>
public sealed class PeerCursorEntity
{
    /// <summary><c>peer_id</c>: Observing peer.</summary>
    public string PeerId { get; set; } = "";

    /// <summary><c>origin_peer_id</c>: Origin peer.</summary>
    public string OriginPeerId { get; set; } = "";

    /// <summary><c>origin_incarnation</c>: Origin incarnation.</summary>
    public string OriginIncarnation { get; set; } = "";

    /// <summary><c>contiguous_seq</c>: Highest gap-free applied sequence (0 = none).</summary>
    public long ContiguousSeq { get; set; }

    /// <summary><c>max_seen_seq</c>: Highest sequence seen, including beyond a gap.</summary>
    public long MaxSeenSeq { get; set; }

    /// <summary><c>snapshot_generation</c>: Snapshot generation installed to reach this cursor, if any.</summary>
    public long? SnapshotGeneration { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last advance.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>snapshot_generations</c>. Oplog compaction snapshot generation with its per-origin watermarks (§4.5). Immutable once written.
/// </summary>
public sealed class SnapshotGenerationEntity
{
    /// <summary><c>generation</c>: Monotonic generation number (&gt; 0).</summary>
    public long Generation { get; set; }

    /// <summary><c>snapshot_id</c>: Snapshot identifier (<c>SnapshotId</c>).</summary>
    public string SnapshotId { get; set; } = "";

    /// <summary><c>digest</c>: SHA-256 hex of the snapshot content.</summary>
    public string Digest { get; set; } = "";

    /// <summary><c>watermarks_json</c>: JSON array of per-origin <c>PeerCursor</c> watermarks.</summary>
    public string WatermarksJson { get; set; } = "";

    /// <summary><c>storage_ref</c>: CAS reference to the snapshot body.</summary>
    public string StorageRef { get; set; } = "";

    /// <summary><c>size_bytes</c>: Snapshot size in bytes.</summary>
    public long SizeBytes { get; set; }

    /// <summary><c>created_by_peer_id</c>: Peer that produced the snapshot.</summary>
    public string CreatedByPeerId { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>authority_log</c>. Serialized AUTH command log (§4.2 rule 1). Column <c>log_index</c> is the plan's <c>index</c>, renamed to avoid the SQL keyword in raw statements.
/// </summary>
public sealed class AuthorityLogEntryEntity
{
    /// <summary><c>log_index</c>: Committed log index (&gt; 0).</summary>
    public long LogIndex { get; set; }

    /// <summary><c>term</c>: Authority term the entry was committed in.</summary>
    public long Term { get; set; }

    /// <summary><c>authority_peer_id</c>: Authority (anchor or Raft leader) that committed it.</summary>
    public string AuthorityPeerId { get; set; } = "";

    /// <summary><c>command_id</c>: Idempotent command identity (<c>CommandId</c>).</summary>
    public string CommandId { get; set; } = "";

    /// <summary><c>kind</c>: Command kind.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>payload_digest</c>: SHA-256 hex of the canonical payload.</summary>
    public string PayloadDigest { get; set; } = "";

    /// <summary><c>payload_json</c>: Canonical JSON payload.</summary>
    public string PayloadJson { get; set; } = "";

    /// <summary><c>owner_thread_id</c>: Ownership fence: thread.</summary>
    public string? OwnerThreadId { get; set; }

    /// <summary><c>owner_peer_id</c>: Ownership fence: owning peer.</summary>
    public string? OwnerPeerId { get; set; }

    /// <summary><c>owner_epoch</c>: Ownership fence: owner epoch.</summary>
    public long? OwnerEpoch { get; set; }

    /// <summary><c>committed_at_ms</c>: Unix ms of commit.</summary>
    public long CommittedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>authority_terms</c>. One row per authority term (§4.2): who held authority, in which mode, from which log index.
/// </summary>
public sealed class AuthorityTermEntity
{
    /// <summary><c>term</c>: Authority term / epoch.</summary>
    public long Term { get; set; }

    /// <summary><c>mode</c>: <c>anchor_authoritative|quorum</c>.</summary>
    public string Mode { get; set; } = "";

    /// <summary><c>authority_peer_id</c>: Peer holding authority in this term.</summary>
    public string AuthorityPeerId { get; set; } = "";

    /// <summary><c>start_log_index</c>: First log index of the term.</summary>
    public long StartLogIndex { get; set; }

    /// <summary><c>reason</c>: <c>bootstrap|transfer|recover|election</c>.</summary>
    public string Reason { get; set; } = "";

    /// <summary><c>step_up_request_id</c>: Owner step-up receipt for a forced recovery.</summary>
    public string? StepUpRequestId { get; set; }

    /// <summary><c>started_at_ms</c>: Unix ms the term began.</summary>
    public long StartedAtMs { get; set; }

    /// <summary><c>ended_at_ms</c>: Unix ms the term ended, once superseded.</summary>
    public long? EndedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: L] Table <c>hlc_state</c>. Persisted hybrid logical clock state for a local peer, resumed after restart (§4.6). Never replicated.
/// </summary>
public sealed class HlcStateEntity
{
    /// <summary><c>peer_id</c>: Local peer that owns the clock.</summary>
    public string PeerId { get; set; } = "";

    /// <summary><c>incarnation</c>: Local incarnation the clock belongs to.</summary>
    public string Incarnation { get; set; } = "";

    /// <summary><c>physical_ms</c>: Last issued physical component.</summary>
    public long PhysicalMs { get; set; }

    /// <summary><c>logical</c>: Last issued logical counter (unsigned 32-bit range).</summary>
    public long Logical { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last persist.</summary>
    public long UpdatedAtMs { get; set; }
}
