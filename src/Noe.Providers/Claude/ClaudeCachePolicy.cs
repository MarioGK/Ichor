namespace Noe.Providers.Claude;

/// <summary>Point-in-time view of a session's prompt-cache warmth for K02c idle compaction.</summary>
public sealed record ClaudeCacheWarmth(
    bool IsWarm,
    DateTimeOffset? CacheExpiryAtUtc,
    TimeSpan RemainingBeforeSafetyMargin,
    TimeSpan EffectiveTtl);

/// <summary>
/// Conservative prompt-cache TTL tracking for one Claude session. A cache entry lives for its TTL measured from the
/// <em>start</em> of the request that wrote or read it, so the expiry is anchored at a moment known to precede that
/// request (the turn's submission or the tool result that triggered the next call), never at the time usage was
/// observed. Warmth is reported only while at least <see cref="CompactionSafetyMargin"/> remains. The 1-hour TTL is
/// used only when explicitly opted in. No timers: every answer is computed from <see cref="TimeProvider"/> on demand.
/// </summary>
public sealed class ClaudeCachePolicy
{
    /// <summary>Default Anthropic ephemeral cache TTL.</summary>
    public static readonly TimeSpan DefaultPromptCacheTtl = TimeSpan.FromMinutes(5);

    /// <summary>Extended TTL, assumed only when explicitly opted in.</summary>
    public static readonly TimeSpan ExtendedPromptCacheTtl = TimeSpan.FromHours(1);

    /// <summary>Headroom required before expiry for a warm-cache compaction to start.</summary>
    public static readonly TimeSpan CompactionSafetyMargin = TimeSpan.FromSeconds(45);

    private readonly TimeProvider _timeProvider;
    private readonly Lock _lock = new();
    private DateTimeOffset? _expiry;
    private long? _recordedTimestamp;
    private TimeSpan? _recordedRemaining;

    public ClaudeCachePolicy(TimeProvider? timeProvider = null, bool useExtendedTtl = false)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
        UsesExtendedTtl = useExtendedTtl;
    }

    public bool UsesExtendedTtl { get; }

    public TimeSpan EffectiveTtl => UsesExtendedTtl ? ExtendedPromptCacheTtl : DefaultPromptCacheTtl;

    /// <summary>When the most recently refreshed cache entry expires, or null when nothing is known to be cached.</summary>
    public DateTimeOffset? CacheExpiryAtUtc
    {
        get
        {
            lock (_lock)
                return _expiry;
        }
    }

    /// <summary>
    /// Records a request that read or wrote the cache. <paramref name="requestAnchorUtc"/> must not be later than the
    /// request's start. Requests with no cache activity do not extend warmth; an older anchor never shortens it.
    /// </summary>
    public void RecordCacheActivity(DateTimeOffset requestAnchorUtc, long cacheReadTokens, long cacheWriteTokens)
    {
        if (cacheReadTokens <= 0 && cacheWriteTokens <= 0)
            return;
        var nowUtc = _timeProvider.GetUtcNow();
        var nowTimestamp = _timeProvider.GetTimestamp();
        // Never trust an anchor from the future: clamp it to now.
        var anchor = requestAnchorUtc > nowUtc ? nowUtc : requestAnchorUtc;
        var expiry = anchor + EffectiveTtl;
        var remainingAtRecord = EffectiveTtl - (nowUtc - anchor);
        lock (_lock)
        {
            var currentRemaining = GetRemainingBeforeExpiryLocked(nowTimestamp);
            if (_recordedTimestamp is null || remainingAtRecord > currentRemaining)
            {
                _recordedTimestamp = nowTimestamp;
                _recordedRemaining = remainingAtRecord;
                _expiry = expiry;
            }
            else if (_expiry is not { } current || expiry > current)
            {
                _expiry = expiry;
            }
        }
    }

    /// <summary>Forgets warmth, for example after a compaction rewrote the prompt prefix.</summary>
    public void Invalidate()
    {
        lock (_lock)
        {
            _expiry = null;
            _recordedTimestamp = null;
            _recordedRemaining = null;
        }
    }

    /// <summary>True while the cache has more than <see cref="CompactionSafetyMargin"/> left.</summary>
    public bool IsWarm => Snapshot().IsWarm;

    public ClaudeCacheWarmth Snapshot()
    {
        var nowTimestamp = _timeProvider.GetTimestamp();
        DateTimeOffset? expiry;
        TimeSpan remainingBeforeExpiry;
        lock (_lock)
        {
            expiry = _expiry;
            remainingBeforeExpiry = GetRemainingBeforeExpiryLocked(nowTimestamp);
        }
        if (expiry is not { } at)
            return new ClaudeCacheWarmth(false, null, TimeSpan.Zero, EffectiveTtl);
        var remaining = remainingBeforeExpiry - CompactionSafetyMargin;
        // Clamp defensively so warmth can never exceed one TTL minus the safety margin.
        var ceiling = EffectiveTtl - CompactionSafetyMargin;
        if (remaining > ceiling)
            remaining = ceiling;
        return remaining > TimeSpan.Zero
            ? new ClaudeCacheWarmth(true, at, remaining, EffectiveTtl)
            : new ClaudeCacheWarmth(false, at, TimeSpan.Zero, EffectiveTtl);
    }

    private TimeSpan GetRemainingBeforeExpiryLocked(long nowTimestamp)
    {
        if (_recordedTimestamp is not { } start || _recordedRemaining is not { } budget)
            return TimeSpan.Zero;
        var elapsed = _timeProvider.GetElapsedTime(start, nowTimestamp);
        if (elapsed < TimeSpan.Zero)
            elapsed = TimeSpan.Zero;
        return budget - elapsed;
    }
}
