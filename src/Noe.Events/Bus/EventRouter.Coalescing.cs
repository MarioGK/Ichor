using System.Collections.Frozen;
using System.Globalization;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Coalescing;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

public sealed partial class EventRouter
{
    /// <summary>
    /// Restores open coalescing buckets persisted in <see cref="ICoalescingBucketStore"/> after a process restart,
    /// calling <see cref="DeadlineBoundedCoalescer.RestoreBucket"/> so hard <c>MaxFlushAt</c> deadlines are never lost,
    /// and re-arming one-shot delayed flush items in <see cref="Noe.Abstractions.Queues.INoeQueue"/>.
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
    /// Drains all coalescing buckets whose quiet window or hard <c>MaxFlushAt</c> deadline is due (plus any retired
    /// previous-generation buckets and previously failed dispatch batches), dispatches each flushed batch
    /// to <see cref="EventBusQueues.HandlerRuns"/>, and settles persisted buckets only after enqueue succeeds.
    /// </summary>
    public async ValueTask<IReadOnlyList<CoalescedBatch>> DrainDueBucketsAsync(CancellationToken ct = default)
    {
        var flushed = new List<CoalescedBatch>();
        var now = _timeProvider.GetUtcNow();

        foreach (var (key, state) in _coalescers)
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

        foreach (var (key, state) in _coalescers)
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
                         || state.Coalescer.IsTerminalEventType(envelope.EventType);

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
        foreach (var (key, state) in _coalescers)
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
        HashSet<ProjectId>? touchedProjects = null;
        lock (_subscriptionIndexLock)
        {
            foreach (var (subId, registered) in _subscriptions)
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
                _subscriptions[subId] = new RegisteredSubscription(sub, nextGeneration);
                (touchedProjects ??= []).Add(sub.ProjectId);

                foreach (var (key, state) in _coalescers)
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

            if (touchedProjects is not null)
            {
                foreach (var pid in touchedProjects)
                {
                    RebuildProjectIndexLocked(pid);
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

        foreach (var (key, state) in _coalescers)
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

    private static string BuildCoalesceFlushIdempotencyKey(string bucketKeyString, DateTimeOffset flushAt) =>
        $"coalesce-flush:{bucketKeyString}:{flushAt.ToUnixTimeMilliseconds()}";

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
