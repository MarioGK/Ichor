using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Events.Filtering;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

/// <summary>
/// 3-way reactive event router (§16.2–§16.3) wiring:
/// <list type="bullet">
///   <item><see cref="SelfFeedbackSuppressor"/> (effect markers + causation depth cap)</item>
///   <item><see cref="JsonPointerFilterEngine"/> (zero-code RFC 6901 scalar filters, 128-filter cap)</item>
///   <item><see cref="HandlerCircuitBreaker"/> (hourly 60 / daily 500 / auto-disable after 10 failures)</item>
///   <item><see cref="DeadlineBoundedCoalescer"/> + <see cref="ICoalescingBucketStore"/> + one-shot <see cref="INoeQueue"/> flush scheduling (zero polling)</item>
///   <item><see cref="IBotContextBuffer"/> (passive Project Bot context without waking turns)</item>
///   <item><see cref="IRoutingDecisionStore"/> (visible audit log for Events debugger U08)</item>
/// </list>
/// </summary>
public sealed class EventRouter
{
    private readonly INoeQueue _queue;
    private readonly SelfFeedbackSuppressor _selfFeedbackSuppressor;
    private readonly JsonPointerFilterEngine _filterEngine;
    private readonly HandlerCircuitBreaker _circuitBreaker;
    private readonly ICoalescingBucketStore _bucketStore;
    private readonly IRoutingDecisionStore _decisionStore;
    private readonly IBotContextBuffer _contextBuffer;
    private readonly TimeProvider _timeProvider;
    private readonly EventBusOptions _options;

    private readonly ConcurrentDictionary<string, RegisteredSubscription> _subscriptions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, CoalesceRule> _coalesceRules = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SubscriptionCoalescerState> _coalescers = new(StringComparer.Ordinal);
    private long _subscriptionGeneration;

    public EventRouter(
        INoeQueue queue,
        SelfFeedbackSuppressor selfFeedbackSuppressor,
        JsonPointerFilterEngine filterEngine,
        HandlerCircuitBreaker circuitBreaker,
        ICoalescingBucketStore bucketStore,
        IRoutingDecisionStore decisionStore,
        IBotContextBuffer contextBuffer,
        TimeProvider? timeProvider = null,
        EventBusOptions? options = null)
    {
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _selfFeedbackSuppressor = selfFeedbackSuppressor ?? throw new ArgumentNullException(nameof(selfFeedbackSuppressor));
        _filterEngine = filterEngine ?? throw new ArgumentNullException(nameof(filterEngine));
        _circuitBreaker = circuitBreaker ?? throw new ArgumentNullException(nameof(circuitBreaker));
        _bucketStore = bucketStore ?? throw new ArgumentNullException(nameof(bucketStore));
        _decisionStore = decisionStore ?? throw new ArgumentNullException(nameof(decisionStore));
        _contextBuffer = contextBuffer ?? throw new ArgumentNullException(nameof(contextBuffer));
        _timeProvider = timeProvider ?? TimeProvider.System;
        _options = options ?? new EventBusOptions();
        _options.Validate();
    }

    public SelfFeedbackSuppressor SelfFeedbackSuppressor => _selfFeedbackSuppressor;

    public JsonPointerFilterEngine FilterEngine => _filterEngine;

    public HandlerCircuitBreaker CircuitBreaker => _circuitBreaker;

    public ICoalescingBucketStore BucketStore => _bucketStore;

    public IRoutingDecisionStore DecisionStore => _decisionStore;

    public IBotContextBuffer ContextBuffer => _contextBuffer;

    /// <summary>
    /// Registers or updates a reactive <see cref="EventSubscription"/>.
    /// Enforces the zero-user-cron invariant, pre-compiles JSON-Pointer filters (≤ 128 cap),
    /// and configures per-handler breaker thresholds if a <see cref="CoalesceRule"/> is attached.
    /// </summary>
    public void RegisterSubscription(EventSubscription subscription)
    {
        EventTypeGuards.ValidateSubscriptionNotCron(subscription);
        ArgumentException.ThrowIfNullOrWhiteSpace(subscription.SubscriptionId);

        var rules = EventFilterAdapter.ToScalarRules(subscription.Filters, subscription.ScalarFilters);
        var routeMode = EventFilterAdapter.ToRouteMode(subscription.Routing);
        _filterEngine.Register(subscription.SubscriptionId, rules, routeMode);

        if (subscription.CoalesceRule is { } coalesceRule)
        {
            ConfigureBreakerForRule(subscription.HandlerId, coalesceRule);
        }

        var generation = Interlocked.Increment(ref _subscriptionGeneration);
        _subscriptions[subscription.SubscriptionId] = new RegisteredSubscription(subscription, generation);
        RetireCoalescersForSubscription(subscription.SubscriptionId, generation);
    }

    public bool UnregisterSubscription(string subscriptionId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(subscriptionId);
        var removed = _subscriptions.TryRemove(subscriptionId, out _);
        _filterEngine.Unregister(subscriptionId);
        RetireCoalescersForSubscription(subscriptionId, long.MaxValue);
        return removed;
    }

    /// <summary>
    /// Registers a <see cref="CoalesceRule"/> scoped to a specific project, or globally when <paramref name="projectId"/> is <see langword="null"/>.
    /// </summary>
    public void RegisterCoalesceRule(ProjectId? projectId, CoalesceRule rule)
    {
        ArgumentNullException.ThrowIfNull(rule);
        EventTypeGuards.ValidateEventTypeNotCron(rule.EventFamily, nameof(rule));

        var key = BuildCoalesceRuleKey(projectId, rule.EventFamily);
        _coalesceRules[key] = rule;
        RetireCoalescersForRuleChange(projectId, rule.EventFamily);
    }

    public bool UnregisterCoalesceRule(ProjectId? projectId, string eventFamily)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(eventFamily);
        var removed = _coalesceRules.TryRemove(BuildCoalesceRuleKey(projectId, eventFamily), out _);
        if (removed)
        {
            RetireCoalescersForRuleChange(projectId, eventFamily);
        }

        return removed;
    }

    public CoalesceRule? GetCoalesceRule(ProjectId projectId, string eventFamily)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(eventFamily);

        if (_coalesceRules.TryGetValue(BuildCoalesceRuleKey(projectId, eventFamily), out var projectRule))
        {
            return projectRule;
        }

        if (_coalesceRules.TryGetValue(BuildCoalesceRuleKey(null, eventFamily), out var globalRule))
        {
            return globalRule;
        }

        return null;
    }

    /// <summary>
    /// Restores open coalescing buckets persisted in <see cref="ICoalescingBucketStore"/> after a process restart,
    /// calling <see cref="DeadlineBoundedCoalescer.RestoreBucket"/> so hard <c>MaxFlushAt</c> deadlines are never lost,
    /// and re-arming one-shot delayed flush items in <see cref="INoeQueue"/>.
    /// </summary>
    public async ValueTask<int> RestorePersistedBucketsAsync(CancellationToken ct = default)
    {
        var openBuckets = await _bucketStore.ListOpenAsync(ct).ConfigureAwait(false);
        var restoredCount = 0;

        foreach (var persisted in openBuckets)
        {
            var rule = ResolveCoalesceRuleForRestore(persisted);
            var eventFamily = persisted.Snapshot.Key.EventFamily;

            long generation;
            var retired = false;
            if (_subscriptions.TryGetValue(persisted.SubscriptionId, out var registered)
                && registered.Subscription.HandlerId == persisted.HandlerId
                && registered.Subscription.VersionId == persisted.VersionId)
            {
                generation = registered.Generation;
            }
            else
            {
                generation = persisted.Generation;
                retired = _subscriptions.ContainsKey(persisted.SubscriptionId);
            }

            var coalescerState = GetOrCreateCoalescerState(
                persisted.SubscriptionId,
                generation,
                eventFamily,
                persisted.HandlerId,
                persisted.VersionId,
                rule);

            if (retired)
            {
                coalescerState.MarkRetired();
            }

            coalescerState.Coalescer.RestoreBucket(persisted.Snapshot);

            var flushIdemKey = persisted.ScheduledFlushIdempotencyKey
                               ?? BuildCoalesceFlushIdempotencyKey(persisted.BucketKeyString, persisted.Snapshot.NextFlushAt);

            lock (coalescerState.Sync)
            {
                coalescerState.ScheduledFlushKeys[persisted.Snapshot.Key] = flushIdemKey;
                coalescerState.BucketStorageKeys[persisted.Snapshot.Key] = persisted.BucketKeyString;

                if (persisted.Envelopes is { Count: > 0 })
                {
                    foreach (var env in persisted.Envelopes)
                    {
                        coalescerState.EnvelopesByEventId[env.EventId.Value] = env;
                    }
                }
            }

            var correlationId = persisted.Envelopes is { Count: > 0 }
                ? persisted.Envelopes[0].CorrelationId
                : null;

            await ScheduleCoalesceFlushAsync(
                coalescerState,
                persisted.BucketKeyString,
                persisted.Snapshot,
                flushIdemKey,
                correlationId,
                ct).ConfigureAwait(false);

            restoredCount++;
        }

        return restoredCount;
    }

    /// <summary>
    /// Non-mutating 3-way routing classification for <see cref="Noe.Abstractions.Events.IEventBus.RouteAsync"/>.
    /// </summary>
    public EventRouting EvaluateRouting(NoeEventEnvelope envelope)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        EventTypeGuards.ValidateEventTypeNotCron(envelope.EventType);

        if (envelope.Routing == EventRouting.Ignore)
        {
            return EventRouting.Ignore;
        }

        using var filterDoc = EventFilterAdapter.BuildEnvelopeFilterDocument(envelope);
        var payloadElement = filterDoc.RootElement.GetProperty("payload");

        var feedback = EvaluateSelfFeedback(envelope, payloadElement);
        if (feedback.ShouldSuppress)
        {
            return EventRouting.Ignore;
        }

        var hasContext = false;
        foreach (var candidate in GetMatchingSubscriptions(envelope, filterDoc.RootElement))
        {
            if (candidate.Subscription.Routing == EventRouting.React)
            {
                return EventRouting.React;
            }

            if (candidate.Subscription.Routing == EventRouting.Context)
            {
                hasContext = true;
            }
        }

        return hasContext ? EventRouting.Context : EventRouting.Ignore;
    }

    /// <summary>
    /// Executes the full 3-way routing pipeline for <paramref name="envelope"/>:
    /// self-feedback suppression -> JSON-Pointer filters -> Ignore / Context / React (breaker + coalescing + queue dispatch),
    /// recording every decision in <see cref="IRoutingDecisionStore"/>.
    /// </summary>
    public async ValueTask<EventRoutingResult> RouteAsync(
        NoeEventEnvelope envelope,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        EventTypeGuards.ValidateEventTypeNotCron(envelope.EventType);

        var now = _timeProvider.GetUtcNow();
        using var filterDoc = EventFilterAdapter.BuildEnvelopeFilterDocument(envelope);
        var payloadElement = filterDoc.RootElement.GetProperty("payload");

        // 1. Self-feedback suppression & causation depth guard (§16.3, Astra M19).
        var feedback = EvaluateSelfFeedback(envelope, payloadElement);
        if (feedback.ShouldSuppress)
        {
            var matchedEffect = TryParseEffectId(feedback.MatchedEffectId) ?? envelope.OriginEffectId;
            await RecordDecisionAsync(
                envelope,
                handlerId: null,
                handlerVersionId: null,
                routing: EventRouting.Ignore,
                skipReason: feedback.SkipReason,
                skipDetail: feedback.Detail,
                coalescedBucketKey: null,
                coalesced: false,
                raisesNeedsYou: false,
                effectiveCausationDepth: feedback.EffectiveCausationDepth,
                originEffectId: matchedEffect,
                decidedAt: now,
                ct).ConfigureAwait(false);

            var reasonText = string.IsNullOrWhiteSpace(feedback.Detail)
                ? feedback.SkipReason.ToString()
                : $"{feedback.SkipReason}: {feedback.Detail}";

            return new EventRoutingResult(
                envelope.EventId,
                EventRouting.Ignore,
                Array.Empty<HandlerVersionId>(),
                CoalesceBucketKey: null,
                Coalesced: false,
                LoopSuppressed: true,
                SuppressionReason: reasonText);
        }

        // 2. Match subscriptions via pre-compiled RFC 6901 JSON-Pointer filters (all-must-match, ≤ 128).
        var matchedSubscriptions = GetMatchingSubscriptions(envelope, filterDoc.RootElement);
        if (matchedSubscriptions.Count == 0)
        {
            await RecordDecisionAsync(
                envelope,
                handlerId: null,
                handlerVersionId: null,
                routing: EventRouting.Ignore,
                skipReason: SkipReason.None,
                skipDetail: null,
                coalescedBucketKey: null,
                coalesced: false,
                raisesNeedsYou: false,
                effectiveCausationDepth: feedback.EffectiveCausationDepth,
                originEffectId: envelope.OriginEffectId,
                decidedAt: now,
                ct).ConfigureAwait(false);

            return new EventRoutingResult(
                envelope.EventId,
                EventRouting.Ignore,
                Array.Empty<HandlerVersionId>());
        }

        var (prNumber, headSha) = EventFilterAdapter.ExtractPrAndHeadMetadata(payloadElement);
        var matchedHandlerVersions = new List<HandlerVersionId>(matchedSubscriptions.Count);
        var anyReact = false;
        var anyContext = false;
        var anyCoalesced = false;
        string? lastBucketKey = null;
        string? firstBreakerSkipReason = null;

        // 3. Execute 3-way routing per matched subscription.
        foreach (var registered in matchedSubscriptions)
        {
            var sub = registered.Subscription;
            var effectiveRouting = envelope.Routing == EventRouting.Ignore
                ? EventRouting.Ignore
                : sub.Routing;

            switch (effectiveRouting)
            {
                case EventRouting.Ignore:
                    await RecordDecisionAsync(
                        envelope,
                        sub.HandlerId.Value,
                        sub.VersionId,
                        EventRouting.Ignore,
                        SkipReason.None,
                        skipDetail: null,
                        coalescedBucketKey: null,
                        coalesced: false,
                        raisesNeedsYou: false,
                        effectiveCausationDepth: feedback.EffectiveCausationDepth,
                        originEffectId: envelope.OriginEffectId,
                        decidedAt: now,
                        ct).ConfigureAwait(false);
                    break;

                case EventRouting.Context:
                    await DeliverContextAsync(envelope, sub, now, ct).ConfigureAwait(false);
                    anyContext = true;
                    matchedHandlerVersions.Add(sub.VersionId);

                    await RecordDecisionAsync(
                        envelope,
                        sub.HandlerId.Value,
                        sub.VersionId,
                        EventRouting.Context,
                        SkipReason.None,
                        skipDetail: null,
                        coalescedBucketKey: null,
                        coalesced: false,
                        raisesNeedsYou: false,
                        effectiveCausationDepth: feedback.EffectiveCausationDepth,
                        originEffectId: envelope.OriginEffectId,
                        decidedAt: now,
                        ct).ConfigureAwait(false);
                    break;

                case EventRouting.React:
                    var breakerDecision = _circuitBreaker.TryAcquireRun(
                        sub.HandlerId.Value,
                        feedback: null,
                        eventId: envelope.EventId.Value);

                    if (!breakerDecision.Allowed)
                    {
                        firstBreakerSkipReason ??= string.IsNullOrWhiteSpace(breakerDecision.Detail)
                            ? breakerDecision.SkipReason.ToString()
                            : $"{breakerDecision.SkipReason}: {breakerDecision.Detail}";

                        await RecordDecisionAsync(
                            envelope,
                            sub.HandlerId.Value,
                            sub.VersionId,
                            EventRouting.Ignore,
                            breakerDecision.SkipReason,
                            breakerDecision.Detail,
                            coalescedBucketKey: null,
                            coalesced: false,
                            raisesNeedsYou: breakerDecision.RaisesNeedsYou,
                            effectiveCausationDepth: feedback.EffectiveCausationDepth,
                            originEffectId: envelope.OriginEffectId,
                            decidedAt: now,
                            ct).ConfigureAwait(false);
                        break;
                    }

                    anyReact = true;
                    matchedHandlerVersions.Add(sub.VersionId);

                    var rule = ResolveCoalesceRule(envelope, sub);
                    if (rule is null)
                    {
                        await DispatchHandlerRunAsync(
                            sub.SubscriptionId,
                            sub.HandlerId,
                            sub.VersionId,
                            envelope.ProjectId,
                            [envelope],
                            coalesceBucketKey: null,
                            flushReason: null,
                            dispatchedAt: now,
                            ct).ConfigureAwait(false);

                        await RecordDecisionAsync(
                            envelope,
                            sub.HandlerId.Value,
                            sub.VersionId,
                            EventRouting.React,
                            SkipReason.None,
                            skipDetail: null,
                            coalescedBucketKey: null,
                            coalesced: false,
                            raisesNeedsYou: false,
                            effectiveCausationDepth: feedback.EffectiveCausationDepth,
                            originEffectId: envelope.OriginEffectId,
                            decidedAt: now,
                            ct).ConfigureAwait(false);
                    }
                    else
                    {
                        var (bucketKeyString, coalescedPending) = await HandleCoalescedReactAsync(
                            envelope,
                            registered,
                            rule,
                            prNumber,
                            headSha,
                            now,
                            ct).ConfigureAwait(false);

                        if (coalescedPending)
                        {
                            anyCoalesced = true;
                        }

                        lastBucketKey = bucketKeyString;

                        await RecordDecisionAsync(
                            envelope,
                            sub.HandlerId.Value,
                            sub.VersionId,
                            EventRouting.React,
                            SkipReason.None,
                            skipDetail: null,
                            coalescedBucketKey: bucketKeyString,
                            coalesced: coalescedPending,
                            raisesNeedsYou: false,
                            effectiveCausationDepth: feedback.EffectiveCausationDepth,
                            originEffectId: envelope.OriginEffectId,
                            decidedAt: now,
                            ct).ConfigureAwait(false);
                    }

                    break;
            }
        }

        var aggregateDecision = anyReact
            ? EventRouting.React
            : anyContext
                ? EventRouting.Context
                : EventRouting.Ignore;

        return new EventRoutingResult(
            envelope.EventId,
            aggregateDecision,
            matchedHandlerVersions,
            CoalesceBucketKey: lastBucketKey,
            Coalesced: anyCoalesced,
            LoopSuppressed: false,
            SuppressionReason: aggregateDecision == EventRouting.Ignore ? firstBreakerSkipReason : null);
    }

    /// <summary>
    /// Drains all coalescing buckets whose quiet window or hard <c>MaxFlushAt</c> deadline is due (plus any retired
    /// previous-generation buckets and previously failed dispatch batches), dispatches each flushed batch
    /// to <see cref="EventBusQueues.HandlerRuns"/>, and settles persisted buckets only after enqueue succeeds.
    /// </summary>
    public async ValueTask<IReadOnlyList<CoalescedBatch>> DrainDueBucketsAsync(CancellationToken ct = default)
    {
        var flushed = new List<CoalescedBatch>();
        var now = _timeProvider.GetUtcNow();

        foreach (var (key, state) in _coalescers.ToArray())
        {
            await DrainFailedDispatchesAsync(state, now, flushed, ct).ConfigureAwait(false);

            var isRetired = state.IsRetired;
            var batches = isRetired
                ? state.Coalescer.FlushAll(CoalescingFlushReason.ManualFlush)
                : state.Coalescer.DrainDue();

            foreach (var batch in batches)
            {
                await FinalizeAndDispatchBatchAsync(
                    state,
                    batch,
                    now,
                    cancelScheduledFlush: isRetired,
                    hasReplacementPendingBucket: false,
                    ct).ConfigureAwait(false);
                flushed.Add(batch);
            }

            CleanupIfRetiredAndEmpty(key, state);
        }

        return flushed;
    }

    /// <summary>
    /// Explicitly drains and removes retired previous-generation coalescer buckets (optionally scoped to one subscription).
    /// </summary>
    public async ValueTask<IReadOnlyList<CoalescedBatch>> DrainRetiredBucketsAsync(
        string? subscriptionId = null,
        CancellationToken ct = default)
    {
        var flushed = new List<CoalescedBatch>();
        var now = _timeProvider.GetUtcNow();

        foreach (var (key, state) in _coalescers.ToArray())
        {
            if (!state.IsRetired)
            {
                continue;
            }

            if (subscriptionId is not null
                && !string.Equals(state.SubscriptionId, subscriptionId, StringComparison.Ordinal))
            {
                continue;
            }

            await DrainFailedDispatchesAsync(state, now, flushed, ct).ConfigureAwait(false);

            var batches = state.Coalescer.FlushAll(CoalescingFlushReason.ManualFlush);
            foreach (var batch in batches)
            {
                await FinalizeAndDispatchBatchAsync(
                    state,
                    batch,
                    now,
                    cancelScheduledFlush: true,
                    hasReplacementPendingBucket: false,
                    ct).ConfigureAwait(false);
                flushed.Add(batch);
            }

            CleanupIfRetiredAndEmpty(key, state);
        }

        return flushed;
    }

    /// <summary>
    /// Handles a dequeued one-shot coalescing flush item from <see cref="EventBusQueues.CoalesceFlushes"/>,
    /// drains due buckets for that coalescer generation, dispatches them to <see cref="EventBusQueues.HandlerRuns"/>,
    /// and acknowledges the queue lease only after dispatch succeeds.
    /// </summary>
    public async ValueTask<IReadOnlyList<CoalescedBatch>> HandleCoalesceFlushLeaseAsync(
        QueueLease lease,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(lease);

        var schedule = JsonSerializer.Deserialize<CoalesceFlushSchedulePayload>(
            lease.PayloadJson,
            NoeJsonConventions.Options);

        var flushed = new List<CoalescedBatch>();
        if (schedule is not null)
        {
            var now = _timeProvider.GetUtcNow();
            foreach (var (key, state) in FindMatchingCoalescers(schedule))
            {
                await DrainFailedDispatchesAsync(state, now, flushed, ct).ConfigureAwait(false);

                var dueBatches = state.Coalescer.DrainDue();
                foreach (var batch in dueBatches)
                {
                    await FinalizeAndDispatchBatchAsync(
                        state,
                        batch,
                        now,
                        cancelScheduledFlush: false,
                        hasReplacementPendingBucket: false,
                        ct).ConfigureAwait(false);
                    flushed.Add(batch);
                }

                CleanupIfRetiredAndEmpty(key, state);
            }
        }

        await _queue.AckAsync(lease, ct).ConfigureAwait(false);
        return flushed;
    }

    /// <summary>
    /// Returns the earliest pending coalescing flush deadline across all active subscriptions,
    /// or <see langword="null"/> if no buckets are buffered.
    /// </summary>
    public DateTimeOffset? GetNextCoalesceFlushDeadline()
    {
        DateTimeOffset? earliest = null;
        foreach (var (_, state) in _coalescers)
        {
            var next = state.Coalescer.GetNextFlushDeadline();
            if (next.HasValue && (earliest is null || next.Value < earliest.Value))
            {
                earliest = next.Value;
            }
        }

        return earliest;
    }

    private async ValueTask<(string BucketKeyString, bool CoalescedPending)> HandleCoalescedReactAsync(
        NoeEventEnvelope envelope,
        RegisteredSubscription registered,
        CoalesceRule rule,
        int? prNumber,
        string? headSha,
        DateTimeOffset now,
        CancellationToken ct)
    {
        var sub = registered.Subscription;
        var state = GetOrCreateCoalescerState(
            sub.SubscriptionId,
            registered.Generation,
            rule.EventFamily,
            sub.HandlerId,
            sub.VersionId,
            rule);
        var bucketKey = new CoalescingBucketKey(envelope.ProjectId.Value, prNumber, headSha, rule.EventFamily);
        var bucketKeyString = GetOrBuildBucketStorageKey(state, bucketKey);

        var isTerminal = envelope.IsTerminal
                         || state.Coalescer.IsTerminalEventType(envelope.EventType)
                         || rule.TerminalEventTypes.Contains(envelope.EventType, StringComparer.OrdinalIgnoreCase);

        lock (state.Sync)
        {
            state.EnvelopesByEventId[envelope.EventId.Value] = envelope;
        }

        var coalesceable = new CoalesceableEvent(
            envelope.EventId.Value,
            envelope.EventType,
            bucketKey,
            envelope.PayloadJson,
            isTerminal);

        var decision = state.Coalescer.Ingest(coalesceable);

        if (decision.FlushedImmediately && decision.FlushedBatch is { } flushedBatch)
        {
            await FinalizeAndDispatchBatchAsync(
                state,
                flushedBatch,
                now,
                cancelScheduledFlush: true,
                hasReplacementPendingBucket: decision.PendingBucket is not null,
                ct).ConfigureAwait(false);
        }

        if (decision.PendingBucket is { } pending)
        {
            var newFlushIdemKey = BuildCoalesceFlushIdempotencyKey(bucketKeyString, pending.NextFlushAt);
            string? previousFlushIdemKey = null;
            List<NoeEventEnvelope> pendingEnvelopes;

            lock (state.Sync)
            {
                if (state.ScheduledFlushKeys.TryGetValue(bucketKey, out var existingKey)
                    && !string.Equals(existingKey, newFlushIdemKey, StringComparison.Ordinal))
                {
                    previousFlushIdemKey = existingKey;
                }

                state.ScheduledFlushKeys[bucketKey] = newFlushIdemKey;
                state.BucketStorageKeys[bucketKey] = bucketKeyString;
                pendingEnvelopes = CollectEnvelopesLocked(state, pending.Events, pending.FirstEventAt);
            }

            if (previousFlushIdemKey is not null)
            {
                await _queue.CancelByKeyAsync(EventBusQueues.CoalesceFlushes, previousFlushIdemKey, ct)
                    .ConfigureAwait(false);
            }

            await _bucketStore.SaveAsync(
                new PersistedCoalescingBucket(
                    sub.SubscriptionId,
                    sub.HandlerId,
                    sub.VersionId,
                    bucketKeyString,
                    pending,
                    newFlushIdemKey,
                    Envelopes: pendingEnvelopes,
                    State: CoalescingBucketState.Open,
                    Generation: state.Generation),
                ct).ConfigureAwait(false);

            await ScheduleCoalesceFlushAsync(
                state,
                bucketKeyString,
                pending,
                newFlushIdemKey,
                envelope.CorrelationId,
                ct).ConfigureAwait(false);

            return (bucketKeyString, true);
        }

        return (bucketKeyString, false);
    }

    private async ValueTask FinalizeAndDispatchBatchAsync(
        SubscriptionCoalescerState state,
        CoalescedBatch batch,
        DateTimeOffset now,
        bool cancelScheduledFlush,
        bool hasReplacementPendingBucket,
        CancellationToken ct)
    {
        string bucketKeyString;
        string? previousFlushKey;
        List<NoeEventEnvelope> envelopes;

        // 1. Read-only snapshot first: NEVER drop envelopes, cancel scheduled flush, or mark Flushed before enqueue succeeds (RMERGE-H11).
        lock (state.Sync)
        {
            bucketKeyString = state.BucketStorageKeys.TryGetValue(batch.Key, out var existingStorageKey)
                ? existingStorageKey
                : EventFilterAdapter.FormatBucketKey(state.SubscriptionId, state.Generation, batch.Key);

            state.ScheduledFlushKeys.TryGetValue(batch.Key, out previousFlushKey);
            envelopes = CollectEnvelopesLocked(state, batch.Events, batch.FirstEventAt);
        }

        var dispatchingSnapshot = new CoalescingBucketSnapshot(
            batch.Key,
            batch.FirstEventAt,
            batch.FlushedAt,
            batch.FlushedAt,
            batch.MaxFlushAt,
            batch.Reason == CoalescingFlushReason.MaxDeadlineReached,
            batch.Events);

        // 2. Persist recoverable Dispatching state with full original envelopes before enqueuing the handler run.
        await _bucketStore.SaveAsync(
            new PersistedCoalescingBucket(
                state.SubscriptionId,
                state.HandlerId,
                state.VersionId,
                bucketKeyString,
                dispatchingSnapshot,
                previousFlushKey,
                Envelopes: envelopes,
                State: CoalescingBucketState.Dispatching,
                Generation: state.Generation),
            ct).ConfigureAwait(false);

        var projectId = envelopes.Count > 0
            ? envelopes[0].ProjectId
            : new ProjectId(batch.Key.ProjectId);

        // 3. Enqueue handler run with deterministic idempotency key; on failure restore in-memory recovery state and rethrow.
        try
        {
            await DispatchHandlerRunAsync(
                state.SubscriptionId,
                state.HandlerId,
                state.VersionId,
                projectId,
                envelopes,
                bucketKeyString,
                batch.Reason,
                now,
                ct).ConfigureAwait(false);
        }
        catch
        {
            if (hasReplacementPendingBucket)
            {
                lock (state.Sync)
                {
                    state.FailedDispatchBatches.Add(batch);
                }
            }
            else
            {
                state.Coalescer.RestoreBucket(dispatchingSnapshot);
            }

            throw;
        }

        // 4. Enqueue succeeded: now mark persisted bucket flushed, cancel scheduled flush, and drop in-memory envelopes.
        await _bucketStore.DeleteByKeyAsync(bucketKeyString, state.SubscriptionId, batch.Key, ct)
            .ConfigureAwait(false);

        if (cancelScheduledFlush && previousFlushKey is not null)
        {
            await _queue.CancelByKeyAsync(EventBusQueues.CoalesceFlushes, previousFlushKey, ct)
                .ConfigureAwait(false);
        }

        lock (state.Sync)
        {
            if (previousFlushKey is not null
                && state.ScheduledFlushKeys.TryGetValue(batch.Key, out var currentFlushKey)
                && string.Equals(currentFlushKey, previousFlushKey, StringComparison.Ordinal))
            {
                state.ScheduledFlushKeys.Remove(batch.Key);
            }

            if (!hasReplacementPendingBucket)
            {
                state.BucketStorageKeys.Remove(batch.Key);
            }

            foreach (var evt in batch.Events)
            {
                state.EnvelopesByEventId.Remove(evt.EventId);
            }
        }
    }

    private ValueTask<EnqueueResult> ScheduleCoalesceFlushAsync(
        SubscriptionCoalescerState state,
        string bucketKeyString,
        CoalescingBucketSnapshot snapshot,
        string flushIdempotencyKey,
        string? correlationId,
        CancellationToken ct)
    {
        var payload = new CoalesceFlushSchedulePayload(
            state.SubscriptionId,
            state.HandlerId,
            state.VersionId,
            bucketKeyString,
            snapshot.Key,
            snapshot.NextFlushAt,
            snapshot.MaxFlushAt,
            snapshot.Events.Count,
            state.Generation,
            state.CoalescerKey);

        return _queue.EnqueueAsync(
            EventBusQueues.CoalesceFlushes,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(payload, NoeJsonConventions.Options),
                Lane = QueueLane.Housekeeping,
                OrderingKey = $"coalesce:{bucketKeyString}",
                IdempotencyKey = flushIdempotencyKey,
                NotBefore = snapshot.NextFlushAt,
                CorrelationId = correlationId,
            },
            ct);
    }

    private ValueTask<EnqueueResult> DispatchHandlerRunAsync(
        string subscriptionId,
        HandlerId handlerId,
        HandlerVersionId versionId,
        ProjectId projectId,
        IReadOnlyList<NoeEventEnvelope> events,
        string? coalesceBucketKey,
        CoalescingFlushReason? flushReason,
        DateTimeOffset dispatchedAt,
        CancellationToken ct)
    {
        var eventIds = events.Select(static e => e.EventId).ToArray();
        var primaryEvent = events[0];
        var subject = coalesceBucketKey ?? primaryEvent.EventId.Value;
        var idempotencyKey = coalesceBucketKey is not null
            ? string.Create(
                CultureInfo.InvariantCulture,
                $"run:{subscriptionId}:{coalesceBucketKey}:{eventIds[0].Value}:{eventIds[^1].Value}:{eventIds.Length}")
            : $"run:{subscriptionId}:{primaryEvent.EventId.Value}";

        var payload = new HandlerDispatchPayload(
            Lane: "run",
            SubscriptionId: subscriptionId,
            HandlerId: handlerId,
            VersionId: versionId,
            ProjectId: projectId,
            EventIds: eventIds,
            Events: events,
            CoalesceBucketKey: coalesceBucketKey,
            FlushReason: flushReason,
            DispatchedAt: dispatchedAt);

        return _queue.EnqueueAsync(
            EventBusQueues.HandlerRuns,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(payload, NoeJsonConventions.Options),
                Lane = QueueLane.Default,
                OrderingKey = $"handler:{handlerId.Value}:{subject}",
                IdempotencyKey = idempotencyKey,
                CorrelationId = primaryEvent.CorrelationId,
            },
            ct);
    }

    private async ValueTask DeliverContextAsync(
        NoeEventEnvelope envelope,
        EventSubscription sub,
        DateTimeOffset now,
        CancellationToken ct)
    {
        var item = new BotContextItem(
            envelope.EventId,
            envelope.EventType,
            envelope.ProjectId,
            envelope.WorkspaceId,
            sub.HandlerId,
            sub.VersionId,
            envelope.PayloadJson,
            envelope.OccurredAt,
            now);

        await _contextBuffer.AppendAsync(item, ct).ConfigureAwait(false);

        if (_options.EnqueueContextToQueue)
        {
            await _queue.EnqueueAsync(
                EventBusQueues.ContextBuffer,
                new EnqueueRequest
                {
                    PayloadJson = JsonSerializer.Serialize(item, NoeJsonConventions.Options),
                    Lane = QueueLane.Housekeeping,
                    OrderingKey = $"bot-context:{envelope.ProjectId.Value}",
                    IdempotencyKey = $"context:{sub.SubscriptionId}:{envelope.EventId.Value}",
                    CorrelationId = envelope.CorrelationId,
                },
                ct).ConfigureAwait(false);
        }
    }

    private FeedbackEvaluation EvaluateSelfFeedback(NoeEventEnvelope envelope, JsonElement payloadElement)
    {
        var bodyWithMarker = EventFilterAdapter.ExtractEffectMarkerBodyText(payloadElement);
        return _selfFeedbackSuppressor.Evaluate(new FeedbackCheckRequest(
            OriginEffectId: envelope.OriginEffectId?.Value,
            DeliveryFingerprint: envelope.CausationId,
            BodyText: bodyWithMarker,
            IncomingCausationDepth: envelope.CausationDepth));
    }

    private List<RegisteredSubscription> GetMatchingSubscriptions(NoeEventEnvelope envelope, JsonElement filterDocument)
    {
        var matched = new List<RegisteredSubscription>();
        foreach (var (_, registered) in _subscriptions)
        {
            var sub = registered.Subscription;
            if (!sub.Enabled || sub.ProjectId != envelope.ProjectId)
            {
                continue;
            }

            if (!MatchesAnyEventType(sub.EventTypes, envelope.EventType))
            {
                continue;
            }

            if (!_filterEngine.Matches(sub.SubscriptionId, filterDocument))
            {
                continue;
            }

            matched.Add(registered);
        }

        matched.Sort(static (a, b) => string.CompareOrdinal(a.Subscription.SubscriptionId, b.Subscription.SubscriptionId));
        return matched;
    }

    private static bool MatchesAnyEventType(IReadOnlyList<string> patterns, string eventType)
    {
        for (var i = 0; i < patterns.Count; i++)
        {
            if (EventTypeGuards.MatchesEventTypePattern(patterns[i], eventType))
            {
                return true;
            }
        }

        return false;
    }

    private CoalesceRule? ResolveCoalesceRule(NoeEventEnvelope envelope, EventSubscription sub)
    {
        if (sub.CoalesceRule is not null)
        {
            return sub.CoalesceRule;
        }

        var family = !string.IsNullOrWhiteSpace(sub.EventFamily)
            ? sub.EventFamily
            : EventTypeGuards.InferEventFamily(envelope.EventType);

        return GetCoalesceRule(envelope.ProjectId, family);
    }

    private CoalesceRule? ResolveCoalesceRuleForRestore(PersistedCoalescingBucket persisted)
    {
        if (_subscriptions.TryGetValue(persisted.SubscriptionId, out var registered)
            && registered.Subscription.CoalesceRule is { } subRule)
        {
            return subRule;
        }

        var projectId = new ProjectId(persisted.Snapshot.Key.ProjectId);
        return GetCoalesceRule(projectId, persisted.Snapshot.Key.EventFamily);
    }

    private SubscriptionCoalescerState GetOrCreateCoalescerState(
        string subscriptionId,
        long generation,
        string eventFamily,
        HandlerId handlerId,
        HandlerVersionId versionId,
        CoalesceRule? rule)
    {
        var coalescerKey = BuildCoalescerKey(subscriptionId, generation, eventFamily);
        return _coalescers.GetOrAdd(
            coalescerKey,
            _ => new SubscriptionCoalescerState(
                coalescerKey,
                subscriptionId,
                generation,
                eventFamily,
                handlerId,
                versionId,
                new DeadlineBoundedCoalescer(BuildCoalescingOptions(rule), _timeProvider)));
    }

    private void RetireCoalescersForSubscription(string subscriptionId, long newGeneration)
    {
        foreach (var (key, state) in _coalescers.ToArray())
        {
            if (!string.Equals(state.SubscriptionId, subscriptionId, StringComparison.Ordinal)
                || state.Generation >= newGeneration)
            {
                continue;
            }

            state.MarkRetired();
            CleanupIfRetiredAndEmpty(key, state);
        }
    }

    private void RetireCoalescersForRuleChange(ProjectId? projectId, string eventFamily)
    {
        foreach (var (subId, registered) in _subscriptions.ToArray())
        {
            var sub = registered.Subscription;
            if (sub.CoalesceRule is not null)
            {
                continue;
            }

            if (projectId is { } pid && sub.ProjectId != pid)
            {
                continue;
            }

            var nextGeneration = Interlocked.Increment(ref _subscriptionGeneration);
            _subscriptions.TryUpdate(subId, new RegisteredSubscription(sub, nextGeneration), registered);

            foreach (var (key, state) in _coalescers.ToArray())
            {
                if (string.Equals(state.SubscriptionId, subId, StringComparison.Ordinal)
                    && string.Equals(state.EventFamily, eventFamily, StringComparison.OrdinalIgnoreCase)
                    && state.Generation < nextGeneration)
                {
                    state.MarkRetired();
                    CleanupIfRetiredAndEmpty(key, state);
                }
            }
        }
    }

    private void CleanupIfRetiredAndEmpty(string key, SubscriptionCoalescerState state)
    {
        if (!state.IsRetired || state.Coalescer.PendingBucketCount > 0)
        {
            return;
        }

        lock (state.Sync)
        {
            if (state.FailedDispatchBatches.Count > 0)
            {
                return;
            }
        }

        _coalescers.TryRemove(key, out _);
    }

    private List<(string Key, SubscriptionCoalescerState State)> FindMatchingCoalescers(CoalesceFlushSchedulePayload schedule)
    {
        var matches = new List<(string Key, SubscriptionCoalescerState State)>();
        if (!string.IsNullOrWhiteSpace(schedule.CoalescerKey)
            && _coalescers.TryGetValue(schedule.CoalescerKey, out var exact))
        {
            matches.Add((schedule.CoalescerKey, exact));
            return matches;
        }

        foreach (var (key, state) in _coalescers.ToArray())
        {
            if (!string.Equals(state.SubscriptionId, schedule.SubscriptionId, StringComparison.Ordinal))
            {
                continue;
            }

            if (schedule.Generation > 0 && state.Generation != schedule.Generation)
            {
                continue;
            }

            matches.Add((key, state));
        }

        return matches;
    }

    private async ValueTask DrainFailedDispatchesAsync(
        SubscriptionCoalescerState state,
        DateTimeOffset now,
        List<CoalescedBatch> flushed,
        CancellationToken ct)
    {
        CoalescedBatch[] failedBatches;
        lock (state.Sync)
        {
            if (state.FailedDispatchBatches.Count == 0)
            {
                return;
            }

            failedBatches = [.. state.FailedDispatchBatches];
            state.FailedDispatchBatches.Clear();
        }

        for (var i = 0; i < failedBatches.Length; i++)
        {
            try
            {
                await FinalizeAndDispatchBatchAsync(
                    state,
                    failedBatches[i],
                    now,
                    cancelScheduledFlush: false,
                    hasReplacementPendingBucket: true,
                    ct).ConfigureAwait(false);
                flushed.Add(failedBatches[i]);
            }
            catch
            {
                lock (state.Sync)
                {
                    for (var remaining = i + 1; remaining < failedBatches.Length; remaining++)
                    {
                        state.FailedDispatchBatches.Add(failedBatches[remaining]);
                    }
                }

                throw;
            }
        }
    }

    private static string GetOrBuildBucketStorageKey(SubscriptionCoalescerState state, CoalescingBucketKey bucketKey)
    {
        lock (state.Sync)
        {
            if (state.BucketStorageKeys.TryGetValue(bucketKey, out var existing))
            {
                return existing;
            }
        }

        return EventFilterAdapter.FormatBucketKey(state.SubscriptionId, state.Generation, bucketKey);
    }

    private static List<NoeEventEnvelope> CollectEnvelopesLocked(
        SubscriptionCoalescerState state,
        IReadOnlyList<CoalesceableEvent> events,
        DateTimeOffset fallbackOccurredAt)
    {
        var envelopes = new List<NoeEventEnvelope>(events.Count);
        foreach (var evt in events)
        {
            if (state.EnvelopesByEventId.TryGetValue(evt.EventId, out var fullEnvelope))
            {
                envelopes.Add(fullEnvelope);
            }
            else
            {
                envelopes.Add(ReconstructEnvelope(evt, fallbackOccurredAt));
            }
        }

        return envelopes;
    }

    private static string BuildCoalescerKey(string subscriptionId, long generation, string eventFamily) =>
        string.Create(CultureInfo.InvariantCulture, $"{subscriptionId}#g{generation}|{eventFamily}");

    private CoalescingOptions BuildCoalescingOptions(CoalesceRule? rule)
    {
        if (rule is null)
        {
            return _options.DefaultCoalescingOptions;
        }

        var terminals = new HashSet<string>(CoalescingOptions.DefaultTerminalEventTypes, StringComparer.OrdinalIgnoreCase);
        if (rule.TerminalEventTypes is not null)
        {
            foreach (var terminal in rule.TerminalEventTypes)
            {
                if (!string.IsNullOrWhiteSpace(terminal))
                {
                    terminals.Add(terminal.Trim());
                }
            }
        }

        return new CoalescingOptions
        {
            QuietWindow = rule.QuietWindow,
            MaxDelay = rule.MaxDelay,
            MaxEventsPerBucket = _options.DefaultCoalescingOptions.MaxEventsPerBucket,
            TerminalEventTypes = terminals.ToFrozenSet(StringComparer.OrdinalIgnoreCase),
        };
    }

    private void ConfigureBreakerForRule(HandlerId handlerId, CoalesceRule rule)
    {
        _circuitBreaker.ConfigureHandler(
            handlerId.Value,
            new HandlerCircuitBreakerOptions
            {
                MaxRunsPerHour = rule.MaxRunsPerHour,
                MaxRunsPerDay = rule.MaxRunsPerDay,
                ConsecutiveFailureThreshold = rule.AutoDisableAfterFailures,
                MaxSkippedHistory = _options.DefaultCircuitBreakerOptions.MaxSkippedHistory,
            });
    }

    private ValueTask RecordDecisionAsync(
        NoeEventEnvelope envelope,
        string? handlerId,
        HandlerVersionId? handlerVersionId,
        EventRouting routing,
        SkipReason skipReason,
        string? skipDetail,
        string? coalescedBucketKey,
        bool coalesced,
        bool raisesNeedsYou,
        int effectiveCausationDepth,
        EffectId? originEffectId,
        DateTimeOffset decidedAt,
        CancellationToken ct)
    {
        var record = new RoutingDecisionRecord(
            DecisionId: Guid.CreateVersion7().ToString("D"),
            EventId: envelope.EventId,
            EventType: envelope.EventType,
            ProjectId: envelope.ProjectId,
            HandlerId: handlerId,
            HandlerVersionId: handlerVersionId,
            Routing: routing,
            SkippedReason: skipReason,
            SkippedDetail: skipDetail,
            CoalescedBucketKey: coalescedBucketKey,
            Coalesced: coalesced,
            RaisesNeedsYou: raisesNeedsYou,
            CausationDepth: effectiveCausationDepth,
            OriginEffectId: originEffectId,
            DecidedAt: decidedAt);

        return _decisionStore.RecordAsync(record, ct);
    }

    private static string BuildCoalesceRuleKey(ProjectId? projectId, string eventFamily) =>
        projectId is { } pid
            ? $"{pid.Value}|{eventFamily}"
            : $"*|{eventFamily}";

    private static string BuildCoalesceFlushIdempotencyKey(string bucketKeyString, DateTimeOffset flushAt) =>
        $"coalesce-flush:{bucketKeyString}:{flushAt.ToUnixTimeMilliseconds()}";

    private static EffectId? TryParseEffectId(string? value) =>
        EffectId.TryParse(value, out var parsed) ? parsed : null;

    private static NoeEventEnvelope ReconstructEnvelope(CoalesceableEvent evt, DateTimeOffset fallbackOccurredAt)
    {
        var eventId = EventId.TryParse(evt.EventId, out var parsedEventId)
            ? parsedEventId
            : EventId.New();

        var projectId = ProjectId.TryParse(evt.BucketKey.ProjectId, out var parsedProjectId)
            ? parsedProjectId
            : ProjectId.New();

        return new NoeEventEnvelope(
            eventId,
            evt.EventType,
            projectId,
            new WorkspaceId("restored"),
            "coalescer-restored",
            fallbackOccurredAt,
            CorrelationId: null,
            CausationId: null,
            PayloadJson: evt.PayloadJson ?? "{}",
            Routing: EventRouting.React,
            OriginEffectId: null,
            CausationDepth: 0,
            IsTerminal: evt.IsTerminal);
    }

    private sealed class RegisteredSubscription(EventSubscription subscription, long generation)
    {
        public EventSubscription Subscription { get; } = subscription;

        public long Generation { get; } = generation;
    }

    private sealed class SubscriptionCoalescerState(
        string coalescerKey,
        string subscriptionId,
        long generation,
        string eventFamily,
        HandlerId handlerId,
        HandlerVersionId versionId,
        DeadlineBoundedCoalescer coalescer)
    {
        private volatile bool _retired;

        public Lock Sync { get; } = new();
        public string CoalescerKey { get; } = coalescerKey;
        public string SubscriptionId { get; } = subscriptionId;
        public long Generation { get; } = generation;
        public string EventFamily { get; } = eventFamily;
        public HandlerId HandlerId { get; } = handlerId;
        public HandlerVersionId VersionId { get; } = versionId;
        public DeadlineBoundedCoalescer Coalescer { get; } = coalescer;
        public bool IsRetired => _retired;
        public Dictionary<CoalescingBucketKey, string> ScheduledFlushKeys { get; } = [];
        public Dictionary<CoalescingBucketKey, string> BucketStorageKeys { get; } = [];
        public Dictionary<string, NoeEventEnvelope> EnvelopesByEventId { get; } = new(StringComparer.Ordinal);
        public List<CoalescedBatch> FailedDispatchBatches { get; } = [];

        public void MarkRetired() => _retired = true;
    }
}
