namespace Noe.Execution.Concurrency;

/// <summary>
/// Per-instance AIMD (Additive Increase / Multiplicative Decrease) state machine.
/// All methods expect the caller to hold the owning instance gate lock.
/// </summary>
internal sealed class AimdStateMachine(string providerInstanceId, AimdGovernorOptions options)
{
    private readonly Queue<DateTimeOffset> _recentStartTimestamps = new();

    public string ProviderInstanceId { get; } = providerInstanceId;
    public AimdPressurePhase Phase { get; private set; } = AimdPressurePhase.Healthy;
    public int Limit { get; private set; } = options.MaxRecoveryWindow;
    public int ActivePermits { get; private set; }
    public DateTimeOffset? BlockedUntil { get; private set; }
    public DateTimeOffset? NextAllowedAt { get; private set; }
    public DateTimeOffset? ReducedAt { get; private set; }
    public long Generation { get; private set; }

    public bool TryAcquire(
        DateTimeOffset now,
        out DateTimeOffset acquiredAt,
        out long generation,
        out TimeSpan? retryAfter)
    {
        PruneAndCheckIdleReset(now);

        switch (Phase)
        {
            case AimdPressurePhase.Healthy:
            {
                if (options.DefaultMaxConcurrency is { } cap && ActivePermits >= cap)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = null;
                    return false;
                }

                ActivePermits++;
                _recentStartTimestamps.Enqueue(now);
                acquiredAt = now;
                generation = Generation;
                retryAfter = null;
                return true;
            }

            case AimdPressurePhase.Probing:
            {
                if (BlockedUntil is { } blockedUntil && now < blockedUntil)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = blockedUntil - now;
                    return false;
                }

                if (ActivePermits >= 1)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = null;
                    return false;
                }

                if (NextAllowedAt is { } nextAllowedAt && now < nextAllowedAt)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = nextAllowedAt - now;
                    return false;
                }

                // Admit exactly one probe request; pace subsequent probe retries if this one exits without Success.
                ActivePermits++;
                _recentStartTimestamps.Enqueue(now);
                NextAllowedAt = now + options.BackoffBase;
                acquiredAt = now;
                generation = Generation;
                retryAfter = null;
                return true;
            }

            case AimdPressurePhase.Recovering:
            {
                if (BlockedUntil is { } blockedUntil && now < blockedUntil)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = blockedUntil - now;
                    return false;
                }

                var effectiveLimit = options.DefaultMaxConcurrency is { } cap
                    ? Math.Min(Limit, cap)
                    : Limit;

                if (ActivePermits >= effectiveLimit)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = null;
                    return false;
                }

                if (NextAllowedAt is { } nextAllowedAt && now < nextAllowedAt)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = nextAllowedAt - now;
                    return false;
                }

                ActivePermits++;
                _recentStartTimestamps.Enqueue(now);
                NextAllowedAt = now + ComputePacingInterval(Limit);
                acquiredAt = now;
                generation = Generation;
                retryAfter = null;
                return true;
            }

            default:
                throw new InvalidOperationException($"Unsupported pressure phase '{Phase}'.");
        }
    }

    public bool ReleasePermit(long leaseGeneration)
    {
        if (Generation != leaseGeneration || ActivePermits <= 0)
        {
            return false;
        }

        ActivePermits--;
        return true;
    }

    public void EnterProbing(DateTimeOffset now)
    {
        PruneAndCheckIdleReset(now);

        if (Phase == AimdPressurePhase.Healthy)
        {
            Phase = AimdPressurePhase.Probing;
            Limit = 1;
            ReducedAt = now;
            BlockedUntil = now;
            NextAllowedAt = now;
        }
    }

    public bool SignalQuotaOpened(DateTimeOffset now)
    {
        if (Phase == AimdPressurePhase.Probing)
        {
            TransitionToHealthy();
            return true;
        }

        if (Phase == AimdPressurePhase.Recovering)
        {
            BlockedUntil = now;
            NextAllowedAt = now;
            return true;
        }

        return false;
    }

    public void Reset()
    {
        Generation++;
        ActivePermits = 0;
        _recentStartTimestamps.Clear();
        TransitionToHealthy();
    }

    public void ApplyPressureSignal(DateTimeOffset now, AimdSignal signal)
    {
        DateTimeOffset signalUntil;
        if (signal.RetryAfter is { } retryAfter && retryAfter > TimeSpan.Zero)
        {
            signalUntil = now + retryAfter;
        }
        else if (signal.ResetAt is { } resetAt && resetAt > now)
        {
            signalUntil = resetAt;
        }
        else
        {
            signalUntil = now + options.BackoffBase;
        }

        var blockedUntil = BlockedUntil is { } prevBlocked && prevBlocked > signalUntil
            ? prevBlocked
            : signalUntil;

        var nextAllowedAt = NextAllowedAt is { } prevNext && prevNext > blockedUntil
            ? prevNext
            : blockedUntil;

        // Concurrent pressure reports within the same ObservationWindow only extend the backoff deadline
        // rather than repeatedly slashing the recovery limit.
        var shouldReduce = Phase == AimdPressurePhase.Healthy
            || ReducedAt is null
            || (now - ReducedAt.Value) >= options.ObservationWindow;

        if (shouldReduce)
        {
            var previousLimit = Phase == AimdPressurePhase.Healthy
                ? options.MaxRecoveryWindow
                : Limit;
            var recent = Math.Max(ActivePermits, _recentStartTimestamps.Count);
            // Multiplicative decrease bounded by recent starts minus 2 (discounting refused start + reserving foreground).
            Limit = Math.Max(1, Math.Min(previousLimit / 2, recent - 2));
            ReducedAt = now;
        }

        Phase = AimdPressurePhase.Probing;
        BlockedUntil = blockedUntil;
        NextAllowedAt = nextAllowedAt;
    }

    public bool ApplySuccessSignal(DateTimeOffset now, DateTimeOffset? launchedAt)
    {
        if (Phase == AimdPressurePhase.Healthy)
        {
            return false;
        }

        var effectiveLaunchedAt = launchedAt ?? now;
        if (BlockedUntil is { } blockedUntil && effectiveLaunchedAt < blockedUntil)
        {
            // A launch started before the backoff deadline cannot prove the provider recovered.
            return false;
        }

        if (Phase == AimdPressurePhase.Probing)
        {
            if (Limit >= options.MaxRecoveryWindow - 1)
            {
                TransitionToHealthy();
            }
            else
            {
                Phase = AimdPressurePhase.Recovering;
                Limit++;
                // Probe succeeded: allow immediate entry into Recovering launches.
                NextAllowedAt = now;
            }

            return true;
        }

        // Recovering: additive increase (+1 per confirmed post-backoff success) until MaxRecoveryWindow -> Healthy.
        if (Limit >= options.MaxRecoveryWindow - 1)
        {
            TransitionToHealthy();
        }
        else
        {
            Limit++;
        }

        return true;
    }

    public void PruneAndCheckIdleReset(DateTimeOffset now)
    {
        var cutoff = now - options.ObservationWindow;
        while (_recentStartTimestamps.Count > 0 && _recentStartTimestamps.Peek() <= cutoff)
        {
            _recentStartTimestamps.Dequeue();
        }

        if (Phase != AimdPressurePhase.Healthy
            && ActivePermits == 0
            && _recentStartTimestamps.Count == 0
            && BlockedUntil is { } blockedUntil
            && now >= blockedUntil + options.IdleResetWindow)
        {
            TransitionToHealthy();
        }
    }

    public AimdInstanceState ToSnapshot(DateTimeOffset now)
    {
        PruneAndCheckIdleReset(now);
        return new AimdInstanceState(
            ProviderInstanceId: ProviderInstanceId,
            Phase: Phase,
            Limit: Limit,
            ActivePermits: ActivePermits,
            RecentStarts: _recentStartTimestamps.Count,
            BlockedUntil: BlockedUntil,
            NextAllowedAt: NextAllowedAt,
            ReducedAt: ReducedAt,
            Generation: Generation);
    }

    private void TransitionToHealthy()
    {
        Phase = AimdPressurePhase.Healthy;
        Limit = options.MaxRecoveryWindow;
        BlockedUntil = null;
        NextAllowedAt = null;
        ReducedAt = null;
    }

    private TimeSpan ComputePacingInterval(int limit)
    {
        var effectiveLimit = Math.Max(1, limit);
        var pacingMs = Math.Ceiling(options.BackoffBase.TotalMilliseconds / effectiveLimit);
        return TimeSpan.FromMilliseconds(Math.Max(1, pacingMs));
    }
}
