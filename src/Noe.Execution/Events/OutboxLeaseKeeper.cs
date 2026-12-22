using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;

namespace Noe.Execution.Events;

public sealed partial class FourLaneOutbox
{
    /// <summary>Renews a lease's visibility every half period while it is held; signals when the lease is lost.</summary>
    private sealed class LeaseKeeper : IDisposable
    {
        private enum ExtendStatus { Extended, Lost, TransientFailure }

        private readonly INoeQueue _queue;
        private readonly QueueLease _lease;
        private readonly TimeSpan _visibility;
        private readonly TimeProvider _time;
        private readonly CancellationTokenSource _lost = new();
        private readonly ITimer _timer;
        private readonly Lock _extendLock = new();
        private Task<ExtendStatus>? _inFlightExtend;
        private long _expiresAtMs;
        private int _lostFlag;
        private int _disposed;

        public LeaseKeeper(INoeQueue queue, QueueLease lease, TimeSpan visibility, TimeProvider time)
        {
            _queue = queue;
            _lease = lease;
            _visibility = visibility;
            _time = time;
            _expiresAtMs = lease.LeaseExpiresAt.ToUnixTimeMilliseconds();
            var period = visibility / 2;
            _timer = time.CreateTimer(static state => ((LeaseKeeper)state!).Tick(), this, period, period);
        }

        public CancellationToken LostToken => _lost.Token;
        public bool Lost => Volatile.Read(ref _lostFlag) != 0;
        public DateTimeOffset ExpiresAt => DateTimeOffset.FromUnixTimeMilliseconds(Interlocked.Read(ref _expiresAtMs));

        public bool NeedsPreDispatchExtend(bool waitedForPermit)
        {
            if (waitedForPermit)
                return true;

            lock (_extendLock)
            {
                if (_inFlightExtend is not null)
                    return true;
            }

            long remainingMs = Interlocked.Read(ref _expiresAtMs) - _time.GetUtcNow().ToUnixTimeMilliseconds();
            long thresholdMs = (long)(_visibility.TotalMilliseconds / 2.0);
            return remainingMs <= thresholdMs;
        }

        public ValueTask<bool> EnsureValidBeforeDispatchAsync(CancellationToken ct) =>
            EnsureValidBeforeDispatchCoreAsync(forceExtend: true, waitedForPermit: true, ct);

        public ValueTask<bool> EnsureValidBeforeDispatchForWorkerAsync(bool freshlyDequeued, bool waitedForPermit, CancellationToken ct) =>
            EnsureValidBeforeDispatchCoreAsync(forceExtend: !freshlyDequeued, waitedForPermit, ct);

        private async ValueTask<bool> EnsureValidBeforeDispatchCoreAsync(bool forceExtend, bool waitedForPermit, CancellationToken ct)
        {
            if (Volatile.Read(ref _disposed) != 0 || Lost)
                return false;

            var now = _time.GetUtcNow();
            var expiresAt = ExpiresAt;
            if (expiresAt <= now)
            {
                await CancelLostAsync().ConfigureAwait(false);
                return false;
            }

            ct.ThrowIfCancellationRequested();

            // Fast path for freshly dequeued worker leases that acquired a permit without waiting
            // and still have ample remaining visibility (> half visibility window) with no in-flight tick:
            // avoid an unconditional pre-dispatch SQLite write transaction on every item.
            if (!forceExtend && !NeedsPreDispatchExtend(waitedForPermit))
                return true;

            Task<ExtendStatus> inFlight;
            TaskCompletionSource<ExtendStatus>? startedTcs = null;
            lock (_extendLock)
            {
                if (_disposed != 0 || Lost)
                    return false;

                if (_inFlightExtend is { } current)
                {
                    inFlight = current;
                }
                else
                {
                    startedTcs = new TaskCompletionSource<ExtendStatus>(TaskCreationOptions.RunContinuationsAsynchronously);
                    inFlight = _inFlightExtend = startedTcs.Task;
                }
            }

            ExtendStatus status = startedTcs is not null
                ? await ExtendCoreAsync(ct, startedTcs).ConfigureAwait(false)
                : await inFlight.WaitAsync(ct).ConfigureAwait(false);

            if (status == ExtendStatus.Extended)
            {
                if (Volatile.Read(ref _disposed) != 0 || Lost)
                    return false;
                if (ExpiresAt <= _time.GetUtcNow())
                {
                    await CancelLostAsync().ConfigureAwait(false);
                    return false;
                }
                return true;
            }

            if (status == ExtendStatus.TransientFailure)
                await CancelLostAsync().ConfigureAwait(false);

            return false;
        }

        private void Tick()
        {
            TaskCompletionSource<ExtendStatus> tcs;
            lock (_extendLock)
            {
                if (_disposed != 0 || _inFlightExtend is not null)
                    return;
                tcs = new TaskCompletionSource<ExtendStatus>(TaskCreationOptions.RunContinuationsAsynchronously);
                _inFlightExtend = tcs.Task;
            }

            _ = ExtendCoreAsync(CancellationToken.None, tcs);
        }

        private async Task<ExtendStatus> ExtendCoreAsync(CancellationToken ct, TaskCompletionSource<ExtendStatus> tcs)
        {
            ExtendStatus status = ExtendStatus.TransientFailure;
            CancellationToken? canceledBy = null;
            try
            {
                var attemptStartMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
                bool extended = await _queue.ExtendAsync(_lease, _visibility, ct).ConfigureAwait(false);
                if (extended)
                {
                    long nextExpiryMs = attemptStartMs + (long)_visibility.TotalMilliseconds;
                    UpdateExpiresAtMonotonic(nextExpiryMs);
                    status = ExtendStatus.Extended;
                    return status;
                }

                await CancelLostAsync().ConfigureAwait(false);
                status = ExtendStatus.Lost;
                return status;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                canceledBy = ct;
                throw;
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                // Transient renewal failure: Tick retries on the next interval; EnsureValidBeforeDispatchAsync fails closed.
                status = ExtendStatus.TransientFailure;
                return status;
            }
            finally
            {
                lock (_extendLock)
                {
                    _inFlightExtend = null;
                }

                if (canceledBy is { } token)
                    tcs.TrySetCanceled(token);
                else
                    tcs.TrySetResult(status);
            }
        }

        private void UpdateExpiresAtMonotonic(long candidateMs)
        {
            long current = Interlocked.Read(ref _expiresAtMs);
            while (candidateMs > current)
            {
                long observed = Interlocked.CompareExchange(ref _expiresAtMs, candidateMs, current);
                if (observed == current)
                    return;
                current = observed;
            }
        }

        private async ValueTask CancelLostAsync()
        {
            Interlocked.Exchange(ref _lostFlag, 1);
            if (Volatile.Read(ref _disposed) != 0)
                return;
            try
            {
                await _lost.CancelAsync().ConfigureAwait(false);
            }
            catch (ObjectDisposedException)
            {
                // Disposed concurrently.
            }
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0)
                return;
            _timer.Dispose();
            _lost.Dispose();
        }
    }
}
