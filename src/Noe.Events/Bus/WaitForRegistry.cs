using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Execution;
using Noe.Events.Filtering;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

/// <summary>
/// Manages persistent one-shot <see cref="WaitForSpec"/> subscriptions (§16.5, §5.6).
/// Schedules each timeout as a one-shot delayed queue item (<c>visible_at_ms = ExpiresAt</c>) on its own
/// <see cref="EventBusQueues.WaitTimeouts"/> queue (zero polling; never shared with the durable executor's
/// <c>handler_runs</c> deadline items, so neither consumer acknowledges the other's items, RNEW4-M16), optionally persists subscriptions via <see cref="IWaitSubscriptionStore"/> for restart recovery
/// (RMERGE-H10), enforces atomic deadline checks (RMERGE-M5), wakes the waiting run through a <c>resume</c> item on its
/// own <see cref="EventBusQueues.WaitResumes"/> queue (never the executor's <c>handler_runs</c> lanes) when a matching
/// event arrives or the deadline elapses, and cancels the timeout item by idempotency key. A matched event that carries
/// secret-bearing data is never written to <c>wait_subscriptions.result_json</c> (<see cref="WaitResultGuard"/>).
/// </summary>
public sealed class WaitForRegistry
{
    public const string ResumeLaneName = "resume";
    public const string TimeoutLaneName = "wait_timeout";

    /// <summary>
    /// The <see cref="WaitSubscription.HandlerId"/> of every subscription this registry persists. The durable executor
    /// shares the <c>wait_subscriptions</c> table (its own rows carry the handler's id and a <c>wait:</c> key), so
    /// restore and hydration only ever adopt rows with this owner: the bus never re-arms, matches or resolves an
    /// executor wait (FX-EVSEC3 L2).
    /// </summary>
    public const string OwnerHandlerId = "wait-registry";

    private const string TimedOutResultJson = """{"timedOut":true}""";
    private const string CancelledResultJson = """{"cancelled":true}""";

    private readonly INoeQueue _queue;
    private readonly TimeProvider _timeProvider;
    private readonly IWaitSubscriptionStore? _waitStore;
    private readonly ConcurrentDictionary<string, ActiveWaitEntry> _waits = new(StringComparer.Ordinal);

    public WaitForRegistry(
        INoeQueue queue,
        TimeProvider? timeProvider = null,
        IWaitSubscriptionStore? waitStore = null)
    {
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _timeProvider = timeProvider ?? TimeProvider.System;
        _waitStore = waitStore;
    }

    public IWaitSubscriptionStore? WaitStore => _waitStore;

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
    /// JSON-Pointer filters, persists it to <see cref="IWaitSubscriptionStore"/> when configured, and schedules
    /// a one-shot timeout deadline in <see cref="INoeQueue"/> (<c>visible_at_ms</c>).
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
        var effectiveSpec = spec with { ExpiresAt = expiresAt };

        var lookupKey = BuildWaitLookupKey(handlerRunId, spec.WaitKey);
        var waitId = Guid.CreateVersion7().ToString("D");
        var scalarRules = EventFilterAdapter.ToScalarRules(spec.Filters);
        var compiledFilters = JsonPointerFilterEngine.Compile($"wait:{lookupKey}", scalarRules);

        var timeoutIdemKey = BuildTimeoutIdempotencyKey(handlerRunId, spec.WaitKey);
        var resumeIdemKey = BuildResumeIdempotencyKey(handlerRunId, spec.WaitKey);

        ActiveWaitEntry entry;
        if (_waitStore is not null)
        {
            var persisted = await _waitStore.AddAsync(
                BuildPersistedSubscription(waitId, lookupKey, handlerRunId, projectId, effectiveSpec, now),
                ct).ConfigureAwait(false);
            entry = FromPersisted(persisted);
            _waits[lookupKey] = entry;

            lock (entry.Sync)
            {
                if (entry.Status != WaitSubscriptionStatus.Waiting)
                {
                    return entry.ToRegistrationLocked();
                }
            }
        }
        else
        {
            entry = new ActiveWaitEntry(
                waitId,
                lookupKey,
                handlerRunId,
                projectId,
                effectiveSpec,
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
        }

        await ScheduleTimeoutItemAsync(entry, ct).ConfigureAwait(false);

        lock (entry.Sync)
        {
            return entry.ToRegistrationLocked();
        }
    }

    /// <summary>
    /// Restores active waiting subscriptions from <see cref="IWaitSubscriptionStore"/> after a process restart
    /// and idempotently re-arms their one-shot timeout items in <see cref="INoeQueue"/> (RMERGE-H10).
    /// </summary>
    public async ValueTask<int> RestorePersistedWaitsAsync(CancellationToken ct = default)
    {
        if (_waitStore is null)
        {
            return 0;
        }

        var waiting = await _waitStore.ListByStateAsync(WaitSubscriptionState.Waiting, ct).ConfigureAwait(false);
        var restored = 0;

        foreach (var persisted in waiting)
        {
            if (!IsOwned(persisted))
            {
                continue;
            }

            var entry = _waits.GetOrAdd(persisted.WaitKey, _ => FromPersisted(persisted));
            await ScheduleTimeoutItemAsync(entry, ct).ConfigureAwait(false);
            restored++;
        }

        return restored;
    }

    /// <summary>
    /// Evaluates an incoming event against all active waiting registrations for its project (hydrating from durable
    /// storage when configured). Any matching wait is atomically checked against <c>now &lt; ExpiresAt</c> inside the
    /// same lock/transition (RMERGE-M5): live waits resolve as <see cref="WaitSubscriptionStatus.Matched"/>, while
    /// expired waits resolve consistently as <see cref="WaitSubscriptionStatus.TimedOut"/>.
    /// </summary>
    public ValueTask<IReadOnlyList<WaitResolutionResult>> TryResolveMatchingWaitsAsync(
        NoeEventEnvelope envelope,
        CancellationToken ct = default) =>
        TryResolveMatchingWaitsAsync(envelope, prebuiltFilterRoot: null, serializedEnvelopeJson: null, ct);

    internal async ValueTask<IReadOnlyList<WaitResolutionResult>> TryResolveMatchingWaitsAsync(
        NoeEventEnvelope envelope,
        JsonElement? prebuiltFilterRoot,
        string? serializedEnvelopeJson,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(envelope);

        await HydrateAllWaitingFromStoreAsync(ct).ConfigureAwait(false);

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

        using var ownedFilterDoc = prebuiltFilterRoot.HasValue ? null : EventFilterAdapter.BuildEnvelopeFilterDocument(envelope);
        var filterRoot = prebuiltFilterRoot ?? ownedFilterDoc!.RootElement;
        var envelopeJson = serializedEnvelopeJson;
        bool? envelopeSecretBearing = null;
        List<WaitResolutionResult>? resolved = null;

        foreach (var candidate in candidates)
        {
            if (!candidate.CompiledFilters.Matches(filterRoot))
            {
                continue;
            }

            DateTimeOffset resolvedAt;
            bool expired;
            WaitRegistration? registration = null;

            lock (candidate.Sync)
            {
                if (candidate.Status != WaitSubscriptionStatus.Waiting || candidate.Resolving)
                {
                    continue;
                }

                // Evaluate deadline atomically inside the same lock that transitions the wait (RMERGE-M5).
                resolvedAt = _timeProvider.GetUtcNow();
                expired = !(resolvedAt < candidate.Spec.ExpiresAt);

                if (_waitStore is null)
                {
                    candidate.Status = expired ? WaitSubscriptionStatus.TimedOut : WaitSubscriptionStatus.Matched;
                    candidate.ResolvedAt = resolvedAt;
                    candidate.MatchedEventId = expired ? null : envelope.EventId;
                    registration = candidate.ToRegistrationLocked();
                }
                else
                {
                    candidate.Resolving = true;
                }
            }

            // The envelope carries its payload as an embedded JSON string: check both documents once (WaitResultGuard).
            var rejected = false;
            if (!expired)
            {
                envelopeJson ??= JsonSerializer.Serialize(envelope, NoeJsonConventions.Options);
                envelopeSecretBearing ??= IsSecretBearing(envelopeJson, envelope.PayloadJson);
                rejected = envelopeSecretBearing.Value;
            }

            if (_waitStore is not null)
            {
                var targetState = expired ? WaitSubscriptionState.TimedOut : WaitSubscriptionState.Matched;
                var resultJson = expired
                    ? TimedOutResultJson
                    : rejected ? WaitResultGuard.RedactedResult : envelopeJson!;
                var matchedEventId = expired ? null : envelope.EventId.Value;

                bool won;
                try
                {
                    won = await _waitStore.TryResolveAsync(
                        candidate.WaitId,
                        targetState,
                        resultJson,
                        matchedEventId,
                        resolvedAt.ToUnixTimeMilliseconds(),
                        ct).ConfigureAwait(false);
                }
                catch
                {
                    lock (candidate.Sync)
                    {
                        candidate.Resolving = false;
                    }

                    throw;
                }

                if (!won)
                {
                    await RefreshFromStoreAsync(candidate, ct).ConfigureAwait(false);
                    continue;
                }

                lock (candidate.Sync)
                {
                    candidate.Status = expired ? WaitSubscriptionStatus.TimedOut : WaitSubscriptionStatus.Matched;
                    candidate.ResolvedAt = resolvedAt;
                    candidate.MatchedEventId = expired ? null : envelope.EventId;
                    candidate.Resolving = false;
                    registration = candidate.ToRegistrationLocked();
                }
            }

            var cancelled = await _queue.CancelByKeyAsync(
                EventBusQueues.WaitTimeouts,
                candidate.TimeoutIdempotencyKey,
                ct).ConfigureAwait(false);

            var resumeEnqueued = await EnqueueResumeAsync(
                candidate,
                matchedEvent: expired ? null : envelope,
                timedOut: expired,
                resolvedAt: resolvedAt,
                ct,
                resultRejected: rejected).ConfigureAwait(false);

            resolved ??= [];
            resolved.Add(new WaitResolutionResult(
                registration!,
                TimedOut: expired,
                TimeoutItemCancelled: cancelled,
                ResumeEnqueued: resumeEnqueued,
                ResultRejected: rejected));
        }

        return resolved is null ? Array.Empty<WaitResolutionResult>() : resolved;
    }

    /// <summary>
    /// Fires a one-shot timeout for the specified wait if it has reached its deadline and has not already been matched
    /// or cancelled, loading from <see cref="IWaitSubscriptionStore"/> across restarts when absent from memory
    /// (RMERGE-H10) and rejecting premature timeout delivery when <c>now &lt; ExpiresAt</c> (RMERGE-M5).
    /// </summary>
    public async ValueTask<WaitResolutionResult?> HandleTimeoutAsync(
        HandlerRunId handlerRunId,
        string waitKey,
        CancellationToken ct = default)
    {
        var lookupKey = BuildWaitLookupKey(handlerRunId, waitKey);
        var entry = await HydrateFromStoreAsync(lookupKey, ct).ConfigureAwait(false);
        if (entry is null)
        {
            return null;
        }

        DateTimeOffset now;
        WaitRegistration? registration = null;

        lock (entry.Sync)
        {
            if (entry.Status != WaitSubscriptionStatus.Waiting || entry.Resolving)
            {
                return null;
            }

            now = _timeProvider.GetUtcNow();
            if (now < entry.Spec.ExpiresAt)
            {
                // Reject premature timeout delivery (RMERGE-M5).
                return null;
            }

            if (_waitStore is null)
            {
                entry.Status = WaitSubscriptionStatus.TimedOut;
                entry.ResolvedAt = now;
                registration = entry.ToRegistrationLocked();
            }
            else
            {
                entry.Resolving = true;
            }
        }

        if (_waitStore is not null)
        {
            bool won;
            try
            {
                won = await _waitStore.TryResolveAsync(
                    entry.WaitId,
                    WaitSubscriptionState.TimedOut,
                    TimedOutResultJson,
                    matchedEventId: null,
                    now.ToUnixTimeMilliseconds(),
                    ct).ConfigureAwait(false);
            }
            catch
            {
                lock (entry.Sync)
                {
                    entry.Resolving = false;
                }

                throw;
            }

            if (!won)
            {
                await RefreshFromStoreAsync(entry, ct).ConfigureAwait(false);
                return null;
            }

            lock (entry.Sync)
            {
                entry.Status = WaitSubscriptionStatus.TimedOut;
                entry.ResolvedAt = now;
                entry.Resolving = false;
                registration = entry.ToRegistrationLocked();
            }
        }

        var resumeEnqueued = await EnqueueResumeAsync(
            entry,
            matchedEvent: null,
            timedOut: true,
            resolvedAt: now,
            ct).ConfigureAwait(false);

        return new WaitResolutionResult(
            registration!,
            TimedOut: true,
            TimeoutItemCancelled: false,
            ResumeEnqueued: resumeEnqueued);
    }

    /// <summary>
    /// Handles a dequeued timeout lease from <see cref="EventBusQueues.WaitTimeouts"/> (<see cref="QueueLane.Housekeeping"/>),
    /// rejects premature deliveries without acknowledging them (RMERGE-M5), loads surviving waits from durable storage
    /// across restarts (RMERGE-H10), transitions the wait to <see cref="WaitSubscriptionStatus.TimedOut"/> if still waiting,
    /// enqueues the resume item, and acknowledges the timeout lease.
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
            var now = _timeProvider.GetUtcNow();
            if (now < timeoutPayload.ExpiresAt)
            {
                await _queue.NackAsync(
                    lease,
                    new QueueFailure(
                        "Premature wait timeout delivery before ExpiresAt.",
                        "PrematureTimeout",
                        RetryAfter: timeoutPayload.ExpiresAt - now),
                    ct).ConfigureAwait(false);
                return null;
            }

            var lookupKey = BuildWaitLookupKey(timeoutPayload.HandlerRunId, timeoutPayload.WaitKey);
            var hydrated = await HydrateFromStoreAsync(lookupKey, ct).ConfigureAwait(false);
            if (hydrated is not null)
            {
                DateTimeOffset? prematureUntil = null;
                lock (hydrated.Sync)
                {
                    if (hydrated.Status == WaitSubscriptionStatus.Waiting && now < hydrated.Spec.ExpiresAt)
                    {
                        prematureUntil = hydrated.Spec.ExpiresAt;
                    }
                }

                if (prematureUntil is { } deadline)
                {
                    await _queue.NackAsync(
                        lease,
                        new QueueFailure(
                            "Premature wait timeout delivery before persisted ExpiresAt.",
                            "PrematureTimeout",
                            RetryAfter: deadline - now),
                        ct).ConfigureAwait(false);
                    return null;
                }
            }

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
        var entry = await HydrateFromStoreAsync(lookupKey, ct).ConfigureAwait(false);
        if (entry is null)
        {
            return false;
        }

        DateTimeOffset now;
        lock (entry.Sync)
        {
            if (entry.Status != WaitSubscriptionStatus.Waiting || entry.Resolving)
            {
                return false;
            }

            now = _timeProvider.GetUtcNow();
            if (_waitStore is null)
            {
                entry.Status = WaitSubscriptionStatus.Cancelled;
                entry.ResolvedAt = now;
            }
            else
            {
                entry.Resolving = true;
            }
        }

        if (_waitStore is not null)
        {
            bool won;
            try
            {
                won = await _waitStore.TryResolveAsync(
                    entry.WaitId,
                    WaitSubscriptionState.Cancelled,
                    CancelledResultJson,
                    matchedEventId: null,
                    now.ToUnixTimeMilliseconds(),
                    ct).ConfigureAwait(false);
            }
            catch
            {
                lock (entry.Sync)
                {
                    entry.Resolving = false;
                }

                throw;
            }

            if (!won)
            {
                await RefreshFromStoreAsync(entry, ct).ConfigureAwait(false);
                return false;
            }

            lock (entry.Sync)
            {
                entry.Status = WaitSubscriptionStatus.Cancelled;
                entry.ResolvedAt = now;
                entry.Resolving = false;
            }
        }

        await _queue.CancelByKeyAsync(EventBusQueues.WaitTimeouts, entry.TimeoutIdempotencyKey, ct)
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

    public async ValueTask<WaitRegistration?> GetRegistrationAsync(
        HandlerRunId handlerRunId,
        string waitKey,
        CancellationToken ct = default)
    {
        var lookupKey = BuildWaitLookupKey(handlerRunId, waitKey);
        var entry = await HydrateFromStoreAsync(lookupKey, ct).ConfigureAwait(false);
        if (entry is null)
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

    private ValueTask<EnqueueResult> ScheduleTimeoutItemAsync(ActiveWaitEntry entry, CancellationToken ct)
    {
        var timeoutPayload = new WaitTimeoutPayload(
            Lane: TimeoutLaneName,
            HandlerRunId: entry.HandlerRunId,
            ProjectId: entry.ProjectId,
            WaitKey: entry.Spec.WaitKey,
            EventType: entry.Spec.EventType,
            ExpiresAt: entry.Spec.ExpiresAt,
            StepKey: entry.Spec.StepKey,
            ItemKey: entry.Spec.ItemKey);

        return _queue.EnqueueAsync(
            EventBusQueues.WaitTimeouts,
            new EnqueueRequest
            {
                PayloadJson = JsonSerializer.Serialize(timeoutPayload, NoeJsonConventions.Options),
                Lane = QueueLane.Housekeeping,
                OrderingKey = $"wait:{entry.LookupKey}",
                IdempotencyKey = entry.TimeoutIdempotencyKey,
                NotBefore = entry.Spec.ExpiresAt,
            },
            ct);
    }

    private async ValueTask<ActiveWaitEntry?> HydrateFromStoreAsync(string lookupKey, CancellationToken ct)
    {
        if (_waits.TryGetValue(lookupKey, out var cached))
        {
            return cached;
        }

        if (_waitStore is null)
        {
            return null;
        }

        var persisted = await _waitStore.GetByKeyAsync(lookupKey, ct).ConfigureAwait(false);
        if (persisted is null || !IsOwned(persisted))
        {
            return null;
        }

        return _waits.GetOrAdd(lookupKey, _ => FromPersisted(persisted));
    }

    private async ValueTask HydrateAllWaitingFromStoreAsync(CancellationToken ct)
    {
        if (_waitStore is null)
        {
            return;
        }

        var waiting = await _waitStore.ListByStateAsync(WaitSubscriptionState.Waiting, ct).ConfigureAwait(false);
        foreach (var persisted in waiting)
        {
            if (IsOwned(persisted))
            {
                _waits.TryAdd(persisted.WaitKey, FromPersisted(persisted));
            }
        }
    }

    private static bool IsOwned(WaitSubscription persisted) =>
        string.Equals(persisted.HandlerId.Value, OwnerHandlerId, StringComparison.Ordinal);

    private async ValueTask RefreshFromStoreAsync(ActiveWaitEntry entry, CancellationToken ct)
    {
        WaitSubscription? latest = null;
        if (_waitStore is not null)
        {
            latest = await _waitStore.GetAsync(entry.WaitId, ct).ConfigureAwait(false);
        }

        lock (entry.Sync)
        {
            if (latest is not null)
            {
                entry.Status = MapStatus(latest.State);
                entry.ResolvedAt = latest.ResolvedAtMs is { } ms
                    ? DateTimeOffset.FromUnixTimeMilliseconds(ms)
                    : null;
                entry.MatchedEventId = latest.MatchedEventId is { } id
                    ? new EventId(id)
                    : null;
            }

            entry.Resolving = false;
        }
    }

    private static WaitSubscription BuildPersistedSubscription(
        string waitId,
        string lookupKey,
        HandlerRunId handlerRunId,
        ProjectId projectId,
        WaitForSpec spec,
        DateTimeOffset now)
    {
        JsonObject? predicate = null;
        if (spec.Filters is { Count: > 0 })
        {
            predicate = [];
            foreach (var filter in spec.Filters)
            {
                predicate[filter.Pointer] = JsonNode.Parse(filter.ExpectedJson);
            }
        }

        var stepKey = spec.StepKey ?? spec.WaitKey;
        var timeoutSeconds = Math.Max(1L, (long)Math.Ceiling(Math.Max(0, (spec.ExpiresAt - now).TotalSeconds)));

        return new WaitSubscription
        {
            WaitId = waitId,
            WaitKey = lookupKey,
            HandlerRunId = handlerRunId,
            HandlerId = new HandlerId(OwnerHandlerId),
            ProjectId = projectId,
            CallIdentity = CallIdentity.Create(handlerRunId, stepKey, spec.ItemKey),
            StepKey = stepKey,
            ItemKey = spec.ItemKey,
            EventType = spec.EventType,
            Predicate = predicate,
            TimeoutSeconds = timeoutSeconds,
            TimeoutAtMs = spec.ExpiresAt.ToUnixTimeMilliseconds(),
            CreatedAtMs = now.ToUnixTimeMilliseconds(),
        };
    }

    private static ActiveWaitEntry FromPersisted(WaitSubscription persisted)
    {
        var prefix = persisted.HandlerRunId.Value + ":";
        var specWaitKey = persisted.WaitKey.StartsWith(prefix, StringComparison.Ordinal)
            ? persisted.WaitKey[prefix.Length..]
            : persisted.WaitKey;

        var filters = new List<EventFilter>();
        if (persisted.Predicate is not null)
        {
            foreach (var (pointer, node) in persisted.Predicate)
            {
                filters.Add(new EventFilter(pointer, node is null ? "null" : node.ToJsonString()));
            }
        }

        var expiresAt = DateTimeOffset.FromUnixTimeMilliseconds(persisted.TimeoutAtMs);
        var registeredAt = DateTimeOffset.FromUnixTimeMilliseconds(persisted.CreatedAtMs);
        var spec = new WaitForSpec(
            WaitKey: specWaitKey,
            EventType: persisted.EventType,
            Filters: filters,
            Timeout: TimeSpan.FromSeconds(persisted.TimeoutSeconds),
            ExpiresAt: expiresAt,
            StepKey: string.IsNullOrEmpty(persisted.StepKey) ? null : persisted.StepKey,
            ItemKey: persisted.ItemKey);

        var scalarRules = EventFilterAdapter.ToScalarRules(filters);
        var compiledFilters = JsonPointerFilterEngine.Compile($"wait:{persisted.WaitKey}", scalarRules);

        var entry = new ActiveWaitEntry(
            persisted.WaitId,
            persisted.WaitKey,
            persisted.HandlerRunId,
            persisted.ProjectId,
            spec,
            compiledFilters,
            BuildTimeoutIdempotencyKey(persisted.HandlerRunId, specWaitKey),
            BuildResumeIdempotencyKey(persisted.HandlerRunId, specWaitKey),
            registeredAt)
        {
            Status = MapStatus(persisted.State),
            ResolvedAt = persisted.ResolvedAtMs is { } ms ? DateTimeOffset.FromUnixTimeMilliseconds(ms) : null,
            MatchedEventId = persisted.MatchedEventId is { } id ? new EventId(id) : null,
        };

        return entry;
    }

    private static WaitSubscriptionStatus MapStatus(WaitSubscriptionState state) => state switch
    {
        WaitSubscriptionState.Waiting => WaitSubscriptionStatus.Waiting,
        WaitSubscriptionState.Matched => WaitSubscriptionStatus.Matched,
        WaitSubscriptionState.TimedOut => WaitSubscriptionStatus.TimedOut,
        WaitSubscriptionState.Cancelled => WaitSubscriptionStatus.Cancelled,
        _ => WaitSubscriptionStatus.Waiting,
    };

    private static bool IsSecretBearing(string envelopeJson, string? payloadJson) =>
        WaitResultGuard.IsSecretBearing(envelopeJson)
        || (!string.IsNullOrEmpty(payloadJson) && WaitResultGuard.IsSecretBearing(payloadJson));

    private async ValueTask<bool> EnqueueResumeAsync(
        ActiveWaitEntry entry,
        NoeEventEnvelope? matchedEvent,
        bool timedOut,
        DateTimeOffset resolvedAt,
        CancellationToken ct,
        bool resultRejected = false)
    {
        // A refused (secret-bearing) event is not copied into the resume item either: the consumer only learns the wait
        // matched and that its result was rejected.
        var resumePayload = new WaitResumePayload(
            Lane: ResumeLaneName,
            HandlerRunId: entry.HandlerRunId,
            ProjectId: entry.ProjectId,
            WaitKey: entry.Spec.WaitKey,
            MatchedEventId: matchedEvent?.EventId,
            MatchedEvent: resultRejected ? null : matchedEvent,
            TimedOut: timedOut,
            ResolvedAt: resolvedAt,
            StepKey: entry.Spec.StepKey,
            ItemKey: entry.Spec.ItemKey,
            ResultRejected: resultRejected);

        var enqueueResult = await _queue.EnqueueAsync(
            EventBusQueues.WaitResumes,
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
        public bool Resolving { get; set; }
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
