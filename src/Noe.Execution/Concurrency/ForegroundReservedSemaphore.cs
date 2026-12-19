namespace Noe.Execution.Concurrency;

/// <summary>
/// Turn priority class for <see cref="ForegroundReservedSemaphore"/>.
/// </summary>
public enum TurnPriority
{
    Background = 0,
    Foreground = 1,
}

/// <summary>
/// Lease representing a turn slot acquired from <see cref="ForegroundReservedSemaphore"/>.
/// Supports <see cref="ReleaseWhileWaitingForChildren"/> so a waiting parent releases its
/// turn slot while delegated children run.
/// </summary>
public sealed class SemaphoreLease : IAsyncDisposable, IDisposable
{
    private readonly ForegroundReservedSemaphore _semaphore;
    private readonly Lock _stateLock = new();
    private bool _isHeld;
    private bool _isWaitingForChildren;
    private bool _isDisposed;

    internal SemaphoreLease(ForegroundReservedSemaphore semaphore, TurnPriority priority)
    {
        _semaphore = semaphore;
        Priority = priority;
        _isHeld = true;
    }

    public TurnPriority Priority { get; }

    public bool IsHeld
    {
        get
        {
            lock (_stateLock)
            {
                return _isHeld;
            }
        }
    }

    public bool IsWaitingForChildren
    {
        get
        {
            lock (_stateLock)
            {
                return _isWaitingForChildren;
            }
        }
    }

    public bool IsDisposed
    {
        get
        {
            lock (_stateLock)
            {
                return _isDisposed;
            }
        }
    }

    /// <summary>
    /// Releases the held turn permit while waiting for delegated child turns. Idempotent.
    /// </summary>
    public void ReleaseWhileWaitingForChildren()
    {
        bool shouldRelease;
        lock (_stateLock)
        {
            if (_isDisposed)
            {
                return;
            }

            _isWaitingForChildren = true;
            if (!_isHeld)
            {
                return;
            }

            _isHeld = false;
            shouldRelease = true;
        }

        if (shouldRelease)
        {
            _semaphore.ReleaseInternal(Priority);
        }
    }

    /// <summary>
    /// Re-acquires a turn permit when the parent resumes after delegated children complete.
    /// </summary>
    public async ValueTask ReacquireAfterChildrenAsync(CancellationToken ct = default)
    {
        lock (_stateLock)
        {
            ObjectDisposedException.ThrowIf(_isDisposed, this);
            if (_isHeld)
            {
                _isWaitingForChildren = false;
                return;
            }
        }

        using var reacquired = await _semaphore.AcquireAsync(Priority, ct).ConfigureAwait(false);
        bool keepOwnership = false;

        lock (_stateLock)
        {
            if (!_isDisposed && !_isHeld)
            {
                // Transfer ownership from the temporary lease to this lease.
                if (reacquired.TryTransferOwnership())
                {
                    _isHeld = true;
                    _isWaitingForChildren = false;
                    keepOwnership = true;
                }
            }
        }

        if (!keepOwnership)
        {
            ObjectDisposedException.ThrowIf(IsDisposed, this);
        }
    }

    public void Dispose()
    {
        bool shouldRelease = false;
        lock (_stateLock)
        {
            if (_isDisposed)
            {
                return;
            }

            _isDisposed = true;
            _isWaitingForChildren = false;
            if (_isHeld)
            {
                _isHeld = false;
                shouldRelease = true;
            }
        }

        if (shouldRelease)
        {
            _semaphore.ReleaseInternal(Priority);
        }
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }

    private bool TryTransferOwnership()
    {
        lock (_stateLock)
        {
            if (_isDisposed || !_isHeld)
            {
                return false;
            }

            _isHeld = false;
            _isDisposed = true;
            return true;
        }
    }
}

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
    private readonly LinkedList<Waiter> _foregroundWaiters = new();
    private readonly LinkedList<Waiter> _backgroundWaiters = new();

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
                if (_foregroundWaiters.Count > 0)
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
                return _foregroundWaiters.Count;
            }
        }
    }

    public int QueuedBackground
    {
        get
        {
            lock (_gate)
            {
                return _backgroundWaiters.Count;
            }
        }
    }

    public int QueuedTotal
    {
        get
        {
            lock (_gate)
            {
                return _foregroundWaiters.Count + _backgroundWaiters.Count;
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

            waiter = EnqueueWaiterLocked(priority);
        }

        return new ValueTask<SemaphoreLease>(AwaitWaiterAsync(waiter, ct));
    }

    /// <summary>
    /// Attempts to acquire a permit within <paramref name="timeout"/> (measured using the injected
    /// <see cref="TimeProvider"/>). Returns <see langword="null"/> if the timeout elapses before admission.
    /// </summary>
    public async ValueTask<SemaphoreLease?> TryAcquireAsync(
        TurnPriority priority,
        TimeSpan timeout,
        CancellationToken ct = default)
    {
        if (timeout < TimeSpan.Zero && timeout != Timeout.InfiniteTimeSpan)
        {
            throw new ArgumentOutOfRangeException(nameof(timeout), timeout, "Timeout cannot be negative.");
        }

        ct.ThrowIfCancellationRequested();

        if (TryAcquire(priority, out var immediate))
        {
            return immediate;
        }

        if (timeout == TimeSpan.Zero)
        {
            return null;
        }

        if (timeout == Timeout.InfiniteTimeSpan)
        {
            return await AcquireAsync(priority, ct).ConfigureAwait(false);
        }

        Waiter waiter;
        lock (_gate)
        {
            if (CanAcquireImmediatelyLocked(priority))
            {
                GrantPermitLocked(priority);
                return new SemaphoreLease(this, priority);
            }

            waiter = EnqueueWaiterLocked(priority);
        }

        var waiterTask = waiter.Completion.Task;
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
                            var (semaphore, targetWaiter, token) = ((ForegroundReservedSemaphore, Waiter, CancellationToken))state!;
                            semaphore.CancelOrReclaimWaiter(targetWaiter, token, reclaimIfAlreadyGranted: false);
                        },
                        (this, waiter, ct));
                }

                timer = _timeProvider.CreateTimer(
                    static state =>
                    {
                        var (semaphore, targetWaiter) = ((ForegroundReservedSemaphore, Waiter))state!;
                        semaphore.TimeoutWaiter(targetWaiter);
                    },
                    (this, waiter),
                    timeout,
                    Timeout.InfiniteTimeSpan);
            }
            catch
            {
                CancelOrReclaimWaiter(waiter, ct, reclaimIfAlreadyGranted: true);
                throw;
            }

            lease = await waiterTask.ConfigureAwait(false);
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
            while (_foregroundWaiters.Count > 0 && CanGrantForegroundLocked())
            {
                var node = _foregroundWaiters.First!;
                _foregroundWaiters.RemoveFirst();
                var candidate = node.Value;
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
                while (_backgroundWaiters.Count > 0 && CanGrantBackgroundLocked())
                {
                    var node = _backgroundWaiters.First!;
                    _backgroundWaiters.RemoveFirst();
                    var candidate = node.Value;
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
            if (!grantedWaiter.Completion.TrySetResult(grantedLease))
            {
                // Waiter raced with cancellation after dequeue — reclaim the permit cleanly.
                grantedLease.Dispose();
            }
        }
    }

    private async Task<SemaphoreLease> AwaitWaiterAsync(Waiter waiter, CancellationToken ct)
    {
        if (!ct.CanBeCanceled)
        {
            return (await waiter.Completion.Task.ConfigureAwait(false))!;
        }

        var registration = ct.Register(
            static state =>
            {
                var (semaphore, targetWaiter, token) = ((ForegroundReservedSemaphore, Waiter, CancellationToken))state!;
                semaphore.CancelOrReclaimWaiter(targetWaiter, token, reclaimIfAlreadyGranted: false);
            },
            (this, waiter, ct));

        try
        {
            return (await waiter.Completion.Task.ConfigureAwait(false))!;
        }
        finally
        {
            registration.Unregister();
        }
    }

    private void TimeoutWaiter(Waiter waiter)
    {
        lock (_gate)
        {
            if (!waiter.Granted && waiter.Node is { List: not null } node)
            {
                node.List.Remove(node);
                waiter.Cancelled = true;
            }
        }

        // Atomically race ReleaseInternal's TrySetResult(lease) and ct's TrySetCanceled(ct):
        // - If TrySetResult(null) wins, ReleaseInternal sees TrySetResult(lease) == false and disposes the lease.
        // - If TrySetResult(lease) already won, the caller receives the valid lease cleanly (zero leak).
        waiter.Completion.TrySetResult(null);
    }

    private void CancelOrReclaimWaiter(Waiter waiter, CancellationToken ct, bool reclaimIfAlreadyGranted)
    {
        lock (_gate)
        {
            if (!waiter.Granted && waiter.Node is { List: not null } node)
            {
                node.List.Remove(node);
                waiter.Cancelled = true;
            }
        }

        // Atomically race ReleaseInternal's TrySetResult:
        // - If TrySetCanceled wins, ReleaseInternal sees TrySetResult == false and disposes the lease.
        // - If TrySetResult already won and caller is discarding the task (timeout), dispose it here.
        bool cancelled = ct.IsCancellationRequested
            ? waiter.Completion.TrySetCanceled(ct)
            : waiter.Completion.TrySetCanceled();

        if (!cancelled && reclaimIfAlreadyGranted && waiter.Completion.Task.IsCompletedSuccessfully)
        {
            waiter.Completion.Task.Result?.Dispose();
        }
    }

    private bool CanAcquireImmediatelyLocked(TurnPriority priority) =>
        priority == TurnPriority.Foreground
            ? _foregroundWaiters.Count == 0 && CanGrantForegroundLocked()
            : _foregroundWaiters.Count == 0 && _backgroundWaiters.Count == 0 && CanGrantBackgroundLocked();

    private bool CanGrantForegroundLocked() =>
        (_activeForeground + _activeBackground) < MaxPermits;

    private bool CanGrantBackgroundLocked() =>
        _foregroundWaiters.Count == 0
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

    private Waiter EnqueueWaiterLocked(TurnPriority priority)
    {
        var waiter = new Waiter(priority);
        var queue = priority == TurnPriority.Foreground ? _foregroundWaiters : _backgroundWaiters;
        waiter.Node = queue.AddLast(waiter);
        return waiter;
    }

    private sealed class Waiter(TurnPriority priority)
    {
        public TurnPriority Priority { get; } = priority;
        public TaskCompletionSource<SemaphoreLease?> Completion { get; } =
            new(TaskCreationOptions.RunContinuationsAsynchronously);
        public LinkedListNode<Waiter>? Node { get; set; }
        public bool Granted { get; set; }
        public bool Cancelled { get; set; }
    }
}
