namespace Noe.Execution.Concurrency;

/// <summary>
/// Lease representing a concurrency permit acquired from <see cref="AimdConcurrencyGovernor"/>.
/// Supports <see cref="ReleaseWhileWaitingForChildren"/> so a parent waiting on delegated
/// subagents never holds a concurrency permit, and <see cref="ReacquireAfterChildrenAsync"/>
/// when the parent resumes execution.
/// </summary>
public sealed class PermitLease : IAsyncDisposable, IDisposable
{
    private readonly AimdConcurrencyGovernor _governor;
    private readonly TurnPriority _priority;
    private readonly Lock _stateLock = new();
    private DateTimeOffset _acquiredAt;
    private long _generation;
    private bool _isHeld;
    private bool _isWaitingForChildren;
    private bool _isDisposed;

    internal PermitLease(
        AimdConcurrencyGovernor governor,
        string providerInstanceId,
        DateTimeOffset acquiredAt,
        long generation,
        TurnPriority priority = TurnPriority.Background)
    {
        _governor = governor;
        _priority = priority;
        ProviderInstanceId = providerInstanceId;
        _acquiredAt = acquiredAt;
        _generation = generation;
        _isHeld = true;
    }

    public string ProviderInstanceId { get; }

    public DateTimeOffset AcquiredAt
    {
        get
        {
            lock (_stateLock)
            {
                return _acquiredAt;
            }
        }
    }

    public long Generation
    {
        get
        {
            lock (_stateLock)
            {
                return _generation;
            }
        }
    }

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
    /// Immediately releases the active concurrency permit while keeping this logical lease alive
    /// for a parent turn waiting on delegated child tasks. Idempotent.
    /// </summary>
    public void ReleaseWhileWaitingForChildren()
    {
        long releaseGeneration;
        lock (_stateLock)
        {
            if (_isDisposed || !_isHeld)
            {
                if (!_isDisposed)
                {
                    _isWaitingForChildren = true;
                }

                return;
            }

            _isHeld = false;
            _isWaitingForChildren = true;
            releaseGeneration = _generation;
        }

        _governor.ReleasePermitInternal(ProviderInstanceId, releaseGeneration);
    }

    /// <summary>
    /// Re-acquires a concurrency permit after delegated children finish.
    /// If the lease already holds a permit, completes immediately without acquiring a duplicate.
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

        using var reacquired = await _governor
            .AcquireAsync(ProviderInstanceId, _priority, ct)
            .ConfigureAwait(false);

        bool keepOwnership = false;
        lock (_stateLock)
        {
            if (!_isDisposed && !_isHeld && reacquired.TryTransferOwnership(out var acquiredAt, out var generation))
            {
                _acquiredAt = acquiredAt;
                _generation = generation;
                _isHeld = true;
                _isWaitingForChildren = false;
                keepOwnership = true;
            }
        }

        if (!keepOwnership)
        {
            ObjectDisposedException.ThrowIf(IsDisposed, this);
        }
    }

    /// <summary>
    /// Reports a successful provider outcome associated with this lease's launch timestamp and generation.
    /// </summary>
    public void ReportSuccess()
    {
        DateTimeOffset acquiredAt;
        long generation;
        lock (_stateLock)
        {
            acquiredAt = _acquiredAt;
            generation = _generation;
        }

        _governor.RecordSignalForGeneration(
            ProviderInstanceId,
            AimdSignal.Success(acquiredAt),
            generation);
    }

    /// <summary>
    /// Reports a pressure or outcome signal associated with this lease's launch timestamp and generation.
    /// </summary>
    public void ReportOutcome(AimdSignal signal)
    {
        ArgumentNullException.ThrowIfNull(signal);

        DateTimeOffset acquiredAt;
        long generation;
        lock (_stateLock)
        {
            acquiredAt = _acquiredAt;
            generation = _generation;
        }

        var stamped = signal.LaunchedAt is null
            ? signal with { LaunchedAt = acquiredAt }
            : signal;

        _governor.RecordSignalForGeneration(ProviderInstanceId, stamped, generation);
    }

    public void Dispose()
    {
        long? releaseGeneration = null;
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
                releaseGeneration = _generation;
            }
        }

        if (releaseGeneration is { } gen)
        {
            _governor.ReleasePermitInternal(ProviderInstanceId, gen);
        }
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }

    private bool TryTransferOwnership(out DateTimeOffset acquiredAt, out long generation)
    {
        lock (_stateLock)
        {
            if (_isDisposed || !_isHeld)
            {
                acquiredAt = default;
                generation = 0;
                return false;
            }

            acquiredAt = _acquiredAt;
            generation = _generation;
            _isHeld = false;
            _isDisposed = true;
            return true;
        }
    }
}
