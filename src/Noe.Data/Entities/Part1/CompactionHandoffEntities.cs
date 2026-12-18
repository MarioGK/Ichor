namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>compaction_adoptions</c>. Persisted compaction adoption intent (§14.2): written as <c>adopting</c> before the native pointer swap and completed with a receipt afterwards.
/// </summary>
public sealed class CompactionAdoptionEntity
{
    /// <summary><c>provider_thread_id</c>: Source provider thread.</summary>
    public string ProviderThreadId { get; set; } = "";

    /// <summary><c>copy_id</c>: Prepared copy provider thread.</summary>
    public string CopyId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>source_digest</c>: SHA-256 hex of the source session.</summary>
    public string SourceDigest { get; set; } = "";

    /// <summary><c>copy_digest</c>: SHA-256 hex of the copy session.</summary>
    public string CopyDigest { get; set; } = "";

    /// <summary><c>state</c>: <c>adopting|adopted|rolled_back</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>completion_receipt</c>: Completion receipt.</summary>
    public string? CompletionReceipt { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of the intent.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>completed_at_ms</c>: Unix ms of completion.</summary>
    public long? CompletedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>context_handoffs</c>. Deterministic zero-LLM handoff package (§14.4). The payload is fixed once written; only <c>state</c> advances.
/// </summary>
public sealed class ContextHandoffEntity
{
    /// <summary><c>handoff_id</c>: Handoff identifier.</summary>
    public string HandoffId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>target_instance_id</c>: Target provider instance.</summary>
    public string? TargetInstanceId { get; set; }

    /// <summary><c>target_profile</c>: Target model profile reference.</summary>
    public string? TargetProfile { get; set; }

    /// <summary><c>payload</c>: Serialized handoff payload (≤ 64 KiB UTF-8).</summary>
    public string Payload { get; set; } = "";

    /// <summary><c>payload_digest</c>: SHA-256 hex of the payload.</summary>
    public string PayloadDigest { get; set; } = "";

    /// <summary><c>payload_utf8_bytes</c>: UTF-8 size of the payload.</summary>
    public int PayloadUtf8Bytes { get; set; }

    /// <summary><c>budget_bytes</c>: Computed budget in bytes.</summary>
    public int BudgetBytes { get; set; }

    /// <summary><c>omitted_item_ids_json</c>: JSON array of omitted item IDs.</summary>
    public string OmittedItemIdsJson { get; set; } = "";

    /// <summary><c>state</c>: <c>pending|inline|injected|confirmed_unsent|adopted|discarded</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last state change.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>handoff_deliveries</c>. Two-phase delivery of a handoff into a provider session (§14.4); <c>confirmed_unsent</c> is the recovery path for deliveries proven never sent.
/// </summary>
public sealed class HandoffDeliveryEntity
{
    /// <summary><c>delivery_id</c>: Delivery identifier.</summary>
    public string DeliveryId { get; set; } = "";

    /// <summary><c>handoff_id</c>: Handoff.</summary>
    public string HandoffId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>provider_thread_id</c>: Target provider thread.</summary>
    public string? ProviderThreadId { get; set; }

    /// <summary><c>run_id</c>: Run carrying the delivery.</summary>
    public string? RunId { get; set; }

    /// <summary><c>state</c>: <c>pending|inline|injected|confirmed_unsent</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>attempt</c>: 1-based delivery attempt.</summary>
    public int Attempt { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last state change.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>thread_transfers</c>. Authoritative 7-state thread migration (§14.6). The package digest is fixed once durable; at most one non-terminal transfer per thread.
/// </summary>
public sealed class ThreadTransferEntity
{
    /// <summary><c>transfer_id</c>: Transfer identifier (<c>TransferId</c>).</summary>
    public string TransferId { get; set; } = "";

    /// <summary><c>command_id</c>: Command that requested the transfer.</summary>
    public string CommandId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>from_peer_id</c>: Source peer.</summary>
    public string FromPeerId { get; set; } = "";

    /// <summary><c>from_epoch</c>: Source owner epoch.</summary>
    public long FromEpoch { get; set; }

    /// <summary><c>to_peer_id</c>: Destination peer.</summary>
    public string ToPeerId { get; set; } = "";

    /// <summary><c>transfer_trigger</c>: <c>user_request|rebalance|pre_delete_evacuation</c>.</summary>
    public string TransferTrigger { get; set; } = "";

    /// <summary><c>carry_children_as_branches</c>: Carry child threads as branches.</summary>
    public bool CarryChildrenAsBranches { get; set; }

    /// <summary><c>package_digest</c>: SHA-256 hex of the durable package.</summary>
    public string? PackageDigest { get; set; }

    /// <summary><c>state</c>: Transfer state.</summary>
    public string State { get; set; } = "";

    /// <summary><c>authority_term</c>: Authority term of the last transition.</summary>
    public long AuthorityTerm { get; set; }

    /// <summary><c>reason</c>: Abort or failure reason.</summary>
    public string? Reason { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of the request.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last transition.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: DET-ID] Table <c>import_receipts</c>. Idempotent import receipt with a deterministic <c>import_id</c>: re-imports converge to one row. Transfer receipts are looked up by <c>(transfer_id, package_digest)</c> (§14.6).
/// </summary>
public sealed class ImportReceiptEntity
{
    /// <summary><c>import_id</c>: Deterministic import identifier (hash of source kind and reference).</summary>
    public string ImportId { get; set; } = "";

    /// <summary><c>source_kind</c>: <c>codealta_session|bookmark|pending_resume|transfer_package</c>.</summary>
    public string SourceKind { get; set; } = "";

    /// <summary><c>source_ref</c>: Source reference.</summary>
    public string SourceRef { get; set; } = "";

    /// <summary><c>source_digest</c>: SHA-256 hex of the imported source.</summary>
    public string SourceDigest { get; set; } = "";

    /// <summary><c>target_kind</c>: Kind of the created record.</summary>
    public string TargetKind { get; set; } = "";

    /// <summary><c>target_id</c>: Identifier of the created record.</summary>
    public string TargetId { get; set; } = "";

    /// <summary><c>transfer_id</c>: Transfer, for a transfer package import.</summary>
    public string? TransferId { get; set; }

    /// <summary><c>package_digest</c>: Transfer package digest.</summary>
    public string? PackageDigest { get; set; }

    /// <summary><c>imported_by_peer_id</c>: Importing peer.</summary>
    public string ImportedByPeerId { get; set; } = "";

    /// <summary><c>imported_at_ms</c>: Unix ms of import.</summary>
    public long ImportedAtMs { get; set; }
}
