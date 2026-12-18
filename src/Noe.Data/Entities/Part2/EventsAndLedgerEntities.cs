namespace Noe.Data.Entities;

/// <summary>
/// Durable webhook/event ingress receipt committed before HTTP 202 acknowledgement.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class InboxReceiptEntity
{
    public string Source { get; set; } = "";
    public string DeliveryId { get; set; } = "";

    /// <summary><c>webhook_id</c>: store default <c>''</c> (schema v2) so generic ledger receipts that carry no webhook still insert.</summary>
    public string WebhookId { get; set; } = "";

    /// <summary><c>event_name</c>: store default <c>''</c> (schema v2).</summary>
    public string EventName { get; set; } = "";
    public string PayloadDigest { get; set; } = "";
    public string? PayloadRef { get; set; }

    /// <summary><c>content_length</c>: store default <c>0</c> (schema v2).</summary>
    public long ContentLength { get; set; }

    /// <summary><c>signature_verified</c>: store default <c>0</c> (schema v2).</summary>
    public bool SignatureVerified { get; set; }
    public string? EventId { get; set; }
    public string? OriginEffectId { get; set; }

    /// <summary><c>authority_term</c>: store default <c>0</c> (schema v2).</summary>
    public long AuthorityTerm { get; set; }
    public long ReceivedAtMs { get; set; }

    /// <summary><c>status</c>: ledger receipt status (D07 <c>SqliteExecutionLedger</c>); null for webhook-only rows (schema v2).</summary>
    public string? Status { get; set; }

    /// <summary><c>expires_at_ms</c>: Unix ms after which the ledger may forget the receipt; null when it never expires (schema v2).</summary>
    public long? ExpiresAtMs { get; set; }
}

/// <summary>
/// Persisted 3-way event routing decision (<c>react|context|ignore</c>) and loop-suppression audit.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class RoutingDecisionEntity
{
    public string DecisionId { get; set; } = "";
    public string EventId { get; set; } = "";
    public string EventType { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string Decision { get; set; } = "";
    public string MatchedHandlersJson { get; set; } = "[]";
    public string? CoalesceBucketKey { get; set; }
    public bool Coalesced { get; set; }
    public bool LoopSuppressed { get; set; }
    public string? SuppressionReason { get; set; }
    public int CausationDepth { get; set; }
    public string? OriginEffectId { get; set; }
    public long AuthorityTerm { get; set; }
    public long DecidedAtMs { get; set; }
}

/// <summary>
/// Deadline-bounded event coalescing bucket keyed by (project, PR, head SHA, event family).
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class CoalescingBucketEntity
{
    public string BucketKey { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public int? PrNumber { get; set; }
    public string? HeadSha { get; set; }
    public string EventFamily { get; set; } = "";
    public int EventCount { get; set; }
    public string EventIdsJson { get; set; } = "[]";
    public string State { get; set; } = "open";
    public long FirstAtMs { get; set; }
    public long LastAtMs { get; set; }
    public long MaxFlushAtMs { get; set; }
    public long? FlushedAtMs { get; set; }
    public string? FlushReason { get; set; }
}

/// <summary>
/// Registered reactive event handler identity and circuit-breaker counters.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class HandlerEntity
{
    public string HandlerId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string Name { get; set; } = "";
    public string Source { get; set; } = "";
    public string Status { get; set; } = "draft";
    public string? ActiveVersionId { get; set; }
    public string DefaultRouting { get; set; } = "react";
    public int ConsecutiveFailures { get; set; }
    public string? GrantedCapabilitiesJson { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? DisabledAtMs { get; set; }
}

/// <summary>
/// Immutable handler script version, digest, filters, and capability manifest reference.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class HandlerVersionEntity
{
    public string HandlerVersionId { get; set; } = "";
    public string HandlerId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public int Version { get; set; }
    public string Source { get; set; } = "";
    public string Status { get; set; } = "draft";
    public string ScriptDigest { get; set; } = "";
    public string ScriptCasRef { get; set; } = "";
    public string? TranspiledCasRef { get; set; }
    public string ManifestDigest { get; set; } = "";
    public string SubscribedEventTypesJson { get; set; } = "[]";
    public string CapabilitiesJson { get; set; } = "[]";
    public string FiltersJson { get; set; } = "[]";
    public bool TypeChecked { get; set; }
    public string? ApprovedByUserId { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long? ActivatedAtMs { get; set; }
}

/// <summary>
/// Execution record for a single reactive handler run within the durable ledger.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class HandlerRunEntity
{
    public string HandlerRunId { get; set; } = "";
    public string HandlerId { get; set; } = "";
    public string HandlerVersionId { get; set; } = "";
    public string EventId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string Status { get; set; } = "queued";
    public long AuthorityTerm { get; set; }
    public long DeterministicSeed { get; set; }
    public long DeterministicClockMs { get; set; }
    public int HostCallsUsed { get; set; }
    public long CpuMs { get; set; }
    public long WallMs { get; set; }
    public long ResponseBytes { get; set; }
    public bool Replayed { get; set; }
    public string? ErrorCode { get; set; }
    public string? ErrorMessage { get; set; }
    public long StartedAtMs { get; set; }
    public long? CompletedAtMs { get; set; }
}

/// <summary>
/// Durable event-handler host call keyed by <c>CallIdentity</c> with separate <c>StoredValidation</c> columns.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class CallEntity
{
    public string CallIdentity { get; set; } = "";
    public string HandlerRunId { get; set; } = "";
    public string StepKey { get; set; } = "";
    public string? ItemKey { get; set; }
    public string Operation { get; set; } = "";
    public string InputDigest { get; set; } = "";
    public string ScriptDigest { get; set; } = "";
    public string ManifestDigest { get; set; } = "";
    public string PolicyDigest { get; set; } = "";
    public bool Resumable { get; set; }
    public bool Completed { get; set; }
    public string? ResultJson { get; set; }
    public string? EffectId { get; set; }
    public string State { get; set; } = "started";
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? CompletedAtMs { get; set; }
}

/// <summary>
/// Persisted one-shot <c>events.waitFor</c> subscription resumed when a matching event or deadline arrives.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class WaitSubscriptionEntity
{
    public string WaitId { get; set; } = "";
    public string WaitKey { get; set; } = "";
    public string HandlerRunId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string EventType { get; set; } = "";
    public string FiltersJson { get; set; } = "[]";
    public string? StepKey { get; set; }
    public string? ItemKey { get; set; }
    public string? CallIdentity { get; set; }
    public string State { get; set; } = "waiting";
    public string? MatchedEventId { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? ResolvedAtMs { get; set; }
}

/// <summary>
/// Authoritative durable external effect intent serialized by unique <c>intent_key</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class EffectEntity
{
    public string EffectId { get; set; } = "";
    public string IntentKey { get; set; } = "";
    public string EffectKind { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string EffectState { get; set; } = "planned";
    public long PlannedTerm { get; set; }
    public long? DispatchedTerm { get; set; }
    public int Attempts { get; set; }
    public string PayloadJson { get; set; } = "{}";
    public string CorrelationId { get; set; } = "";
    public string? ReceiptJson { get; set; }
    public string? FailureReason { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? ConfirmedAtMs { get; set; }

    /// <summary><c>payload_digest</c>: SHA-256 of <see cref="PayloadJson"/> recorded by the D07 ledger (schema v2).</summary>
    public string? PayloadDigest { get; set; }

    /// <summary><c>external_idempotency_key</c>: key sent to the external system so retries dedupe there (schema v2).</summary>
    public string? ExternalIdempotencyKey { get; set; }
}

/// <summary>
/// Immutable ledger log of every attempt made to execute an effect.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EffectAttemptEntity
{
    public string AttemptId { get; set; } = "";
    public string EffectId { get; set; } = "";
    public int AttemptNumber { get; set; }
    public long AuthorityTerm { get; set; }
    public string RequestDigest { get; set; } = "";
    public int? ResponseCode { get; set; }
    public string? ResponseDigest { get; set; }
    public string Outcome { get; set; } = "";
    public string? ErrorMessage { get; set; }
    public long StartedAtMs { get; set; }
    public long? CompletedAtMs { get; set; }
}
