// Ported from CodeAlta (089bd434, BSD-2-Clause), Copyright (c) Alexandre Mutel.

namespace Noe.Upstream.Extract;

/// <summary>
/// Pausable, nestable execution deadline for tool calls that wait on user input without spending
/// their execution budget during the wait.
/// </summary>
public sealed class LiveToolTimeLimit : IDisposable
{
    private readonly Lock _gate = new();
    private readonly CancellationTokenSource _cancellation;
    private TimeSpan _left;
    private long _runningSince;
    private int _pauses;
    private bool _disposed;

    /// <summary>Starts a call time limit linked to <paramref name="cancellationToken"/>.</summary>
    /// <exception cref="ArgumentOutOfRangeException"><paramref name="limit"/> is negative.</exception>
    public LiveToolTimeLimit(TimeSpan limit, CancellationToken cancellationToken = default)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(limit, TimeSpan.Zero);
        _cancellation = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        _left = limit;
        _runningSince = Environment.TickCount64;
        _cancellation.CancelAfter(limit);
    }

    /// <summary>Gets the token canceled when the budget expires or the linked token is canceled.</summary>
    public CancellationToken Token => _cancellation.Token;

    /// <summary>Pauses the countdown until disposed. Calls may nest; countdown resumes after the last pause ends.</summary>
    public IDisposable Pause()
    {
        lock (_gate)
        {
            if (!_disposed && _pauses++ == 0)
            {
                _left -= TimeSpan.FromMilliseconds(Environment.TickCount64 - _runningSince);
                _cancellation.CancelAfter(Timeout.InfiniteTimeSpan);
            }
        }

        return new Resume(this);
    }

    /// <inheritdoc />
    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
        }

        _cancellation.Dispose();
    }

    private void Continue()
    {
        lock (_gate)
        {
            if (_disposed || --_pauses != 0)
            {
                return;
            }

            _runningSince = Environment.TickCount64;
            _cancellation.CancelAfter(_left > TimeSpan.Zero ? _left : TimeSpan.Zero);
        }
    }

    private sealed class Resume(LiveToolTimeLimit limit) : IDisposable
    {
        private LiveToolTimeLimit? _limit = limit;

        public void Dispose() => Interlocked.Exchange(ref _limit, null)?.Continue();
    }
}
