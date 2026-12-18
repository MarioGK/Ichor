using System.Collections.Concurrent;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Filtering;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

/// <summary>
/// Manages persistent one-shot <see cref="WaitForSpec"/> subscriptions (§16.5, §5.6).
/// Schedules each timeout as a one-shot delayed queue item (<c>visible_at_ms = ExpiresAt</c>) in <see cref="INoeQueue"/>
/// (zero polling), wakes the waiting <c>handler_runs</c> <c>resume</c> lane when a matching event arrives,
/// and cancels the timeout item by idempotency key.
/// </summary>
public sealed class WaitForRegistry
{
    public const string ResumeLaneName = "resume";
    public const string TimeoutLaneName = "wait_timeout";

    private readonly INoeQueue _queue;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<string, ActiveWaitEntry> _waits = new(StringComparer.Ordinal);

    public WaitForRegistry(INoeQueue queue, TimeProvider? timeProvider = null)
    {
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public int ActiveWaitCount => _waits.Values.Count(static w => w.Status == WaitSubscriptionStatus.Waiting);

    public static string BuildWaitLookupKey(HandlerRunId handlerRunId, string waitKey)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(waitKey);
        return $"{handlerRunId.Value}:{waitKey}";
    }

    public static string BuildTimeoutIdempotencyKey(HandlerRunId handlerRunId, string waitKey) =>
        $"wait-timeout:{BuildWaitLookupKey(handlerRunId, waitKey)}";

    public static string BuildResumeIdempotencyKey(HandlerRunId handlerRunId, string waitKey) =>
        $"wait-resume:{BuildWaitLookupKey(handlerRunId, waitKey)}";

    /// <summary>
    /// Registers a one-shot <see cref="WaitForSpec"/> for <paramref name="handlerRunId"/>, pre-compiles its
    /// JSON-Pointer filters, and schedules a one-shot timeout deadline in <see cref="INoeQueue"/> (<c>visible_at_ms</c>).
    /// Rejects recurring cron/schedule event types and invalid filters.
    /// </summary>
    public async ValueTask<WaitRegistration> RegisterWaitAsync(
        HandlerRunId handlerRunId,
        ProjectId projectId,
        WaitForSpec spec,
        CancellationToken ct = default)
    {
        EventTypeGuards.ValidateWaitForNotCron(spec);

        var now = _timeProvider.GetUtcNow();
        var expiresAt = spec.ExpiresAt != default
            ? spec.ExpiresAt
            : now + spec.Timeout;

        var lookupKey = BuildWaitLookupKey(handlerRunId, spec.WaitKey);
        var waitId = Guid.CreateVersion7().ToString("D");
        var scalarRules = EventFilterAdapter.ToScalarRules(spec.Filters);
        var compiledFilters = JsonPointerFilterEngine.Compile($"wait:{lookupKey}", scalarRules);

        var timeoutIdemKey = BuildTimeoutIdempotencyKey(handlerRunId, spec.WaitKey);
        var resumeIdemKey = BuildResumeIdempotencyKey(handlerRunId, spec.WaitKey);

        var entry = new ActiveWaitEntry(
            waitId,
            lookupKey,
            handlerRunId,
            projectId,
            spec with { ExpiresAt = expiresAt },
            compiledFilters,
            timeoutIdemKey,
            resumeIdemKey,
            now);

        if (!_waits.TryAdd(lookupKey, entry))
        {
            var existing = _waits[lookupKey];
            lock (existing.Sync)
            {
                if (existing.Status == WaitSubscriptionStatus.Waiting)
                {
                    return existing.ToRegistrationLocked();
                }
            }

            _waits[lookupKey] = entry;
        }

        var timeoutPayload = new WaitTimeoutPayload(
            Lane: TimeoutLaneName,
            HandlerRunId: handlerRunId,
            ProjectId: projectId,
            WaitKey: spec.WaitKey,
            EventType: spec.EventType,
            ExpiresAt: expiresAt,
            StepKey: spec.StepKey,
            ItemKey: spec.ItemKey);

        await _queue.EnqueueAsync(
            EventBusQueues.HandlerRuns,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(timeoutPayload, NoeJsonConventions.Options),
                Lane = QueueLane.Housekeeping,
                OrderingKey = $"wait:{lookupKey}",
                IdempotencyKey = timeoutIdemKey,
                NotBefore = expiresAt,
            },
            ct).ConfigureAwait(false);

        lock (entry.Sync)
        {
            return entry.ToRegistrationLocked();
        }
    }

    /// <summary>
    /// Evaluates an incoming event against all active waiting registrations for its project.
    /// Any matching wait is atomically resolved once, its timeout queue item is cancelled by idempotency key,
    /// and a <c>resume</c> item is immediately enqueued to <see cref="EventBusQueues.HandlerRuns"/>.
    /// </summary>
    public async ValueTask<IReadOnlyList<WaitResolutionResult>> TryResolveMatchingWaitsAsync(
        NoeEventEnvelope envelope,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);

        if (_waits.IsEmpty)
        {
            return Array.Empty<WaitResolutionResult>();
        }

        List<ActiveWaitEntry>? candidates = null;
        foreach (var entry in _waits.Values)
        {
            if (entry.Status == WaitSubscriptionStatus.Waiting
                && entry.ProjectId == envelope.ProjectId
                && EventTypeGuards.MatchesEventTypePattern(entry.Spec.EventType, envelope.EventType))
            {
                candidates ??= [];
                candidates.Add(entry);
            }
        }

        if (candidates is null || candidates.Count == 0)
        {
            return Array.Empty<WaitResolutionResult>();
        }

        candidates.Sort(static (a, b) => string.CompareOrdinal(a.LookupKey, b.LookupKey));

        using var filterDoc = EventFilterAdapter.BuildEnvelopeFilterDocument(envelope);
        var now = _timeProvider.GetUtcNow();
        List<WaitResolutionResult>? resolved = null;

        foreach (var candidate in candidates)
        {
            if (!candidate.CompiledFilters.Matches(filterDoc.RootElement))
            {
                continue;
            }

            WaitRegistration registration;
            lock (candidate.Sync)
            {
                if (candidate.Status != WaitSubscriptionStatus.Waiting)
                {
                    continue;
                }

                candidate.Status = WaitSubscriptionStatus.Matched;
                candidate.ResolvedAt = now;
                candidate.MatchedEventId = envelope.EventId;
                registration = candidate.ToRegistrationLocked();
            }

            var cancelled = await _queue.CancelByKeyAsync(
                EventBusQueues.HandlerRuns,
                candidate.TimeoutIdempotencyKey,
                ct).ConfigureAwait(false);

            var resumeEnqueued = await EnqueueResumeAsync(
                candidate,
                matchedEvent: envelope,
                timedOut: false,
                resolvedAt: now,
                ct).ConfigureAwait(false);

            resolved ??= [];
            resolved.Add(new WaitResolutionResult(
                registration,
                TimedOut: false,
                TimeoutItemCancelled: cancelled,
                ResumeEnqueued: resumeEnqueued));
        }

        return resolved is null ? Array.Empty<WaitResolutionResult>() : resolved;
    }

    /// <summary>
    /// Fires a one-shot timeout for the specified wait if it has not already been matched or cancelled,
    /// waking the waiting <c>handler_runs</c> <c>resume</c> lane with <c>TimedOut = true</c>.
    /// </summary>
    public async ValueTask<WaitResolutionResult?> HandleTimeoutAsync(
        HandlerRunId handlerRunId,
        string waitKey,
        CancellationToken ct = default)
    {
        var lookupKey = BuildWaitLookupKey(handlerRunId, waitKey);
        if (!_waits.TryGetValue(lookupKey, out var entry))
        {
            return null;
        }

        var now = _timeProvider.GetUtcNow();
        WaitRegistration registration;
        lock (entry.Sync)
        {
            if (entry.Status != WaitSubscriptionStatus.Waiting)
            {
                return null;
            }

            entry.Status = WaitSubscriptionStatus.TimedOut;
            entry.ResolvedAt = now;
            registration = entry.ToRegistrationLocked();
        }

        var resumeEnqueued = await EnqueueResumeAsync(
            entry,
            matchedEvent: null,
            timedOut: true,
            resolvedAt: now,
            ct).ConfigureAwait(false);

        return new WaitResolutionResult(
            registration,
            TimedOut: true,
            TimeoutItemCancelled: false,
            ResumeEnqueued: resumeEnqueued);
    }

    /// <summary>
    /// Handles a dequeued timeout lease from <see cref="EventBusQueues.HandlerRuns"/> (<see cref="QueueLane.Housekeeping"/>),
    /// transitions the wait to <see cref="WaitSubscriptionStatus.TimedOut"/> if still waiting, enqueues the resume item,
    /// and acknowledges the timeout lease.
    /// </summary>
    public async ValueTask<WaitResolutionResult?> HandleTimeoutLeaseAsync(
        QueueLease lease,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(lease);

        var timeoutPayload = JsonSerializer.Deserialize<WaitTimeoutPayload>(
            lease.PayloadJson,
            NoeJsonConventions.Options);

        WaitResolutionResult? result = null;
        if (timeoutPayload is not null && string.Equals(timeoutPayload.Lane, TimeoutLaneName, StringComparison.Ordinal))
        {
            result = await HandleTimeoutAsync(timeoutPayload.HandlerRunId, timeoutPayload.WaitKey, ct)
                .ConfigureAwait(false);
        }

        await _queue.AckAsync(lease, ct).ConfigureAwait(false);
        return result;
    }

    /// <summary>
    /// Cancels an active wait subscription and cancels its scheduled timeout item in <see cref="INoeQueue"/>.
    /// </summary>
    public async ValueTask<bool> CancelWaitAsync(
        HandlerRunId handlerRunId,
        string waitKey,
        CancellationToken ct = default)
    {
        var lookupKey = BuildWaitLookupKey(handlerRunId, waitKey);
        if (!_waits.TryGetValue(lookupKey, out var entry))
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        lock (entry.Sync)
        {
            if (entry.Status != WaitSubscriptionStatus.Waiting)
            {
                return false;
            }

            entry.Status = WaitSubscriptionStatus.Cancelled;
            entry.ResolvedAt = now;
        }

        await _queue.CancelByKeyAsync(EventBusQueues.HandlerRuns, entry.TimeoutIdempotencyKey, ct)
            .ConfigureAwait(false);
        return true;
    }

    public WaitRegistration? GetRegistration(HandlerRunId handlerRunId, string waitKey)
    {
        var lookupKey = BuildWaitLookupKey(handlerRunId, waitKey);
        if (!_waits.TryGetValue(lookupKey, out var entry))
        {
            return null;
        }

        lock (entry.Sync)
        {
            return entry.ToRegistrationLocked();
        }
    }

    public IReadOnlyList<WaitRegistration> ListRegistrations(ProjectId? projectId = null)
    {
        var list = new List<WaitRegistration>();
        foreach (var entry in _waits.Values)
        {
            if (projectId is { } pid && entry.ProjectId != pid)
            {
                continue;
            }

            lock (entry.Sync)
            {
                list.Add(entry.ToRegistrationLocked());
            }
        }

        list.Sort(static (a, b) => a.RegisteredAt.CompareTo(b.RegisteredAt));
        return list;
    }

    private async ValueTask<bool> EnqueueResumeAsync(
        ActiveWaitEntry entry,
        NoeEventEnvelope? matchedEvent,
        bool timedOut,
        DateTimeOffset resolvedAt,
        CancellationToken ct)
    {
        var resumePayload = new WaitResumePayload(
            Lane: ResumeLaneName,
            HandlerRunId: entry.HandlerRunId,
            ProjectId: entry.ProjectId,
            WaitKey: entry.Spec.WaitKey,
            MatchedEventId: matchedEvent?.EventId,
            MatchedEvent: matchedEvent,
            TimedOut: timedOut,
            ResolvedAt: resolvedAt,
            StepKey: entry.Spec.StepKey,
            ItemKey: entry.Spec.ItemKey);

        var enqueueResult = await _queue.EnqueueAsync(
            EventBusQueues.HandlerRuns,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(resumePayload, NoeJsonConventions.Options),
                Lane = QueueLane.Control,
                Priority = 10,
                OrderingKey = $"handler_run:{entry.HandlerRunId.Value}",
                IdempotencyKey = entry.ResumeIdempotencyKey,
                CorrelationId = matchedEvent?.CorrelationId,
            },
            ct).ConfigureAwait(false);

        return enqueueResult.Status is EnqueueStatus.Enqueued or EnqueueStatus.Deduplicated;
    }

    private sealed class ActiveWaitEntry(
        string waitId,
        string lookupKey,
        HandlerRunId handlerRunId,
        ProjectId projectId,
        WaitForSpec spec,
        CompiledFilterSet compiledFilters,
        string timeoutIdempotencyKey,
        string resumeIdempotencyKey,
        DateTimeOffset registeredAt)
    {
        public Lock Sync { get; } = new();
        public string WaitId { get; } = waitId;
        public string LookupKey { get; } = lookupKey;
        public HandlerRunId HandlerRunId { get; } = handlerRunId;
        public ProjectId ProjectId { get; } = projectId;
        public WaitForSpec Spec { get; } = spec;
        public CompiledFilterSet CompiledFilters { get; } = compiledFilters;
        public string TimeoutIdempotencyKey { get; } = timeoutIdempotencyKey;
        public string ResumeIdempotencyKey { get; } = resumeIdempotencyKey;
        public DateTimeOffset RegisteredAt { get; } = registeredAt;
        public WaitSubscriptionStatus Status { get; set; } = WaitSubscriptionStatus.Waiting;
        public DateTimeOffset? ResolvedAt { get; set; }
        public EventId? MatchedEventId { get; set; }

        public WaitRegistration ToRegistrationLocked() =>
            new(
                WaitId,
                HandlerRunId,
                ProjectId,
                Spec,
                TimeoutIdempotencyKey,
                ResumeIdempotencyKey,
                Status,
                RegisteredAt,
                ResolvedAt,
                MatchedEventId);
    }
}
