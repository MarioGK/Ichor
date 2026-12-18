using Noe.Primitives;

namespace Noe.Contracts.Events;

public enum EventHandlerSource { Repository, Drive, Bot }

public enum EventHandlerStatus
{
    Draft,
    Active,
    Disabled,
    AutoDisabled,
    ApprovalRequired,
    TranspiledNotTypeChecked
}

public enum EventHandlerRunStatus
{
    Queued,
    Running,
    Waiting,
    Completed,
    Failed,
    Interrupted,
    Skipped
}

public sealed record NoeEventEnvelope(
    EventId EventId,
    string EventType,
    ProjectId ProjectId,
    WorkspaceId WorkspaceId,
    string Source,
    DateTimeOffset OccurredAt,
    string? CorrelationId,
    string? CausationId,
    string PayloadJson,
    EventRouting Routing,
    EffectId? OriginEffectId = null,
    int CausationDepth = 0,
    bool IsTerminal = false);

public sealed record EventFilter(string Pointer, string ExpectedJson);

public sealed record EventRoutingResult(
    EventId EventId,
    EventRouting Decision,
    IReadOnlyList<HandlerVersionId> MatchedHandlers,
    string? CoalesceBucketKey = null,
    bool Coalesced = false,
    bool LoopSuppressed = false,
    string? SuppressionReason = null);

public sealed record WebhookReceipt(
    WebhookId WebhookId,
    string Provider,
    string DeliveryId,
    string EventName,
    Sha256Digest PayloadDigest,
    string? StorageRef,
    long ContentLength,
    DateTimeOffset ReceivedAt,
    bool SignatureVerified,
    bool Deduplicated,
    EventId? EventId = null,
    EffectId? OriginEffectId = null);

public sealed record WebhookDelivery(
    WebhookId WebhookId,
    string Provider,
    string DeliveryId,
    string EventName,
    IReadOnlyDictionary<string, string> Headers,
    string? PayloadCasRef,
    Sha256Digest PayloadDigest,
    long ContentLength,
    DateTimeOffset ReceivedAt,
    string? SignatureHeader = null,
    string? RedeliveryOf = null,
    bool IsRedelivery = false);

public sealed record EventHandlerDescriptor(
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    ProjectId ProjectId,
    string Name,
    int Version,
    EventHandlerSource Source,
    EventHandlerStatus Status,
    Sha256Digest ScriptDigest,
    IReadOnlyList<string> SubscribedEventTypes,
    IReadOnlyList<string> Capabilities,
    IReadOnlyList<EventFilter> Filters,
    EventRouting DefaultRouting = EventRouting.React,
    bool TypeChecked = false,
    int ConsecutiveFailures = 0,
    DateTimeOffset UpdatedAt = default);

public sealed record EventHandlerRunRecord(
    HandlerRunId RunId,
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    EventId EventId,
    ProjectId ProjectId,
    EventHandlerRunStatus Status,
    AuthorityTerm AuthorityTerm,
    int HostCallsUsed,
    long CpuMs,
    long WallMs,
    long ResponseBytes,
    DateTimeOffset StartedAt,
    DateTimeOffset? CompletedAt = null,
    string? ErrorCode = null,
    string? ErrorMessage = null,
    bool Replayed = false);

public sealed record EventDryRunRequest(
    ProjectId ProjectId,
    string ScriptSource,
    NoeEventEnvelope SampleEvent,
    IReadOnlyList<string> GrantedCapabilities,
    HandlerId? HandlerId = null,
    int MaxHostCalls = 500);

public sealed record EventDryRunResult(
    bool Succeeded,
    Sha256Digest ScriptDigest,
    bool TypeChecked,
    IReadOnlyList<string> MatchedEventTypes,
    IReadOnlyList<string> PlannedCapabilities,
    IReadOnlyList<string> MissingCapabilities,
    IReadOnlyList<string> SimulatedCallsJson,
    IReadOnlyList<string> Diagnostics,
    long ElapsedMs = 0);

public sealed record EventReplayRequest(
    HandlerRunId? OriginalRunId = null,
    EventId? EventId = null,
    HandlerVersionId? TargetVersionId = null,
    bool DryRun = false,
    string? Reason = null,
    UserId? RequestedBy = null);

public sealed record CoalesceRule(
    string EventFamily,
    TimeSpan QuietWindow,
    TimeSpan MaxDelay,
    IReadOnlyList<string> TerminalEventTypes,
    int MaxRunsPerHour = 60,
    int MaxRunsPerDay = 500,
    int AutoDisableAfterFailures = 10);

/// <summary>
/// Persistent one-shot event wait specification backed by a deadline queue item.
/// Recurring cron expressions or user-authored schedules are forbidden by invariant.
/// </summary>
public sealed record WaitForSpec(
    string WaitKey,
    string EventType,
    IReadOnlyList<EventFilter> Filters,
    TimeSpan Timeout,
    DateTimeOffset ExpiresAt,
    string? StepKey = null,
    string? ItemKey = null);
