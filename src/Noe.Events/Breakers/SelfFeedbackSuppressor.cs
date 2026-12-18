namespace Noe.Events.Breakers;

/// <summary>
/// Configuration for <see cref="SelfFeedbackSuppressor"/> (§16.3, Astra M19).
/// </summary>
public sealed class SelfFeedbackOptions
{
    public const int DefaultMaxCausationDepth = 8;
    public const int DefaultMaxTrackedEffects = 10_000;
    public const int DefaultMaxTrackedDeliveries = 10_000;
    public static readonly TimeSpan DefaultEntryTtl = TimeSpan.FromHours(24);

    public int MaxCausationDepth { get; init; } = DefaultMaxCausationDepth;

    public int MaxTrackedEffects { get; init; } = DefaultMaxTrackedEffects;

    public int MaxTrackedDeliveries { get; init; } = DefaultMaxTrackedDeliveries;

    public TimeSpan EntryTtl { get; init; } = DefaultEntryTtl;

    internal void Validate()
    {
        if (MaxCausationDepth < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxCausationDepth), MaxCausationDepth, "MaxCausationDepth must be at least 1.");
        }

        if (MaxTrackedEffects < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxTrackedEffects), MaxTrackedEffects, "MaxTrackedEffects must be at least 1.");
        }

        if (MaxTrackedDeliveries < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(MaxTrackedDeliveries), MaxTrackedDeliveries, "MaxTrackedDeliveries must be at least 1.");
        }

        if (EntryTtl <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(EntryTtl), EntryTtl, "EntryTtl must be positive.");
        }
    }
}

/// <summary>
/// Incoming event metadata checked for self-feedback loops and causation-depth overflow.
/// </summary>
public sealed record FeedbackCheckRequest(
    string? OriginEffectId = null,
    string? DeliveryFingerprint = null,
    string? BodyText = null,
    int IncomingCausationDepth = 0,
    bool AllowKnownSelfFeedbackPropagation = false);

/// <summary>
/// Result of evaluating an incoming event through <see cref="SelfFeedbackSuppressor"/>.
/// </summary>
public sealed record FeedbackEvaluation(
    bool ShouldSuppress,
    SkipReason SkipReason,
    int EffectiveCausationDepth,
    string? MatchedEffectId = null,
    string? MatchedDeliveryFingerprint = null,
    string? Detail = null);

/// <summary>
/// Suppresses infinite webhook re-entry loops by tracking Noe-originated external effect IDs
/// and delivery fingerprints in bounded TTL/LRU caches and enforcing <c>causationDepth &lt;= maxDepth</c> (§16.3, Astra M19).
/// </summary>
public sealed class SelfFeedbackSuppressor
{
    private readonly int _maxCausationDepth;
    private readonly TimeSpan _entryTtl;
    private readonly TimeProvider _timeProvider;
    private readonly Lock _sync = new();
    private readonly BoundedTtlLru<TrackedEntry> _effects;
    private readonly BoundedTtlLru<TrackedEntry> _deliveries;

    public SelfFeedbackSuppressor(
        SelfFeedbackOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        var resolved = options ?? new SelfFeedbackOptions();
        resolved.Validate();

        _maxCausationDepth = resolved.MaxCausationDepth;
        _entryTtl = resolved.EntryTtl;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _effects = new BoundedTtlLru<TrackedEntry>(resolved.MaxTrackedEffects);
        _deliveries = new BoundedTtlLru<TrackedEntry>(resolved.MaxTrackedDeliveries);
    }

    public int MaxCausationDepth => _maxCausationDepth;

    public TimeSpan EntryTtl => _entryTtl;

    public int TrackedEffectCount
    {
        get
        {
            var now = _timeProvider.GetUtcNow();
            lock (_sync)
            {
                _effects.PruneExpired(now);
                return _effects.Count;
            }
        }
    }

    public int TrackedDeliveryCount
    {
        get
        {
            var now = _timeProvider.GetUtcNow();
            lock (_sync)
            {
                _deliveries.PruneExpired(now);
                return _deliveries.Count;
            }
        }
    }

    /// <summary>
    /// Records an outbound external effect ID originated by Noe (e.g., comment marker, commit trailer, check run external_id),
    /// along with its causation depth and optional delivery fingerprint.
    /// </summary>
    public void RecordOriginatedEffect(
        string effectId,
        int causationDepth = 0,
        string? deliveryFingerprint = null)
    {
        NoeEffectMarker.ValidateEffectId(effectId);
        if (causationDepth < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(causationDepth), causationDepth, "Causation depth cannot be negative.");
        }

        var now = _timeProvider.GetUtcNow();
        var expiresAt = now + _entryTtl;
        var entry = new TrackedEntry(effectId, causationDepth, now, expiresAt);

        lock (_sync)
        {
            _effects.Put(effectId, entry, now);
            if (!string.IsNullOrWhiteSpace(deliveryFingerprint))
            {
                _deliveries.Put(deliveryFingerprint.Trim(), entry, now);
            }
        }
    }

    /// <summary>
    /// Records a delivery fingerprint (e.g., webhook delivery ID or content hash) in the bounded TTL/LRU cache.
    /// </summary>
    public void RecordDeliveryFingerprint(
        string deliveryFingerprint,
        string? effectId = null,
        int causationDepth = 0)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(deliveryFingerprint);
        if (causationDepth < 0)
        {
            throw new ArgumentOutOfRangeException(nameof(causationDepth), causationDepth, "Causation depth cannot be negative.");
        }

        if (effectId is not null)
        {
            NoeEffectMarker.ValidateEffectId(effectId);
        }

        var now = _timeProvider.GetUtcNow();
        var expiresAt = now + _entryTtl;
        var entry = new TrackedEntry(effectId, causationDepth, now, expiresAt);

        lock (_sync)
        {
            _deliveries.Put(deliveryFingerprint.Trim(), entry, now);
        }
    }

    /// <summary>
    /// Evaluates whether an incoming event is a self-feedback echo of a Noe-originated effect
    /// or exceeds the maximum permitted causation depth.
    /// </summary>
    public FeedbackEvaluation Evaluate(FeedbackCheckRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.IncomingCausationDepth < 0)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                request.IncomingCausationDepth,
                "IncomingCausationDepth cannot be negative.");
        }

        var now = _timeProvider.GetUtcNow();
        var candidateEffectId = !string.IsNullOrWhiteSpace(request.OriginEffectId)
            ? request.OriginEffectId.Trim()
            : NoeEffectMarker.TryExtractEffectId(request.BodyText, out var extracted)
                ? extracted
                : null;

        var candidateFingerprint = string.IsNullOrWhiteSpace(request.DeliveryFingerprint)
            ? null
            : request.DeliveryFingerprint.Trim();

        lock (_sync)
        {
            if (candidateEffectId is not null
                && _effects.TryGet(candidateEffectId, now, out var trackedEffect))
            {
                var propagatedDepth = Math.Max(request.IncomingCausationDepth, trackedEffect.CausationDepth + 1);
                if (!request.AllowKnownSelfFeedbackPropagation)
                {
                    return new FeedbackEvaluation(
                        ShouldSuppress: true,
                        SkipReason: SkipReason.SelfFeedback,
                        EffectiveCausationDepth: propagatedDepth,
                        MatchedEffectId: candidateEffectId,
                        Detail: $"Suppressed self-feedback event matching Noe effect '{candidateEffectId}' (effective causation depth {propagatedDepth}).");
                }

                if (propagatedDepth > _maxCausationDepth)
                {
                    return new FeedbackEvaluation(
                        ShouldSuppress: true,
                        SkipReason: SkipReason.CausationDepthExceeded,
                        EffectiveCausationDepth: propagatedDepth,
                        MatchedEffectId: candidateEffectId,
                        Detail: $"Propagated causation depth {propagatedDepth} for effect '{candidateEffectId}' exceeds limit {_maxCausationDepth}.");
                }

                return new FeedbackEvaluation(
                    ShouldSuppress: false,
                    SkipReason: SkipReason.None,
                    EffectiveCausationDepth: propagatedDepth,
                    MatchedEffectId: candidateEffectId);
            }

            if (candidateFingerprint is not null
                && _deliveries.TryGet(candidateFingerprint, now, out var trackedDelivery))
            {
                var propagatedDepth = Math.Max(request.IncomingCausationDepth, trackedDelivery.CausationDepth + 1);
                return new FeedbackEvaluation(
                    ShouldSuppress: true,
                    SkipReason: SkipReason.SelfFeedback,
                    EffectiveCausationDepth: propagatedDepth,
                    MatchedEffectId: trackedDelivery.EffectId,
                    MatchedDeliveryFingerprint: candidateFingerprint,
                    Detail: $"Suppressed self-feedback event matching delivery fingerprint '{candidateFingerprint}'.");
            }
        }

        if (request.IncomingCausationDepth > _maxCausationDepth)
        {
            return new FeedbackEvaluation(
                ShouldSuppress: true,
                SkipReason: SkipReason.CausationDepthExceeded,
                EffectiveCausationDepth: request.IncomingCausationDepth,
                MatchedEffectId: candidateEffectId,
                Detail: $"Incoming causation depth {request.IncomingCausationDepth} exceeds limit {_maxCausationDepth}.");
        }

        return new FeedbackEvaluation(
            ShouldSuppress: false,
            SkipReason: SkipReason.None,
            EffectiveCausationDepth: request.IncomingCausationDepth,
            MatchedEffectId: candidateEffectId);
    }

    private readonly record struct TrackedEntry(
        string? EffectId,
        int CausationDepth,
        DateTimeOffset RecordedAt,
        DateTimeOffset ExpiresAt);

    private sealed class BoundedTtlLru<TValue>(int capacity)
        where TValue : struct
    {
        private readonly int _capacity = capacity;
        private readonly Dictionary<string, LinkedListNode<CacheNode>> _map = new(StringComparer.Ordinal);
        private readonly LinkedList<CacheNode> _lru = new();

        public int Count => _map.Count;

        public void Put(string key, TValue value, DateTimeOffset now)
        {
            PruneExpiredTail(now);

            if (_map.TryGetValue(key, out var existing))
            {
                existing.Value = new CacheNode(key, value, GetExpiresAt(value));
                _lru.Remove(existing);
                _lru.AddFirst(existing);
                return;
            }

            if (_map.Count >= _capacity)
            {
                PruneExpired(now);
            }

            while (_map.Count >= _capacity && _lru.Last is { } victim)
            {
                _lru.RemoveLast();
                _map.Remove(victim.Value.Key);
            }

            var node = new LinkedListNode<CacheNode>(new CacheNode(key, value, GetExpiresAt(value)));
            _lru.AddFirst(node);
            _map[key] = node;
        }

        public bool TryGet(string key, DateTimeOffset now, out TValue value)
        {
            if (!_map.TryGetValue(key, out var node))
            {
                value = default;
                return false;
            }

            if (now >= node.Value.ExpiresAt)
            {
                _lru.Remove(node);
                _map.Remove(key);
                value = default;
                return false;
            }

            // Refresh LRU recency.
            _lru.Remove(node);
            _lru.AddFirst(node);
            value = node.Value.Value;
            return true;
        }

        public void PruneExpired(DateTimeOffset now)
        {
            var current = _lru.Last;
            while (current is not null)
            {
                var prev = current.Previous;
                if (now >= current.Value.ExpiresAt)
                {
                    _lru.Remove(current);
                    _map.Remove(current.Value.Key);
                }

                current = prev;
            }
        }

        private void PruneExpiredTail(DateTimeOffset now)
        {
            while (_lru.Last is { } tail && now >= tail.Value.ExpiresAt)
            {
                _lru.RemoveLast();
                _map.Remove(tail.Value.Key);
            }
        }

        private static DateTimeOffset GetExpiresAt(TValue value)
        {
            if (value is TrackedEntry tracked)
            {
                return tracked.ExpiresAt;
            }

            return DateTimeOffset.MaxValue;
        }

        private readonly record struct CacheNode(string Key, TValue Value, DateTimeOffset ExpiresAt);
    }
}
