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
/// Lock-free lease representing a turn slot acquired from <see cref="ForegroundReservedSemaphore"/>.
/// Supports <see cref="ReleaseWhileWaitingForChildren"/> so a waiting parent releases its
/// turn slot while delegated children run.
/// </summary>
public sealed class SemaphoreLease : IAsyncDisposable, IDisposable
{
    private const int StateHeld = 0;
    private const int StateWaitingForChildren = 1;
    private const int StateDisposed = 2;

    private readonly ForegroundReservedSemaphore _semaphore;
    private int _state = StateHeld;

    internal SemaphoreLease(ForegroundReservedSemaphore semaphore, TurnPriority priority)
    {
        _semaphore = semaphore;
        Priority = priority;
    }

    public TurnPriority Priority { get; }

    public bool IsHeld => Volatile.Read(ref _state) == StateHeld;

    public bool IsWaitingForChildren => Volatile.Read(ref _state) == StateWaitingForChildren;

    public bool IsDisposed => Volatile.Read(ref _state) == StateDisposed;

    /// <summary>
    /// Releases the held turn permit while waiting for delegated child turns. Idempotent.
    /// </summary>
    public void ReleaseWhileWaitingForChildren()
    {
        if (Interlocked.CompareExchange(ref _state, StateWaitingForChildren, StateHeld) == StateHeld)
        {
            _semaphore.ReleaseInternal(Priority);
        }
    }

    /// <summary>
    /// Re-acquires a turn permit when the parent resumes after delegated children complete.
    /// </summary>
    public async ValueTask ReacquireAfterChildrenAsync(CancellationToken ct = default)
    {
        int current = Volatile.Read(ref _state);
        if (current == StateDisposed)
        {
            ObjectDisposedException.ThrowIf(true, this);
        }

        if (current == StateHeld)
        {
            return;
        }

        using var reacquired = await _semaphore.AcquireAsync(Priority, ct).ConfigureAwait(false);

        if (Interlocked.CompareExchange(ref _state, StateHeld, StateWaitingForChildren) == StateWaitingForChildren)
        {
            // Transfer ownership from the temporary local lease to this lease.
            reacquired.TryTransferOwnership();
            return;
        }

        ObjectDisposedException.ThrowIf(IsDisposed, this);
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _state, StateDisposed) == StateHeld)
        {
            _semaphore.ReleaseInternal(Priority);
        }
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }

    private bool TryTransferOwnership() =>
        Interlocked.CompareExchange(ref _state, StateDisposed, StateHeld) == StateHeld;
}
