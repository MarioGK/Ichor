using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Events.Filtering;
using Noe.Primitives;

namespace Noe.Events.Bus;

/// <summary>
/// Canonical <see cref="Noe.Abstractions.Queues.INoeQueue"/> names used by the Noe event bus (§5.7, §16).
/// </summary>
public static class EventBusQueues
{
    public static readonly QueueName Events = new("events");
    public static readonly QueueName HandlerRuns = new("handler_runs");

    /// <summary>
    /// One-shot <see cref="WaitForSpec"/> deadline items of <see cref="WaitForRegistry"/>. A queue of their own: the
    /// durable executor consumes the <c>handler_runs</c> <see cref="QueueLane.Housekeeping"/> lane
    /// for its own deadline items, and two consumers of one lane would acknowledge (drop) each other's items (RNEW4-M16).
    /// </summary>
    public static readonly QueueName WaitTimeouts = new("wait_timeouts");

    /// <summary>
    /// <see cref="WaitResumePayload"/> items of <see cref="WaitForRegistry"/>. A queue of their own for the same reason as
    /// <see cref="WaitTimeouts"/>: the durable executor owns the <c>handler_runs</c> <see cref="QueueLane.Control"/> lane
    /// for its own resumes and releases any item it does not recognize, so a bus resume parked there would only bounce
    /// between the two consumers until it was dead-lettered.
    /// </summary>
    public static readonly QueueName WaitResumes = new("wait_resumes");
    public static readonly QueueName CoalesceFlushes = new("events_coalesce");
    public static readonly QueueName ContextBuffer = new("bot_context");
}

/// <summary>
/// Trust boundary of the caller emitting an event into <see cref="NoeEventBus"/> (§16.7).
/// Only <see cref="TrustedRuntime"/> may emit system events (<c>pr.*</c>, <c>check.*</c>, <c>proof_of_work.*</c>, etc.).
/// Untrusted handlers and users are restricted to <c>custom.*</c> event types.
/// </summary>
public enum EventEmitterKind
{
    TrustedRuntime = 0,
    Handler = 1,
    User = 2,
}

/// <summary>
/// Lifecycle status of a registered one-shot <see cref="WaitForSpec"/> subscription.
/// </summary>
public enum WaitSubscriptionStatus
{
    Waiting = 0,
    Matched = 1,
    TimedOut = 2,
    Cancelled = 3,
}

/// <summary>
/// Configuration options for <see cref="NoeEventBus"/> and <see cref="EventRouter"/>.
/// </summary>
public sealed class EventBusOptions
{
    public CoalescingOptions DefaultCoalescingOptions { get; init; } = new();

    public HandlerCircuitBreakerOptions DefaultCircuitBreakerOptions { get; init; } = new();

    public SelfFeedbackOptions SelfFeedbackOptions { get; init; } = new();

    /// <summary>
    /// When <see langword="true"/> and an <see cref="Noe.Abstractions.Queues.IEventStream"/> is registered,
    /// published events are mirrored to the hot UI stream for live Events tailing.
    /// </summary>
    public bool PublishToEventStream { get; init; } = true;

    /// <summary>
    /// When <see langword="true"/>, <see cref="EventRouting.Context"/> items are also enqueued to
    /// <see cref="EventBusQueues.ContextBuffer"/> in addition to the passive <see cref="IBotContextBuffer"/>.
    /// </summary>
    public bool EnqueueContextToQueue { get; init; }

    /// <summary>
    /// Maximum number of <see cref="RoutingDecisionRecord"/> entries retained by the default in-memory store.
    /// </summary>
    public int MaxInMemoryRoutingDecisions { get; init; } = 10_000;

    internal void Validate()
    {
        ArgumentNullException.ThrowIfNull(DefaultCoalescingOptions);
        ArgumentNullException.ThrowIfNull(DefaultCircuitBreakerOptions);
        ArgumentNullException.ThrowIfNull(SelfFeedbackOptions);

        if (MaxInMemoryRoutingDecisions < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(MaxInMemoryRoutingDecisions),
                MaxInMemoryRoutingDecisions,
                "MaxInMemoryRoutingDecisions must be at least 1.");
        }
    }
}

/// <summary>
/// Reactive handler subscription registered on <see cref="EventRouter"/> (§16.2).
/// Recurring cron expressions or user-authored schedules are strictly rejected.
/// </summary>
public sealed record EventSubscription(
    string SubscriptionId,
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    ProjectId ProjectId,
    IReadOnlyList<string> EventTypes,
    EventRouting Routing = EventRouting.React,
    IReadOnlyList<EventFilter>? Filters = null,
    IReadOnlyList<ScalarFilterRule>? ScalarFilters = null,
    string? EventFamily = null,
    CoalesceRule? CoalesceRule = null,
    bool Enabled = true,
    string? CronExpression = null);

/// <summary>
/// Visible audit record of every routing decision evaluated by <see cref="EventRouter"/> for the Events debugger (U08).
/// </summary>
public sealed record RoutingDecisionRecord(
    string DecisionId,
    EventId EventId,
    string EventType,
    ProjectId ProjectId,
    string? HandlerId,
    HandlerVersionId? HandlerVersionId,
    EventRouting Routing,
    SkipReason SkippedReason,
    string? SkippedDetail,
    string? CoalescedBucketKey,
    bool Coalesced,
    bool RaisesNeedsYou,
    int CausationDepth,
    EffectId? OriginEffectId,
    DateTimeOffset DecidedAt);

/// <summary>
/// Passive context item delivered to a Project Bot's context buffer for <see cref="EventRouting.Context"/> events.
/// Never triggers a handler run or wakes a sleeping turn.
/// </summary>
public sealed record BotContextItem(
    EventId EventId,
    string EventType,
    ProjectId ProjectId,
    WorkspaceId WorkspaceId,
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    string PayloadJson,
    DateTimeOffset OccurredAt,
    DateTimeOffset BufferedAt);

/// <summary>
/// Queue payload enqueued to <see cref="EventBusQueues.HandlerRuns"/> when a handler is dispatched immediately
/// or when a coalescing bucket flushes.
/// </summary>
public sealed record HandlerDispatchPayload(
    string Lane,
    string SubscriptionId,
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    ProjectId ProjectId,
    IReadOnlyList<EventId> EventIds,
    IReadOnlyList<NoeEventEnvelope> Events,
    string? CoalesceBucketKey = null,
    CoalescingFlushReason? FlushReason = null,
    DateTimeOffset DispatchedAt = default);

/// <summary>
/// Persistence lifecycle state of a coalescing bucket (RMERGE-H11).
/// <see cref="Dispatching"/> preserves buckets across enqueue failures or crashes until handler dispatch succeeds.
/// </summary>
public enum CoalescingBucketState
{
    Open = 0,
    Dispatching = 1,
    Flushed = 2,
}

/// <summary>
/// One-shot delayed flush queue payload scheduled in <see cref="EventBusQueues.CoalesceFlushes"/>
/// with <c>visible_at_ms = ScheduledFlushAt</c> (zero polling).
/// </summary>
public sealed record CoalesceFlushSchedulePayload(
    string SubscriptionId,
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    string BucketKeyString,
    CoalescingBucketKey BucketKey,
    DateTimeOffset ScheduledFlushAt,
    DateTimeOffset MaxFlushAt,
    int EventCount,
    long Generation = 0,
    string? CoalescerKey = null);

/// <summary>
/// Persisted coalescing bucket state stored behind <see cref="ICoalescingBucketStore"/>
/// so restarts restore <see cref="CoalescingBucketSnapshot.MaxFlushAt"/> via
/// <see cref="DeadlineBoundedCoalescer.RestoreBucket"/> and preserve full original <see cref="NoeEventEnvelope"/> context.
/// </summary>
public sealed record PersistedCoalescingBucket(
    string SubscriptionId,
    HandlerId HandlerId,
    HandlerVersionId VersionId,
    string BucketKeyString,
    CoalescingBucketSnapshot Snapshot,
    string? ScheduledFlushIdempotencyKey = null,
    IReadOnlyList<NoeEventEnvelope>? Envelopes = null,
    CoalescingBucketState State = CoalescingBucketState.Open,
    long Generation = 0);

/// <summary>
/// Queue payload enqueued to <see cref="EventBusQueues.WaitResumes"/> (<c>resume</c> lane semantics, <see cref="QueueLane.Control"/>)
/// when a one-shot <see cref="WaitForSpec"/> matches an incoming event or times out.
/// </summary>
/// <param name="ResultRejected">
/// The matched event carried secret-bearing data: the wait stored <see cref="Execution.WaitResultGuard.RedactedResult"/>
/// instead of the event and <paramref name="MatchedEvent"/> is omitted. The consumer stops the run with
/// <c>WaitResultRejected</c> rather than resuming it.
/// </param>
public sealed record WaitResumePayload(
    string Lane,
    HandlerRunId HandlerRunId,
    ProjectId ProjectId,
    string WaitKey,
    EventId? MatchedEventId,
    NoeEventEnvelope? MatchedEvent,
    bool TimedOut,
    DateTimeOffset ResolvedAt,
    string? StepKey = null,
    string? ItemKey = null,
    bool ResultRejected = false);

/// <summary>
/// One-shot deadline queue payload scheduled in <see cref="EventBusQueues.WaitTimeouts"/>
/// with <c>visible_at_ms = ExpiresAt</c> to expire an unmatched <see cref="WaitForSpec"/>.
/// </summary>
public sealed record WaitTimeoutPayload(
    string Lane,
    HandlerRunId HandlerRunId,
    ProjectId ProjectId,
    string WaitKey,
    string EventType,
    DateTimeOffset ExpiresAt,
    string? StepKey = null,
    string? ItemKey = null);

/// <summary>
/// Snapshot of a registered one-shot wait subscription managed by <see cref="WaitForRegistry"/>.
/// </summary>
public sealed record WaitRegistration(
    string WaitId,
    HandlerRunId HandlerRunId,
    ProjectId ProjectId,
    WaitForSpec Spec,
    string TimeoutIdempotencyKey,
    string ResumeIdempotencyKey,
    WaitSubscriptionStatus Status,
    DateTimeOffset RegisteredAt,
    DateTimeOffset? ResolvedAt = null,
    EventId? MatchedEventId = null);

/// <summary>
/// Result of resolving or timing out a one-shot wait subscription in <see cref="WaitForRegistry"/>.
/// </summary>
/// <param name="ResultRejected">The matched event was secret-bearing: only a redacted placeholder was persisted.</param>
public sealed record WaitResolutionResult(
    WaitRegistration Registration,
    bool TimedOut,
    bool TimeoutItemCancelled,
    bool ResumeEnqueued,
    bool ResultRejected = false);
