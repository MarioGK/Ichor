using System.Collections.Frozen;

namespace Noe.Events.Coalescing;

/// <summary>
/// Deadline-bounded event coalescer (§16.2, Astra M17).
/// Groups incoming events by <c>(projectId, prNumber?, headSha?, eventFamily)</c> using a configurable
/// sliding quiet window (1–300 s) bounded by a hard maximum flush deadline (<c>firstEventAt + maxDelay</c>)
/// so a continuously busy stream can never defer a bucket indefinitely.
/// Terminal events bypass coalescing and immediately flush their bucket without dropping prior events.
/// </summary>
public sealed class DeadlineBoundedCoalescer
{
    private readonly TimeSpan _quietWindow;
    private readonly TimeSpan _maxDelay;
    private readonly int _maxEventsPerBucket;
    private readonly FrozenSet<string> _terminalEventTypes;
    private readonly TimeProvider _timeProvider;
    private readonly Lock _sync = new();
    private readonly Dictionary<CoalescingBucketKey, BucketState> _buckets = new();

    public DeadlineBoundedCoalescer(
        CoalescingOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        var resolved = options ?? new CoalescingOptions();
        _terminalEventTypes = resolved.ValidateAndBuildTerminalSet();
        _quietWindow = resolved.QuietWindow;
        _maxDelay = resolved.MaxDelay;
        _maxEventsPerBucket = resolved.MaxEventsPerBucket;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public TimeSpan QuietWindow => _quietWindow;

    public TimeSpan MaxDelay => _maxDelay;

    public int PendingBucketCount
    {
        get
        {
            lock (_sync)
            {
                return _buckets.Count;
            }
        }
    }

    /// <summary>
    /// Returns <see langword="true"/> if <paramref name="eventType"/> is classified as a terminal bypass event.
    /// </summary>
    public bool IsTerminalEventType(string eventType)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(eventType);
        return _terminalEventTypes.Contains(eventType);
    }

    /// <summary>
    /// Ingests an incoming event. Terminal events bypass buffering and flush their bucket immediately.
    /// Non-terminal events extend the sliding quiet window up to (and never past) the bucket's hard <c>MaxFlushAt</c>.
    /// </summary>
    public CoalesceDecision Ingest(CoalesceableEvent evt)
    {
        ArgumentNullException.ThrowIfNull(evt);
        ArgumentException.ThrowIfNullOrWhiteSpace(evt.EventId);
        ArgumentException.ThrowIfNullOrWhiteSpace(evt.EventType);

        var now = _timeProvider.GetUtcNow();
        var isTerminal = evt.IsTerminal || _terminalEventTypes.Contains(evt.EventType);

        lock (_sync)
        {
            if (isTerminal)
            {
                return IngestTerminalLocked(evt, now);
            }

            return IngestNonTerminalLocked(evt, now);
        }
    }

    /// <summary>
    /// Drains all buckets whose <c>NextFlushAt</c> (sliding quiet window or hard max deadline) is due at the current time.
    /// </summary>
    public IReadOnlyList<CoalescedBatch> DrainDue()
    {
        var now = _timeProvider.GetUtcNow();

        lock (_sync)
        {
            if (_buckets.Count == 0)
            {
                return Array.Empty<CoalescedBatch>();
            }

            List<BucketState>? due = null;
            foreach (var bucket in _buckets.Values)
            {
                if (now >= bucket.NextFlushAt)
                {
                    due ??= new List<BucketState>();
                    due.Add(bucket);
                }
            }

            if (due is null)
            {
                return Array.Empty<CoalescedBatch>();
            }

            due.Sort(CompareBucketsDeterministically);

            var batches = new List<CoalescedBatch>(due.Count);
            foreach (var bucket in due)
            {
                _buckets.Remove(bucket.Key);
                var reason = bucket.ClampedByMaxDeadline
                    ? CoalescingFlushReason.MaxDeadlineReached
                    : CoalescingFlushReason.QuietWindowElapsed;
                batches.Add(bucket.ToBatch(reason, now));
            }

            return batches;
        }
    }

    /// <summary>
    /// Returns the earliest pending flush deadline across all buckets, or <see langword="null"/> if no buckets are pending.
    /// Suitable for scheduling an infrastructure deadline without polling (§16 invariant L01).
    /// </summary>
    public DateTimeOffset? GetNextFlushDeadline()
    {
        lock (_sync)
        {
            DateTimeOffset? earliest = null;
            foreach (var bucket in _buckets.Values)
            {
                if (earliest is null || bucket.NextFlushAt < earliest.Value)
                {
                    earliest = bucket.NextFlushAt;
                }
            }

            return earliest;
        }
    }

    /// <summary>
    /// Returns immutable snapshots of all currently pending buckets (for persistence or inspection).
    /// </summary>
    public IReadOnlyList<CoalescingBucketSnapshot> GetPendingBuckets()
    {
        lock (_sync)
        {
            if (_buckets.Count == 0)
            {
                return Array.Empty<CoalescingBucketSnapshot>();
            }

            var list = new List<BucketState>(_buckets.Values);
            list.Sort(CompareBucketsDeterministically);

            var snapshots = new List<CoalescingBucketSnapshot>(list.Count);
            foreach (var bucket in list)
            {
                snapshots.Add(bucket.ToSnapshot());
            }

            return snapshots;
        }
    }

    /// <summary>
    /// Restores a previously persisted bucket snapshot, preserving its original <c>FirstEventAt</c> and <c>MaxFlushAt</c>.
    /// </summary>
    public void RestoreBucket(CoalescingBucketSnapshot snapshot)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        if (snapshot.Events.Count == 0)
        {
            throw new ArgumentException("Cannot restore an empty coalescing bucket.", nameof(snapshot));
        }

        if (snapshot.MaxFlushAt < snapshot.FirstEventAt)
        {
            throw new ArgumentOutOfRangeException(
                nameof(snapshot),
                "MaxFlushAt cannot precede FirstEventAt.");
        }

        var clampedNextFlush = snapshot.NextFlushAt > snapshot.MaxFlushAt
            ? snapshot.MaxFlushAt
            : snapshot.NextFlushAt;

        var clamped = snapshot.ClampedByMaxDeadline
                      || snapshot.NextFlushAt >= snapshot.MaxFlushAt
                      || snapshot.LastEventAt + _quietWindow >= snapshot.MaxFlushAt;

        lock (_sync)
        {
            _buckets[snapshot.Key] = new BucketState(
                snapshot.Key,
                snapshot.FirstEventAt,
                snapshot.LastEventAt,
                clampedNextFlush,
                snapshot.MaxFlushAt,
                clamped,
                new List<CoalesceableEvent>(snapshot.Events));
        }
    }

    /// <summary>
    /// Flushes all currently pending buckets immediately (e.g., during graceful shutdown).
    /// </summary>
    public IReadOnlyList<CoalescedBatch> FlushAll(CoalescingFlushReason reason = CoalescingFlushReason.ManualFlush)
    {
        var now = _timeProvider.GetUtcNow();

        lock (_sync)
        {
            if (_buckets.Count == 0)
            {
                return Array.Empty<CoalescedBatch>();
            }

            var list = new List<BucketState>(_buckets.Values);
            list.Sort(CompareBucketsDeterministically);
            _buckets.Clear();

            var batches = new List<CoalescedBatch>(list.Count);
            foreach (var bucket in list)
            {
                batches.Add(bucket.ToBatch(reason, now));
            }

            return batches;
        }
    }

    private CoalesceDecision IngestTerminalLocked(CoalesceableEvent evt, DateTimeOffset now)
    {
        if (_buckets.Remove(evt.BucketKey, out var existing))
        {
            existing.Events.Add(evt);
            var batch = existing.ToBatch(CoalescingFlushReason.TerminalEvent, now);
            return new CoalesceDecision(true, batch, null);
        }

        var immediateBatch = new CoalescedBatch(
            evt.BucketKey,
            CoalescingFlushReason.TerminalEvent,
            now,
            now,
            now,
            new[] { evt });

        return new CoalesceDecision(true, immediateBatch, null);
    }

    private CoalesceDecision IngestNonTerminalLocked(CoalesceableEvent evt, DateTimeOffset now)
    {
        CoalescedBatch? overdueBatch = null;

        if (_buckets.TryGetValue(evt.BucketKey, out var existing))
        {
            if (now >= existing.NextFlushAt)
            {
                // Existing bucket already reached its quiet window or hard max deadline; flush it and start fresh.
                _buckets.Remove(evt.BucketKey);
                var overdueReason = existing.ClampedByMaxDeadline
                    ? CoalescingFlushReason.MaxDeadlineReached
                    : CoalescingFlushReason.QuietWindowElapsed;
                overdueBatch = existing.ToBatch(overdueReason, now);
            }
            else
            {
                existing.Events.Add(evt);
                existing.LastEventAt = now;

                var candidateFlush = now + _quietWindow;
                if (candidateFlush >= existing.MaxFlushAt)
                {
                    existing.NextFlushAt = existing.MaxFlushAt;
                    existing.ClampedByMaxDeadline = true;
                }
                else
                {
                    existing.NextFlushAt = candidateFlush;
                }

                if (existing.Events.Count >= _maxEventsPerBucket)
                {
                    _buckets.Remove(evt.BucketKey);
                    var capacityBatch = existing.ToBatch(CoalescingFlushReason.BucketCapacityReached, now);
                    return new CoalesceDecision(true, capacityBatch, null);
                }

                return new CoalesceDecision(false, null, existing.ToSnapshot());
            }
        }

        var maxFlushAt = now + _maxDelay;
        var nextFlushAt = now + _quietWindow;
        if (nextFlushAt > maxFlushAt)
        {
            nextFlushAt = maxFlushAt;
        }

        var fresh = new BucketState(
            evt.BucketKey,
            now,
            now,
            nextFlushAt,
            maxFlushAt,
            clampedByMaxDeadline: false,
            new List<CoalesceableEvent> { evt });

        if (_maxEventsPerBucket == 1)
        {
            var batch = fresh.ToBatch(CoalescingFlushReason.BucketCapacityReached, now);
            return new CoalesceDecision(true, batch, null);
        }

        _buckets[evt.BucketKey] = fresh;
        return new CoalesceDecision(overdueBatch is not null, overdueBatch, fresh.ToSnapshot());
    }

    private static int CompareBucketsDeterministically(BucketState left, BucketState right)
    {
        var cmp = left.FirstEventAt.CompareTo(right.FirstEventAt);
        if (cmp != 0)
        {
            return cmp;
        }

        cmp = string.CompareOrdinal(left.Key.ProjectId, right.Key.ProjectId);
        if (cmp != 0)
        {
            return cmp;
        }

        cmp = Nullable.Compare(left.Key.PrNumber, right.Key.PrNumber);
        if (cmp != 0)
        {
            return cmp;
        }

        cmp = string.CompareOrdinal(left.Key.HeadSha, right.Key.HeadSha);
        if (cmp != 0)
        {
            return cmp;
        }

        return string.CompareOrdinal(left.Key.EventFamily, right.Key.EventFamily);
    }

    private sealed class BucketState(
        CoalescingBucketKey key,
        DateTimeOffset firstEventAt,
        DateTimeOffset lastEventAt,
        DateTimeOffset nextFlushAt,
        DateTimeOffset maxFlushAt,
        bool clampedByMaxDeadline,
        List<CoalesceableEvent> events)
    {
        public CoalescingBucketKey Key { get; } = key;

        public DateTimeOffset FirstEventAt { get; } = firstEventAt;

        public DateTimeOffset LastEventAt { get; set; } = lastEventAt;

        public DateTimeOffset NextFlushAt { get; set; } = nextFlushAt;

        public DateTimeOffset MaxFlushAt { get; } = maxFlushAt;

        public bool ClampedByMaxDeadline { get; set; } = clampedByMaxDeadline;

        public List<CoalesceableEvent> Events { get; } = events;

        public CoalescingBucketSnapshot ToSnapshot() =>
            new(Key, FirstEventAt, LastEventAt, NextFlushAt, MaxFlushAt, ClampedByMaxDeadline, Events.ToArray());

        public CoalescedBatch ToBatch(CoalescingFlushReason reason, DateTimeOffset flushedAt) =>
            new(Key, reason, FirstEventAt, flushedAt, MaxFlushAt, Events.ToArray());
    }
}
