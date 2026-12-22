using System.Buffers;
using System.Collections.Concurrent;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Events.Filtering;
using Noe.Primitives;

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
public sealed partial class EventRouter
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

    private readonly Lock _subscriptionIndexLock = new();
    private readonly ConcurrentDictionary<string, RegisteredSubscription> _subscriptions = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<ProjectId, RegisteredSubscription[]> _subscriptionsByProject = new();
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
        lock (_subscriptionIndexLock)
        {
            ProjectId? previousProjectId = _subscriptions.TryGetValue(subscription.SubscriptionId, out var existing)
                ? existing.Subscription.ProjectId
                : null;
            _subscriptions[subscription.SubscriptionId] = new RegisteredSubscription(subscription, generation);
            RebuildProjectIndexLocked(subscription.ProjectId);
            if (previousProjectId is { } prev && prev != subscription.ProjectId)
            {
                RebuildProjectIndexLocked(prev);
            }
        }

        RetireCoalescersForSubscription(subscription.SubscriptionId, generation);
    }

    public bool UnregisterSubscription(string subscriptionId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(subscriptionId);
        bool removed;
        lock (_subscriptionIndexLock)
        {
            removed = _subscriptions.TryRemove(subscriptionId, out var existing);
            if (removed && existing is not null)
            {
                RebuildProjectIndexLocked(existing.Subscription.ProjectId);
            }
        }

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

        using var filterDoc = EventFilterAdapter.BuildEnvelopeFilterDocument(envelope);
        return await RouteAsync(envelope, filterDoc.RootElement, ct).ConfigureAwait(false);
    }

    internal async ValueTask<EventRoutingResult> RouteAsync(
        NoeEventEnvelope envelope,
        JsonElement filterRoot,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        EventTypeGuards.ValidateEventTypeNotCron(envelope.EventType);

        var now = _timeProvider.GetUtcNow();
        var payloadElement = filterRoot.GetProperty("payload");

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
        var matchedSubscriptions = GetMatchingSubscriptions(envelope, filterRoot);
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

    private FeedbackEvaluation EvaluateSelfFeedback(NoeEventEnvelope envelope, JsonElement payloadElement)
    {
        string? bodyWithMarker = null;
        if (envelope.OriginEffectId is null && EventFilterAdapter.MayContainEffectMarker(envelope.PayloadJson))
        {
            bodyWithMarker = EventFilterAdapter.ExtractEffectMarkerBodyText(payloadElement);
        }

        return _selfFeedbackSuppressor.Evaluate(new FeedbackCheckRequest(
            OriginEffectId: envelope.OriginEffectId?.Value,
            DeliveryFingerprint: envelope.CausationId,
            BodyText: bodyWithMarker,
            IncomingCausationDepth: envelope.CausationDepth));
    }

    private IReadOnlyList<RegisteredSubscription> GetMatchingSubscriptions(NoeEventEnvelope envelope, JsonElement filterDocument)
    {
        if (!_subscriptionsByProject.TryGetValue(envelope.ProjectId, out var projectSubs) || projectSubs.Length == 0)
        {
            return Array.Empty<RegisteredSubscription>();
        }

        if (projectSubs.Length == 1)
        {
            var only = projectSubs[0];
            return MatchesAnyEventType(only.Subscription.EventTypes, envelope.EventType)
                   && _filterEngine.Matches(only.Subscription.SubscriptionId, filterDocument)
                ? projectSubs
                : Array.Empty<RegisteredSubscription>();
        }

        List<RegisteredSubscription>? candidates = null;
        for (var i = 0; i < projectSubs.Length; i++)
        {
            var registered = projectSubs[i];
            if (MatchesAnyEventType(registered.Subscription.EventTypes, envelope.EventType))
            {
                candidates ??= new List<RegisteredSubscription>(projectSubs.Length);
                candidates.Add(registered);
            }
        }

        if (candidates is null || candidates.Count == 0)
        {
            return Array.Empty<RegisteredSubscription>();
        }

        if (candidates.Count == 1)
        {
            return _filterEngine.Matches(candidates[0].Subscription.SubscriptionId, filterDocument)
                ? candidates
                : Array.Empty<RegisteredSubscription>();
        }

        var count = candidates.Count;
        var rentedIds = ArrayPool<string>.Shared.Rent(count);
        bool[]? rentedResults = null;
        var results = count <= 64
            ? stackalloc bool[count]
            : (rentedResults = ArrayPool<bool>.Shared.Rent(count)).AsSpan(0, count);
        try
        {
            for (var i = 0; i < count; i++)
            {
                rentedIds[i] = candidates[i].Subscription.SubscriptionId;
            }

            _filterEngine.EvaluateSubset(in filterDocument, rentedIds.AsSpan(0, count), results);

            List<RegisteredSubscription>? matched = null;
            for (var i = 0; i < count; i++)
            {
                if (results[i])
                {
                    matched ??= new List<RegisteredSubscription>(count);
                    matched.Add(candidates[i]);
                }
            }

            return matched ?? (IReadOnlyList<RegisteredSubscription>)Array.Empty<RegisteredSubscription>();
        }
        finally
        {
            Array.Clear(rentedIds, 0, count);
            ArrayPool<string>.Shared.Return(rentedIds);
            if (rentedResults is not null)
            {
                ArrayPool<bool>.Shared.Return(rentedResults);
            }
        }
    }

    private void RebuildProjectIndexLocked(ProjectId projectId)
    {
        List<RegisteredSubscription>? list = null;
        foreach (var (_, registered) in _subscriptions)
        {
            var sub = registered.Subscription;
            if (sub.Enabled && sub.ProjectId == projectId)
            {
                list ??= [];
                list.Add(registered);
            }
        }

        if (list is null || list.Count == 0)
        {
            _subscriptionsByProject.TryRemove(projectId, out _);
            return;
        }

        list.Sort(static (a, b) => string.CompareOrdinal(a.Subscription.SubscriptionId, b.Subscription.SubscriptionId));
        _subscriptionsByProject[projectId] = [.. list];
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

    private static string BuildCoalesceRuleKey(ProjectId? projectId, string eventFamily) =>
        projectId is { } pid
            ? $"{pid.Value}|{eventFamily}"
            : $"*|{eventFamily}";

    private sealed class RegisteredSubscription(EventSubscription subscription, long generation)
    {
        public EventSubscription Subscription { get; } = subscription;

        public long Generation { get; } = generation;
    }
}
