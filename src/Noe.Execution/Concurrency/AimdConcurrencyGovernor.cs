using System.Collections.Concurrent;

namespace Noe.Execution.Concurrency;

/// <summary>
/// Per-<c>providerInstanceId</c> AIMD (Additive Increase / Multiplicative Decrease) concurrency governor
/// ported from t3code <c>DelegateLaunches.ts</c>.
/// Tracks <see cref="AimdPressurePhase.Healthy"/>, <see cref="AimdPressurePhase.Probing"/>, and
/// <see cref="AimdPressurePhase.Recovering"/> phases, handles credential rotation via <see cref="ResetInstance"/>,
/// and supports <see cref="PermitLease.ReleaseWhileWaitingForChildren"/> so waiting parents never hold permits.
/// </summary>
public sealed class AimdConcurrencyGovernor
{
    private static readonly TimeSpan MaxSingleDelayChunk = TimeSpan.FromDays(1);

    private readonly AimdGovernorOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<string, InstanceState> _instances = new(StringComparer.Ordinal);

    public AimdConcurrencyGovernor(
        AimdGovernorOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _options = options ?? new AimdGovernorOptions();
        _options.Validate();
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public AimdGovernorOptions Options => _options;

    /// <summary>
    /// Attempts to acquire a concurrency permit without waiting.
    /// Returns <see langword="false"/> if the instance is backed off, paced, or at its active concurrency limit.
    /// </summary>
    public bool TryAcquire(
        string providerInstanceId,
        out PermitLease? lease,
        out TimeSpan? retryAfter)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        var state = GetOrCreate(providerInstanceId);
        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (TryAcquireCore(state, now, out var acquiredAt, out var generation, out retryAfter))
            {
                lease = new PermitLease(this, providerInstanceId, acquiredAt, generation);
                return true;
            }

            lease = null;
            return false;
        }
    }

    /// <summary>
    /// Acquires a concurrency permit for <paramref name="providerInstanceId"/>, awaiting backoff,
    /// pacing, or an active slot release via the injected <see cref="TimeProvider"/>.
    /// </summary>
    public async ValueTask<PermitLease> AcquireAsync(
        string providerInstanceId,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        var (acquiredAt, generation) = await AcquireRawPermitAsync(providerInstanceId, ct)
            .ConfigureAwait(false);
        return new PermitLease(this, providerInstanceId, acquiredAt, generation);
    }

    /// <summary>
    /// Releases a parent's permit while it waits for delegated children.
    /// Equivalent to calling <see cref="PermitLease.ReleaseWhileWaitingForChildren"/>.
    /// </summary>
    public void ReleaseWhileWaitingForChildren(PermitLease lease)
    {
        ArgumentNullException.ThrowIfNull(lease);
        lease.ReleaseWhileWaitingForChildren();
    }

    /// <summary>
    /// Records a provider outcome or pressure signal (<c>429 RateLimited</c>, <c>529 Overloaded</c>,
    /// <c>ServerOverloaded</c>, <c>UsageLimit</c>, or <c>Success</c>).
    /// </summary>
    public void RecordSignal(string providerInstanceId, AimdSignal signal)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);
        ArgumentNullException.ThrowIfNull(signal);

        RecordSignalForGeneration(providerInstanceId, signal, expectedGeneration: null);
    }

    /// <summary>
    /// Convenience overload for recording a signal kind without constructing an <see cref="AimdSignal"/> manually.
    /// </summary>
    public void RecordSignal(
        string providerInstanceId,
        AimdSignalKind kind,
        TimeSpan? retryAfter = null,
        DateTimeOffset? resetAt = null,
        DateTimeOffset? launchedAt = null,
        string? reason = null)
    {
        RecordSignal(
            providerInstanceId,
            new AimdSignal(kind, retryAfter, resetAt, launchedAt, reason));
    }

    /// <summary>
    /// Transitions a <see cref="AimdPressurePhase.Healthy"/> instance into <see cref="AimdPressurePhase.Probing"/>
    /// with a probe limit of 1 (e.g. startup quota check or post-restart caution).
    /// </summary>
    public void EnterProbing(string providerInstanceId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        var state = GetOrCreate(providerInstanceId);
        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            PruneAndCheckIdleReset(state, now);

            if (state.Phase == AimdPressurePhase.Healthy)
            {
                state.Phase = AimdPressurePhase.Probing;
                state.Limit = 1;
                state.ReducedAt = now;
                state.BlockedUntil = now;
                state.NextAllowedAt = now;
            }
        }
    }

    /// <summary>
    /// Signals that a previously exhausted quota window has opened (e.g., credit top-up or quota refresh).
    /// Transitions a <see cref="AimdPressurePhase.Probing"/> instance directly to <see cref="AimdPressurePhase.Healthy"/>,
    /// or clears an active block while remaining in <see cref="AimdPressurePhase.Recovering"/>.
    /// </summary>
    public void SignalQuotaOpened(string providerInstanceId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        if (!_instances.TryGetValue(providerInstanceId, out var state))
        {
            return;
        }

        TaskCompletionSource? toWake = null;
        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (state.Phase == AimdPressurePhase.Probing)
            {
                TransitionToHealthy(state);
                toWake = SwapWakeSignal(state);
            }
            else if (state.Phase == AimdPressurePhase.Recovering)
            {
                state.BlockedUntil = now;
                state.NextAllowedAt = now;
                toWake = SwapWakeSignal(state);
            }
        }

        toWake?.TrySetResult();
    }

    /// <summary>
    /// Cleanly resets all AIMD pressure state, backoff deadlines, and observation samples
    /// for <paramref name="providerInstanceId"/> (e.g., on credential or login rotation).
    /// Bumps the instance generation so stale permits and outcomes from the previous login
    /// cannot corrupt the new credential's state.
    /// </summary>
    public void ResetInstance(string providerInstanceId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        var state = GetOrCreate(providerInstanceId);
        TaskCompletionSource? toWake;
        lock (state.Gate)
        {
            state.Generation++;
            state.ActivePermits = 0;
            state.RecentStartTimestamps.Clear();
            TransitionToHealthy(state);
            toWake = SwapWakeSignal(state);
        }

        toWake?.TrySetResult();
    }

    /// <summary>
    /// Returns a point-in-time immutable snapshot of the instance's AIMD pressure state.
    /// </summary>
    public AimdInstanceState GetState(string providerInstanceId)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        if (!_instances.TryGetValue(providerInstanceId, out var state))
        {
            return new AimdInstanceState(
                ProviderInstanceId: providerInstanceId,
                Phase: AimdPressurePhase.Healthy,
                Limit: _options.MaxRecoveryWindow,
                ActivePermits: 0,
                RecentStarts: 0,
                BlockedUntil: null,
                NextAllowedAt: null,
                ReducedAt: null,
                Generation: 0);
        }

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            PruneAndCheckIdleReset(state, now);

            return new AimdInstanceState(
                ProviderInstanceId: providerInstanceId,
                Phase: state.Phase,
                Limit: state.Limit,
                ActivePermits: state.ActivePermits,
                RecentStarts: state.RecentStartTimestamps.Count,
                BlockedUntil: state.BlockedUntil,
                NextAllowedAt: state.NextAllowedAt,
                ReducedAt: state.ReducedAt,
                Generation: state.Generation);
        }
    }

    internal async ValueTask<(DateTimeOffset AcquiredAt, long Generation)> AcquireRawPermitAsync(
        string providerInstanceId,
        CancellationToken ct)
    {
        var state = GetOrCreate(providerInstanceId);

        while (true)
        {
            ct.ThrowIfCancellationRequested();

            Task wakeTask;
            TimeSpan? waitDelay;
            lock (state.Gate)
            {
                var now = _timeProvider.GetUtcNow();
                if (TryAcquireCore(state, now, out var acquiredAt, out var generation, out waitDelay))
                {
                    return (acquiredAt, generation);
                }

                wakeTask = state.WakeSignal.Task;
            }

            if (waitDelay is { } delay && delay > TimeSpan.Zero)
            {
                var boundedDelay = delay > MaxSingleDelayChunk ? MaxSingleDelayChunk : delay;
                using var delayCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                var delayTask = Task.Delay(boundedDelay, _timeProvider, delayCts.Token);
                var completed = await Task.WhenAny(wakeTask, delayTask).ConfigureAwait(false);
                if (completed == wakeTask)
                {
                    await delayCts.CancelAsync().ConfigureAwait(false);
                    try
                    {
                        await delayTask.ConfigureAwait(false);
                    }
                    catch (OperationCanceledException)
                    {
                        // Expected when wakeTask won the race.
                    }
                }
            }
            else
            {
                await wakeTask.WaitAsync(ct).ConfigureAwait(false);
            }
        }
    }

    internal void ReleasePermitInternal(string providerInstanceId, long leaseGeneration)
    {
        if (!_instances.TryGetValue(providerInstanceId, out var state))
        {
            return;
        }

        TaskCompletionSource? toWake = null;
        lock (state.Gate)
        {
            if (state.Generation != leaseGeneration)
            {
                // Stale lease from before ResetInstance(); do not decrement new generation's active count.
                return;
            }

            if (state.ActivePermits > 0)
            {
                state.ActivePermits--;
                toWake = SwapWakeSignal(state);
            }
        }

        toWake?.TrySetResult();
    }

    internal void RecordSignalForGeneration(
        string providerInstanceId,
        AimdSignal signal,
        long? expectedGeneration)
    {
        var state = GetOrCreate(providerInstanceId);
        TaskCompletionSource? toWake = null;

        lock (state.Gate)
        {
            if (expectedGeneration is { } expected && state.Generation != expected)
            {
                // Stale outcome from before credential/login rotation.
                return;
            }

            var now = _timeProvider.GetUtcNow();
            PruneAndCheckIdleReset(state, now);

            if (signal.IsPressure)
            {
                ApplyPressureSignal(state, now, signal);
            }
            else
            {
                if (ApplySuccessSignal(state, now, signal.LaunchedAt))
                {
                    toWake = SwapWakeSignal(state);
                }
            }
        }

        toWake?.TrySetResult();
    }

    private bool TryAcquireCore(
        InstanceState state,
        DateTimeOffset now,
        out DateTimeOffset acquiredAt,
        out long generation,
        out TimeSpan? retryAfter)
    {
        PruneAndCheckIdleReset(state, now);

        switch (state.Phase)
        {
            case AimdPressurePhase.Healthy:
            {
                if (_options.DefaultMaxConcurrency is { } cap && state.ActivePermits >= cap)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = null;
                    return false;
                }

                state.ActivePermits++;
                state.RecentStartTimestamps.Enqueue(now);
                acquiredAt = now;
                generation = state.Generation;
                retryAfter = null;
                return true;
            }

            case AimdPressurePhase.Probing:
            {
                if (state.BlockedUntil is { } blockedUntil && now < blockedUntil)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = blockedUntil - now;
                    return false;
                }

                if (state.ActivePermits >= 1)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = null;
                    return false;
                }

                if (state.NextAllowedAt is { } nextAllowedAt && now < nextAllowedAt)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = nextAllowedAt - now;
                    return false;
                }

                // Admit exactly one probe request; pace subsequent probe retries if this one exits without Success.
                state.ActivePermits++;
                state.RecentStartTimestamps.Enqueue(now);
                state.NextAllowedAt = now + _options.BackoffBase;
                acquiredAt = now;
                generation = state.Generation;
                retryAfter = null;
                return true;
            }

            case AimdPressurePhase.Recovering:
            {
                if (state.BlockedUntil is { } blockedUntil && now < blockedUntil)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = blockedUntil - now;
                    return false;
                }

                var effectiveLimit = _options.DefaultMaxConcurrency is { } cap
                    ? Math.Min(state.Limit, cap)
                    : state.Limit;

                if (state.ActivePermits >= effectiveLimit)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = null;
                    return false;
                }

                if (state.NextAllowedAt is { } nextAllowedAt && now < nextAllowedAt)
                {
                    acquiredAt = default;
                    generation = 0;
                    retryAfter = nextAllowedAt - now;
                    return false;
                }

                state.ActivePermits++;
                state.RecentStartTimestamps.Enqueue(now);
                state.NextAllowedAt = now + ComputePacingInterval(state.Limit);
                acquiredAt = now;
                generation = state.Generation;
                retryAfter = null;
                return true;
            }

            default:
                throw new InvalidOperationException($"Unsupported pressure phase '{state.Phase}'.");
        }
    }

    private void ApplyPressureSignal(InstanceState state, DateTimeOffset now, AimdSignal signal)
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
            signalUntil = now + _options.BackoffBase;
        }

        var blockedUntil = state.BlockedUntil is { } prevBlocked && prevBlocked > signalUntil
            ? prevBlocked
            : signalUntil;

        var nextAllowedAt = state.NextAllowedAt is { } prevNext && prevNext > blockedUntil
            ? prevNext
            : blockedUntil;

        // Concurrent pressure reports within the same ObservationWindow only extend the backoff deadline
        // rather than repeatedly slashing the recovery limit.
        var shouldReduce = state.Phase == AimdPressurePhase.Healthy
            || state.ReducedAt is null
            || (now - state.ReducedAt.Value) >= _options.ObservationWindow;

        if (shouldReduce)
        {
            var previousLimit = state.Phase == AimdPressurePhase.Healthy
                ? _options.MaxRecoveryWindow
                : state.Limit;
            var recent = Math.Max(state.ActivePermits, state.RecentStartTimestamps.Count);
            // Multiplicative decrease bounded by recent starts minus 2 (discounting refused start + reserving foreground).
            var reduced = Math.Max(1, Math.Min(previousLimit / 2, recent - 2));
            state.Limit = reduced;
            state.ReducedAt = now;
        }

        state.Phase = AimdPressurePhase.Probing;
        state.BlockedUntil = blockedUntil;
        state.NextAllowedAt = nextAllowedAt;
    }

    private bool ApplySuccessSignal(InstanceState state, DateTimeOffset now, DateTimeOffset? launchedAt)
    {
        if (state.Phase == AimdPressurePhase.Healthy)
        {
            return false;
        }

        var effectiveLaunchedAt = launchedAt ?? now;
        if (state.BlockedUntil is { } blockedUntil && effectiveLaunchedAt < blockedUntil)
        {
            // A launch started before the backoff deadline cannot prove the provider recovered.
            return false;
        }

        if (state.Phase == AimdPressurePhase.Probing)
        {
            if (state.Limit >= _options.MaxRecoveryWindow - 1)
            {
                TransitionToHealthy(state);
            }
            else
            {
                state.Phase = AimdPressurePhase.Recovering;
                state.Limit++;
                // Probe succeeded: allow immediate entry into Recovering launches.
                state.NextAllowedAt = now;
            }

            return true;
        }

        // Recovering: additive increase (+1 per confirmed post-backoff success) until MaxRecoveryWindow -> Healthy.
        if (state.Limit >= _options.MaxRecoveryWindow - 1)
        {
            TransitionToHealthy(state);
        }
        else
        {
            state.Limit++;
        }

        return true;
    }

    private void PruneAndCheckIdleReset(InstanceState state, DateTimeOffset now)
    {
        var cutoff = now - _options.ObservationWindow;
        while (state.RecentStartTimestamps.Count > 0 && state.RecentStartTimestamps.Peek() <= cutoff)
        {
            state.RecentStartTimestamps.Dequeue();
        }

        if (state.Phase != AimdPressurePhase.Healthy
            && state.ActivePermits == 0
            && state.RecentStartTimestamps.Count == 0
            && state.BlockedUntil is { } blockedUntil
            && now >= blockedUntil + _options.IdleResetWindow)
        {
            TransitionToHealthy(state);
        }
    }

    private void TransitionToHealthy(InstanceState state)
    {
        state.Phase = AimdPressurePhase.Healthy;
        state.Limit = _options.MaxRecoveryWindow;
        state.BlockedUntil = null;
        state.NextAllowedAt = null;
        state.ReducedAt = null;
    }

    private TimeSpan ComputePacingInterval(int limit)
    {
        var effectiveLimit = Math.Max(1, limit);
        var pacingMs = Math.Ceiling(_options.BackoffBase.TotalMilliseconds / effectiveLimit);
        return TimeSpan.FromMilliseconds(Math.Max(1, pacingMs));
    }

    private InstanceState GetOrCreate(string providerInstanceId) =>
        _instances.GetOrAdd(providerInstanceId, _ => new InstanceState(_options.MaxRecoveryWindow));

    private static TaskCompletionSource SwapWakeSignal(InstanceState state)
    {
        var previous = state.WakeSignal;
        state.WakeSignal = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        return previous;
    }

    private sealed class InstanceState(int initialLimit)
    {
        public Lock Gate { get; } = new();
        public AimdPressurePhase Phase { get; set; } = AimdPressurePhase.Healthy;
        public int Limit { get; set; } = initialLimit;
        public int ActivePermits { get; set; }
        public DateTimeOffset? BlockedUntil { get; set; }
        public DateTimeOffset? NextAllowedAt { get; set; }
        public DateTimeOffset? ReducedAt { get; set; }
        public long Generation { get; set; }
        public Queue<DateTimeOffset> RecentStartTimestamps { get; } = new();
        public TaskCompletionSource WakeSignal { get; set; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
    }
}
