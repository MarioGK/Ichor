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
            if (state.Waiters.HasWaiters)
            {
                retryAfter = DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
            }
            else
            {
                retryAfter = null;
            }

            if (!state.Waiters.HasWaiters
                && state.Machine.TryAcquire(now, out acquiredAt, out generation, out retryAfter))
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
            if (state.Waiters.HasWaiters)
            {
                waitDelay = DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
            }

            if (state.Waiters.CanBypass(priority)
                && state.Machine.TryAcquire(now, out acquiredAt, out generation, out waitDelay))
            {
                acquired = true;
            }
            else
            {
                waiter = new Waiter(state, priority, ct);
                state.Waiters.Enqueue(waiter, priority);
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
            state.Machine.EnterProbing(_timeProvider.GetUtcNow());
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
            if (state.Machine.SignalQuotaOpened(now) && state.Waiters.HasWaiters)
            {
                DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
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
            state.Machine.Reset();
            if (state.Waiters.HasWaiters)
            {
                DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstGranted, ref extraGranted);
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
            return state.Machine.ToSnapshot(_timeProvider.GetUtcNow());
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
            if (state.Machine.ReleasePermit(leaseGeneration) && state.Waiters.HasWaiters)
            {
                DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstGranted, ref extraGranted);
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
            if (expectedGeneration is { } expected && state.Machine.Generation != expected)
            {
                // Stale outcome from before credential/login rotation.
                return;
            }

            var now = _timeProvider.GetUtcNow();
            state.Machine.PruneAndCheckIdleReset(now);

            if (signal.IsPressure)
            {
                state.Machine.ApplyPressureSignal(now, signal);
            }
            else if (state.Machine.ApplySuccessSignal(now, signal.LaunchedAt) && state.Waiters.HasWaiters)
            {
                DrainWaitersLocked(state, now, ref firstGranted, ref extraGranted);
            }
        }

        CompleteGrantedWaiters(firstGranted, extraGranted);
    }

    private InstanceState GetOrCreate(string providerInstanceId) =>
        _instances.GetOrAdd(
            providerInstanceId,
            static (id, arg) => new InstanceState(arg.Governor, id, arg.Options),
            (Governor: this, Options: _options));

    private TimeSpan? DrainWaitersLocked(
        InstanceState state,
        DateTimeOffset now,
        ref GrantedWaiter firstGranted,
        ref List<GrantedWaiter>? extraGranted)
    {
        TimeSpan? nextDelay = null;

        while (state.Waiters.HasWaiters)
        {
            var candidate = state.Waiters.PeekNext()!;
            if (candidate.Cancelled)
            {
                state.Waiters.DequeueNext();
                continue;
            }

            if (state.Machine.TryAcquire(now, out var acquiredAt, out var generation, out var retryAfter))
            {
                state.Waiters.DequeueNext();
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

        if (!state.Waiters.HasWaiters)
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
            if (!state.Waiters.HasWaiters)
            {
                DisposeWakeTimerLocked(state);
                return;
            }

            DrainWaitersLocked(state, _timeProvider.GetUtcNow(), ref firstGranted, ref extraGranted);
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
                state.Waiters.Remove(waiter, waiter.Priority);
                waiter.Cancelled = true;
                shouldCancel = true;

                if (!state.Waiters.HasWaiters)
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

    private sealed class Waiter : TaskCompletionSource<PermitLease>, IIntrusiveWaiterNode<Waiter>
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
        public Waiter? Prev { get; set; }
        public Waiter? Next { get; set; }
        public bool InQueue { get; set; }
        public bool Dequeued { get; set; }
        public bool Cancelled { get; set; }
    }

    private sealed class InstanceState(AimdConcurrencyGovernor governor, string providerInstanceId, AimdGovernorOptions options)
    {
        public AimdConcurrencyGovernor Governor { get; } = governor;
        public string ProviderInstanceId { get; } = providerInstanceId;
        public Lock Gate { get; } = new();
        public AimdStateMachine Machine { get; } = new(providerInstanceId, options);
        public PriorityWaiterQueue<Waiter> Waiters;
        public ITimer? WakeTimer { get; set; }
        public DateTimeOffset? WakeTimerDueAt { get; set; }
    }
}
