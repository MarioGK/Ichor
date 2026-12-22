namespace Noe.Execution.Concurrency;

/// <summary>
/// Concurrency semaphore wrapping the <c>turns</c> lane hard cap (default 64) that strictly
/// reserves the last <c>reservedForForeground</c> (default 1) permit(s) for foreground human
/// turns so background subagent bursts (e.g., 96 background agents) can never starve a human message
/// (Astra M23). Foreground waiters always wake ahead of background waiters.
/// </summary>
public sealed class ForegroundReservedSemaphore
{
    public const int DefaultMaxPermits = 64;
    public const int DefaultReservedForForeground = 1;

    private readonly Lock _gate = new();
    private readonly TimeProvider _timeProvider;
    private PriorityWaiterQueue<Waiter> _waiters;

    private int _activeForeground;
    private int _activeBackground;

    public ForegroundReservedSemaphore(
        int maxPermits = DefaultMaxPermits,
        int reservedForForeground = DefaultReservedForForeground,
        TimeProvider? timeProvider = null)
    {
        if (maxPermits < 1)
        {
            throw new ArgumentOutOfRangeException(
                nameof(maxPermits),
                maxPermits,
                "maxPermits must be at least 1.");
        }

        if (reservedForForeground < 0 || reservedForForeground > maxPermits)
        {
            throw new ArgumentOutOfRangeException(
                nameof(reservedForForeground),
                reservedForForeground,
                $"reservedForForeground must be between 0 and maxPermits ({maxPermits}).");
        }

        MaxPermits = maxPermits;
        ReservedForForeground = reservedForForeground;
        MaxBackgroundPermits = maxPermits - reservedForForeground;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public int MaxPermits { get; }
    public int ReservedForForeground { get; }
    public int MaxBackgroundPermits { get; }

    public int ActiveForeground
    {
        get
        {
            lock (_gate)
            {
                return _activeForeground;
            }
        }
    }

    public int ActiveBackground
    {
        get
        {
            lock (_gate)
            {
                return _activeBackground;
            }
        }
    }

    public int ActiveTotal
    {
        get
        {
            lock (_gate)
            {
                return _activeForeground + _activeBackground;
            }
        }
    }

    public int AvailableForForeground
    {
        get
        {
            lock (_gate)
            {
                return MaxPermits - (_activeForeground + _activeBackground);
            }
        }
    }

    public int AvailableForBackground
    {
        get
        {
            lock (_gate)
            {
                if (_waiters.ForegroundCount > 0)
                {
                    return 0;
                }

                var totalFree = MaxPermits - (_activeForeground + _activeBackground);
                var bgFree = MaxBackgroundPermits - _activeBackground;
                return Math.Max(0, Math.Min(totalFree, bgFree));
            }
        }
    }

    public int QueuedForeground
    {
        get
        {
            lock (_gate)
            {
                return _waiters.ForegroundCount;
            }
        }
    }

    public int QueuedBackground
    {
        get
        {
            lock (_gate)
            {
                return _waiters.BackgroundCount;
            }
        }
    }

    public int QueuedTotal
    {
        get
        {
            lock (_gate)
            {
                return _waiters.TotalCount;
            }
        }
    }

    /// <summary>
    /// Attempts to acquire a permit immediately without queueing.
    /// </summary>
    public bool TryAcquire(TurnPriority priority, out SemaphoreLease? lease)
    {
        lock (_gate)
        {
            if (CanAcquireImmediatelyLocked(priority))
            {
                GrantPermitLocked(priority);
                lease = new SemaphoreLease(this, priority);
                return true;
            }

            lease = null;
            return false;
        }
    }

    /// <summary>
    /// Acquires a permit asynchronously, queueing in FIFO order within the caller's priority class.
    /// Foreground turns always claim reserved permits and wake ahead of background turns.
    /// </summary>
    public ValueTask<SemaphoreLease> AcquireAsync(TurnPriority priority, CancellationToken ct = default)
    {
        if (ct.IsCancellationRequested)
        {
            return ValueTask.FromCanceled<SemaphoreLease>(ct);
        }

        Waiter waiter;
        lock (_gate)
        {
            if (CanAcquireImmediatelyLocked(priority))
            {
                GrantPermitLocked(priority);
                return ValueTask.FromResult(new SemaphoreLease(this, priority));
            }

            waiter = EnqueueWaiterLocked(priority, ct);
        }

        return AwaitWaiterAsync(waiter, ct);
    }

    /// <summary>
    /// Attempts to acquire a permit within <paramref name="timeout"/> (measured using the injected
    /// <see cref="TimeProvider"/>). Returns <see langword="null"/> if the timeout elapses before admission.
    /// </summary>
    public ValueTask<SemaphoreLease?> TryAcquireAsync(
        TurnPriority priority,
        TimeSpan timeout,
        CancellationToken ct = default)
    {
        if (timeout < TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan)
        {
            throw new ArgumentOutOfRangeException(nameof(timeout), timeout, "Timeout cannot be negative.");
        }

        if (ct.IsCancellationRequested)
        {
            return ValueTask.FromCanceled<SemaphoreLease?>(ct);
        }

        Waiter waiter;
        lock (_gate)
        {
            if (CanAcquireImmediatelyLocked(priority))
            {
                GrantPermitLocked(priority);
                return ValueTask.FromResult<SemaphoreLease?>(new SemaphoreLease(this, priority));
            }

            if (timeout == TimeSpan.Zero)
            {
                return ValueTask.FromResult<SemaphoreLease?>(null);
            }

            waiter = EnqueueWaiterLocked(priority, ct);
        }

        if (timeout == Timeout.InfiniteTimeSpan)
        {
            return AwaitWaiterNullableAsync(waiter, ct);
        }

        return TryAcquireTimedSlowAsync(waiter, timeout, ct);
    }

    internal void ReleaseInternal(TurnPriority releasedPriority)
    {
        SemaphoreLease? grantedLease = null;
        Waiter? grantedWaiter = null;

        lock (_gate)
        {
            if (releasedPriority == TurnPriority.Foreground)
            {
                if (_activeForeground > 0)
                {
                    _activeForeground--;
                }
            }
            else
            {
                if (_activeBackground > 0)
                {
                    _activeBackground--;
                }
            }

            // Always prefer queued foreground turns over background turns.
            while (_waiters.ForegroundCount > 0 && CanGrantForegroundLocked())
            {
                var candidate = _waiters.Foreground.Dequeue();
                if (candidate.Cancelled)
                {
                    continue;
                }

                _activeForeground++;
                candidate.Granted = true;
                grantedWaiter = candidate;
                grantedLease = new SemaphoreLease(this, TurnPriority.Foreground);
                break;
            }

            if (grantedWaiter is null)
            {
                while (_waiters.BackgroundCount > 0 && CanGrantBackgroundLocked())
                {
                    var candidate = _waiters.Background.Dequeue();
                    if (candidate.Cancelled)
                    {
                        continue;
                    }

                    _activeBackground++;
                    candidate.Granted = true;
                    grantedWaiter = candidate;
                    grantedLease = new SemaphoreLease(this, TurnPriority.Background);
                    break;
                }
            }
        }

        if (grantedWaiter is not null && grantedLease is not null)
        {
            if (!grantedWaiter.TrySetResult(grantedLease))
            {
                // Waiter raced with cancellation/timeout after dequeue — reclaim the permit cleanly.
                grantedLease.Dispose();
            }
        }
    }

    private async ValueTask<SemaphoreLease> AwaitWaiterAsync(Waiter waiter, CancellationToken ct)
    {
        if (!ct.CanBeCanceled)
        {
            return (await waiter.Task.ConfigureAwait(false))!;
        }

        var registration = ct.Register(
            static state =>
            {
                var target = (Waiter)state!;
                target.Owner.CancelOrReclaimWaiter(target, target.Token, reclaimIfAlreadyGranted: false);
            },
            waiter);

        try
        {
            return (await waiter.Task.ConfigureAwait(false))!;
        }
        finally
        {
            registration.Unregister();
        }
    }

    private async ValueTask<SemaphoreLease?> AwaitWaiterNullableAsync(Waiter waiter, CancellationToken ct)
    {
        if (!ct.CanBeCanceled)
        {
            return await waiter.Task.ConfigureAwait(false);
        }

        var registration = ct.Register(
            static state =>
            {
                var target = (Waiter)state!;
                target.Owner.CancelOrReclaimWaiter(target, target.Token, reclaimIfAlreadyGranted: false);
            },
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

    private async ValueTask<SemaphoreLease?> TryAcquireTimedSlowAsync(
        Waiter waiter,
        TimeSpan timeout,
        CancellationToken ct)
    {
        CancellationTokenRegistration ctReg = default;
        ITimer? timer = null;
        SemaphoreLease? lease;
        try
        {
            try
            {
                if (ct.CanBeCanceled)
                {
                    ctReg = ct.Register(
                        static state =>
                        {
                            var target = (Waiter)state!;
                            target.Owner.CancelOrReclaimWaiter(target, target.Token, reclaimIfAlreadyGranted: false);
                        },
                        waiter);
                }

                timer = _timeProvider.CreateTimer(
                    static state =>
                    {
                        var target = (Waiter)state!;
                        target.Owner.TimeoutWaiter(target);
                    },
                    waiter,
                    timeout,
                    Timeout.InfiniteTimeSpan);
            }
            catch
            {
                CancelOrReclaimWaiter(waiter, ct, reclaimIfAlreadyGranted: true);
                throw;
            }

            lease = await waiter.Task.ConfigureAwait(false);
        }
        finally
        {
            timer?.Dispose();
            ctReg.Unregister();
        }

        if (lease is null)
        {
            ct.ThrowIfCancellationRequested();
        }

        return lease;
    }

    private void TimeoutWaiter(Waiter waiter)
    {
        lock (_gate)
        {
            if (!waiter.Granted && waiter.InQueue)
            {
                _waiters.Remove(waiter, waiter.Priority);
                waiter.Cancelled = true;
            }
        }

        // Atomically race ReleaseInternal's TrySetResult(lease) and ct's TrySetCanceled(ct):
        // - If TrySetResult(null) wins, ReleaseInternal sees TrySetResult(lease) == false and disposes the lease.
        // - If TrySetResult(lease) already won, the caller receives the valid lease cleanly (zero leak).
        waiter.TrySetResult(null);
    }

    private void CancelOrReclaimWaiter(Waiter waiter, CancellationToken ct, bool reclaimIfAlreadyGranted)
    {
        lock (_gate)
        {
            if (!waiter.Granted && waiter.InQueue)
            {
                _waiters.Remove(waiter, waiter.Priority);
                waiter.Cancelled = true;
            }
        }

        bool cancelled = ct.IsCancellationRequested
            ? waiter.TrySetCanceled(ct)
            : waiter.TrySetCanceled();

        if (!cancelled && reclaimIfAlreadyGranted && waiter.Task.IsCompletedSuccessfully)
        {
            waiter.Task.Result?.Dispose();
        }
    }

    private bool CanAcquireImmediatelyLocked(TurnPriority priority) =>
        priority == TurnPriority.Foreground
            ? _waiters.ForegroundCount == 0 && CanGrantForegroundLocked()
            : !_waiters.HasWaiters && CanGrantBackgroundLocked();

    private bool CanGrantForegroundLocked() =>
        (_activeForeground + _activeBackground) < MaxPermits;

    private bool CanGrantBackgroundLocked() =>
        _waiters.ForegroundCount == 0
        && (_activeForeground + _activeBackground) < MaxPermits
        && _activeBackground < MaxBackgroundPermits;

    private void GrantPermitLocked(TurnPriority priority)
    {
        if (priority == TurnPriority.Foreground)
        {
            _activeForeground++;
        }
        else
        {
            _activeBackground++;
        }
    }

    private Waiter EnqueueWaiterLocked(TurnPriority priority, CancellationToken ct)
    {
        var waiter = new Waiter(this, priority, ct);
        _waiters.Enqueue(waiter, priority);
        return waiter;
    }

    private sealed class Waiter : TaskCompletionSource<SemaphoreLease?>, IIntrusiveWaiterNode<Waiter>
    {
        public Waiter(ForegroundReservedSemaphore owner, TurnPriority priority, CancellationToken token)
            : base(TaskCreationOptions.RunContinuationsAsynchronously)
        {
            Owner = owner;
            Priority = priority;
            Token = token;
        }

        public ForegroundReservedSemaphore Owner { get; }
        public TurnPriority Priority { get; }
        public CancellationToken Token { get; }
        public Waiter? Prev { get; set; }
        public Waiter? Next { get; set; }
        public bool InQueue { get; set; }
        public bool Granted { get; set; }
        public bool Cancelled { get; set; }
    }
}
