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
        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;
        bool acquired = false;
        DateTimeOffset acquiredAt = default;
        long generation = 0;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (state.HasWaiters)
            {
                retryAfter = DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
            }
            else
            {
                retryAfter = null;
            }

            if (!state.HasWaiters
                && TryAcquireCore(state, now, out acquiredAt, out generation, out retryAfter))
            {
                acquired = true;
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);

        if (acquired)
        {
            lease = new PermitLease(this, providerInstanceId, acquiredAt, generation);
            return true;
        }

        lease = null;
        return false;
    }

    /// <summary>
    /// Acquires a concurrency permit for <paramref name="providerInstanceId"/>, awaiting backoff,
    /// pacing, or an active slot release via the injected <see cref="TimeProvider"/>.
    /// </summary>
    public ValueTask<PermitLease> AcquireAsync(
        string providerInstanceId,
        CancellationToken ct = default) =>
        AcquireAsync(providerInstanceId, TurnPriority.Background, ct);

    /// <summary>
    /// Acquires a concurrency permit for <paramref name="providerInstanceId"/> with explicit
    /// <see cref="TurnPriority"/>. Foreground waiters wake ahead of background waiters; waiters
    /// within the same priority class are served in FIFO order without thundering-herd wakeups.
    /// </summary>
    public ValueTask<PermitLease> AcquireAsync(
        string providerInstanceId,
        TurnPriority priority,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(providerInstanceId);

        if (ct.IsCancellationRequested)
        {
            return ValueTask.FromCanceled<PermitLease>(ct);
        }

        var state = GetOrCreate(providerInstanceId);
        Waiter? waiter = null;
        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;
        bool acquired = false;
        DateTimeOffset acquiredAt = default;
        long generation = 0;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            TimeSpan? waitDelay = null;
            if (state.HasWaiters)
            {
                waitDelay = DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
            }

            if (CanAcquireBypassingQueueLocked(state, priority))
            {
                if (TryAcquireCore(state, now, out acquiredAt, out generation, out waitDelay))
                {
                    acquired = true;
                }
                else
                {
                    waiter = EnqueueWaiterLocked(state, priority, ct);
                    if (waitDelay is { } delay && delay > TimeSpan.Zero)
                    {
                        EnsureWakeTimerLocked(state, now, delay);
                    }
                }
            }
            else
            {
                waiter = EnqueueWaiterLocked(state, priority, ct);
                if (waitDelay is { } delay && delay > TimeSpan.Zero)
                {
                    EnsureWakeTimerLocked(state, now, delay);
                }
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);

        if (acquired)
        {
            return ValueTask.FromResult(new PermitLease(this, providerInstanceId, acquiredAt, generation, priority));
        }

        if (!ct.CanBeCanceled)
        {
            return new ValueTask<PermitLease>(waiter!.Task);
        }

        return AwaitWaiterWithCancellationAsync(waiter!, ct);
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

        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;

        lock (state.Gate)
        {
            var now = _timeProvider.GetUtcNow();
            if (state.Phase == AimdPressurePhase.Probing)
            {
                TransitionToHealthy(state);
                if (state.HasWaiters)
                {
                    DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
                }
            }
            else if (state.Phase == AimdPressurePhase.Recovering)
            {
                state.BlockedUntil = now;
                state.NextAllowedAt = now;
                if (state.HasWaiters)
                {
                    DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
                }
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);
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
        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;

        lock (state.Gate)
        {
            state.Generation++;
            state.ActivePermits = 0;
            state.RecentStartTimestamps.Clear();
            TransitionToHealthy(state);
            if (state.HasWaiters)
            {
                var now = _timeProvider.GetUtcNow();
                DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);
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

    internal void ReleasePermitInternal(string providerInstanceId, long leaseGeneration)
    {
        if (!_instances.TryGetValue(providerInstanceId, out var state))
        {
            return;
        }

        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;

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
                if (state.HasWaiters)
                {
                    var now = _timeProvider.GetUtcNow();
                    DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
                }
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);
    }

    internal void RecordSignalForGeneration(
        string providerInstanceId,
        AimdSignal signal,
        long? expectedGeneration)
    {
        var state = GetOrCreate(providerInstanceId);
        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;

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
                if (ApplySuccessSignal(state, now, signal.LaunchedAt) && state.HasWaiters)
                {
                    DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
                }
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);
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
        _instances.GetOrAdd(
            providerInstanceId,
            static (id, arg) => new InstanceState(arg.Governor, id, arg.Limit),
            (Governor: this, Limit: _options.MaxRecoveryWindow));

    private static bool CanAcquireBypassingQueueLocked(InstanceState state, TurnPriority priority) =>
        priority == TurnPriority.Foreground
            ? state.ForegroundWaiters.Count == 0
            : state.ForegroundWaiters.Count == 0 && state.BackgroundWaiters.Count == 0;

    private static Waiter EnqueueWaiterLocked(InstanceState state, TurnPriority priority, CancellationToken ct)
    {
        var waiter = new Waiter(state, priority, ct);
        if (priority == TurnPriority.Foreground)
        {
            state.ForegroundWaiters.Enqueue(waiter);
        }
        else
        {
            state.BackgroundWaiters.Enqueue(waiter);
        }

        return waiter;
    }

    private TimeSpan? DrainWaitersLocked(
        InstanceState state,
        DateTimeOffset now,
        ref GrantedWaiter firstGranted,
        ref List<GrantedWaiter>? extraGranted)
    {
        TimeSpan? nextDelay = null;

        while (state.HasWaiters)
        {
            // Foreground waiters always wake ahead of background waiters; FIFO within each priority class.
            ref WaiterQueue queue = ref (state.ForegroundWaiters.Count > 0
                ? ref state.ForegroundWaiters
                : ref state.BackgroundWaiters);

            var candidate = queue.Peek()!;
            if (candidate.Cancelled)
            {
                queue.Dequeue();
                continue;
            }

            if (TryAcquireCore(state, now, out var acquiredAt, out var generation, out var retryAfter))
            {
                queue.Dequeue();
                candidate.Dequeued = true;
                var granted = new GrantedWaiter(candidate, new RawPermit(acquiredAt, generation));
                if (firstGranted.Waiter is null)
                {
                    firstGranted = granted;
                }
                else
                {
                    extraGranted ??= [];
                    extraGranted.Add(granted);
                }

                continue;
            }

            nextDelay = retryAfter;
            break;
        }

        if (!state.HasWaiters)
        {
            DisposeWakeTimerLocked(state);
        }
        else if (nextDelay is { } delay && delay > TimeSpan.Zero)
        {
            EnsureWakeTimerLocked(state, now, delay);
        }
        else
        {
            DisarmWakeTimerLocked(state);
        }

        return nextDelay;
    }

    private void EnsureWakeTimerLocked(InstanceState state, DateTimeOffset now, TimeSpan delay)
    {
        var boundedDelay = delay > MaxSingleDelayChunk ? MaxSingleDelayChunk : delay;
        var targetAt = now + boundedDelay;

        if (state.WakeTimer is not null)
        {
            if (state.WakeTimerDueAt is { } existingDue && existingDue <= targetAt)
            {
                return;
            }

            state.WakeTimer.Change(boundedDelay, Timeout.InfiniteTimeSpan);
            state.WakeTimerDueAt = targetAt;
            return;
        }

        state.WakeTimerDueAt = targetAt;
        state.WakeTimer = _timeProvider.CreateTimer(
            static callbackState =>
            {
                var targetState = (InstanceState)callbackState!;
                targetState.Governor.OnTimerTick(targetState);
            },
            state,
            boundedDelay,
            Timeout.InfiniteTimeSpan);
    }

    private static void DisarmWakeTimerLocked(InstanceState state)
    {
        if (state.WakeTimer is not null && state.WakeTimerDueAt is not null)
        {
            state.WakeTimer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
            state.WakeTimerDueAt = null;
        }
    }

    private static void DisposeWakeTimerLocked(InstanceState state)
    {
        if (state.WakeTimer is { } timer)
        {
            state.WakeTimer = null;
            state.WakeTimerDueAt = null;
            timer.Dispose();
        }
    }

    private void OnTimerTick(InstanceState state)
    {
        GrantedWaiter firstGranted = default;
        List<GrantedWaiter>? extraGranted = null;

        lock (state.Gate)
        {
            state.WakeTimerDueAt = null;
            if (!state.HasWaiters)
            {
                DisposeWakeTimerLocked(state);
                return;
            }

            var now = _timeProvider.GetUtcNow();
            DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);
    }

    private static void CancelWaiter(Waiter waiter)
    {
        var state = waiter.State;
        bool shouldCancel;

        lock (state.Gate)
        {
            if (waiter.Dequeued)
            {
                shouldCancel = false;
            }
            else
            {
                ref WaiterQueue queue = ref (waiter.Priority == TurnPriority.Foreground
                    ? ref state.ForegroundWaiters
                    : ref state.BackgroundWaiters);
                queue.Remove(waiter);
                waiter.Cancelled = true;
                shouldCancel = true;

                if (!state.HasWaiters)
                {
                    DisposeWakeTimerLocked(state);
                }
            }
        }

        if (shouldCancel)
        {
            waiter.TrySetCanceled(waiter.Token);
        }
    }

    private static async ValueTask<PermitLease> AwaitWaiterWithCancellationAsync(
        Waiter waiter,
        CancellationToken ct)
    {
        var registration = ct.Register(
            static callbackState => CancelWaiter((Waiter)callbackState!),
            waiter);
        try
        {
            return await waiter.Task.ConfigureAwait(false);
        }
        finally
        {
            registration.Unregister();
        }
    }

    private void CompleteGrantedWaiters(
        GrantedWaiter firstGranted,
        List<GrantedWaiter>? extraGranted)
    {
        if (firstGranted.Waiter is not null)
        {
            var waiter = firstGranted.Waiter;
            waiter.TrySetResult(new PermitLease(
                this,
                waiter.State.ProviderInstanceId,
                firstGranted.Permit.AcquiredAt,
                firstGranted.Permit.Generation,
                waiter.Priority));
        }

        if (extraGranted is not null)
        {
            for (var i = 0; i < extraGranted.Count; i++)
            {
                var item = extraGranted[i];
                var waiter = item.Waiter;
                waiter.TrySetResult(new PermitLease(
                    this,
                    waiter.State.ProviderInstanceId,
                    item.Permit.AcquiredAt,
                    item.Permit.Generation,
                    waiter.Priority));
            }
        }
    }

    private readonly record struct RawPermit(DateTimeOffset AcquiredAt, long Generation);

    private readonly record struct GrantedWaiter(Waiter Waiter, RawPermit Permit);

    private sealed class Waiter : TaskCompletionSource<PermitLease>
    {
        public Waiter(InstanceState state, TurnPriority priority, CancellationToken token)
            : base(TaskCreationOptions.RunContinuationsAsynchronously)
        {
            State = state;
            Priority = priority;
            Token = token;
        }

        public InstanceState State { get; }
        public TurnPriority Priority { get; }
        public CancellationToken Token { get; }
        public Waiter? Prev;
        public Waiter? Next;
        public bool InQueue;
        public bool Dequeued;
        public bool Cancelled;
    }

    private struct WaiterQueue
    {
        public Waiter? Head;
        public Waiter? Tail;
        public int Count;

        public void Enqueue(Waiter waiter)
        {
            waiter.Prev = Tail;
            waiter.Next = null;
            waiter.InQueue = true;
            if (Tail is not null)
            {
                Tail.Next = waiter;
            }
            else
            {
                Head = waiter;
            }

            Tail = waiter;
            Count++;
        }

        public readonly Waiter? Peek() => Head;

        public Waiter Dequeue()
        {
            var waiter = Head!;
            Remove(waiter);
            return waiter;
        }

        public void Remove(Waiter waiter)
        {
            if (!waiter.InQueue)
            {
                return;
            }

            if (waiter.Prev is not null)
            {
                waiter.Prev.Next = waiter.Next;
            }
            else
            {
                Head = waiter.Next;
            }

            if (waiter.Next is not null)
            {
                waiter.Next.Prev = waiter.Prev;
            }
            else
            {
                Tail = waiter.Prev;
            }

            waiter.Prev = null;
            waiter.Next = null;
            waiter.InQueue = false;
            Count--;
        }
    }

    private sealed class InstanceState(AimdConcurrencyGovernor governor, string providerInstanceId, int initialLimit)
    {
        public AimdConcurrencyGovernor Governor { get; } = governor;
        public string ProviderInstanceId { get; } = providerInstanceId;
        public Lock Gate { get; } = new();
        public AimdPressurePhase Phase { get; set; } = AimdPressurePhase.Healthy;
        public int Limit { get; set; } = initialLimit;
        public int ActivePermits { get; set; }
        public DateTimeOffset? BlockedUntil { get; set; }
        public DateTimeOffset? NextAllowedAt { get; set; }
        public DateTimeOffset? ReducedAt { get; set; }
        public long Generation { get; set; }
        public Queue<DateTimeOffset> RecentStartTimestamps { get; } = new();
        public WaiterQueue ForegroundWaiters;
        public WaiterQueue BackgroundWaiters;
        public ITimer? WakeTimer { get; set; }
        public DateTimeOffset? WakeTimerDueAt { get; set; }

        public bool HasWaiters => ForegroundWaiters.Count > 0 || BackgroundWaiters.Count > 0;
    }
}
