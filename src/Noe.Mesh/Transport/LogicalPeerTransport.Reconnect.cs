namespace Noe.Mesh.Transport;

public sealed partial class LogicalPeerTransport
{
    /// <summary>
    /// Cancels any active reconnect loop immediately when the peer transitions to a suppressed state.
    /// </summary>
    public void NotifyPeerStateChanged()
    {
        if (!_stateChecker.SuppressesReconnect(Remote.PeerId))
            return;

        CancellationTokenSource? cts;
        lock (_stateGate)
        {
            cts = _reconnectCts;
            _reconnectCts = null;
        }

        if (cts is not null)
        {
            Interlocked.Increment(ref _suppressedReconnects);
            TryCancelAndDispose(cts);
        }
    }

    /// <summary>
    /// Computes exponential backoff delay (250 ms → 30 s cap by default) with bounded jitter.
    /// </summary>
    public TimeSpan ComputeReconnectDelay(int attemptIndex)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(attemptIndex);
        double baseMs = _options.InitialReconnectDelay.TotalMilliseconds;
        double capMs = _options.MaxReconnectDelay.TotalMilliseconds;
        double rawMs = attemptIndex >= 30
            ? capMs
            : Math.Min(capMs, baseMs * Math.Pow(2, attemptIndex));

        double jitterRatio = Math.Clamp(_options.BackoffJitterRatio, 0.0, 1.0);
        if (jitterRatio > 0)
        {
            double sample = (_options.JitterSource ?? (() => Random.Shared.NextDouble()))();
            double factor = 1.0 + ((sample * 2.0) - 1.0) * jitterRatio;
            rawMs = Math.Clamp(rawMs * factor, 0.0, capMs);
        }

        return TimeSpan.FromMilliseconds(rawMs);
    }

    private async Task RunReconnectLoopAsync(long loopVersion, CancellationTokenSource loopCts, CancellationToken ct)
    {
        int attempt = 0;
        while (!ct.IsCancellationRequested)
        {
            if (_stateChecker.SuppressesReconnect(Remote.PeerId))
            {
                Interlocked.Increment(ref _suppressedReconnects);
                return;
            }

            if (_options.MaxReconnectAttempts > 0 && attempt >= _options.MaxReconnectAttempts)
                return;

            lock (_stateGate)
            {
                if (!IsCurrentDialLocked(loopVersion, loopCts))
                    return;
            }
            var delay = ComputeReconnectDelay(attempt);

            try
            {
                if (delay > TimeSpan.Zero)
                    await Task.Delay(delay, _timeProvider, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                return;
            }

            if (_stateChecker.SuppressesReconnect(Remote.PeerId))
            {
                Interlocked.Increment(ref _suppressedReconnects);
                return;
            }

            long nextGen;
            lock (_stateGate)
            {
                if (ct.IsCancellationRequested || !IsCurrentDialLocked(loopVersion, loopCts))
                    return;
                // An inbound candidate is still initializing. Successful initialization
                // cancels this loop, failure must leave another dial possible.
                if (_activeChannel is { IsClosed: false })
                    continue;
                attempt++;
                _connectionGeneration = checked(_connectionGeneration + 1);
                nextGen = _connectionGeneration;
            }

            try
            {
                if (await DialAndAttachAsync(nextGen, loopVersion, ct, loopCts).ConfigureAwait(false))
                    return;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                return;
            }
            catch (Exception)
            {
                // Continue exponential backoff while peer remains Active.
            }
        }
    }

    private void ReconnectIfPendingLocked()
    {
        foreach (var state in _streamStates)
        {
            if (state.Pending.Count != 0)
            {
                StartReconnectLocked();
                return;
            }
        }
    }

    private void StartReconnectLocked()
    {
        if (!_options.AutoReconnect || _disposeCts.IsCancellationRequested)
            return;
        if (_reconnectCts is not null)
        {
            if (_reconnectTask is { IsCompleted: false })
                return;
            _reconnectCts.Dispose();
            _reconnectCts = null;
        }

        if (_stateChecker.SuppressesReconnect(_remote.PeerId))
        {
            Interlocked.Increment(ref _suppressedReconnects);
            return;
        }

        // Detach clears the source under this gate before cancellation runs. A stale
        // loop must never pick up the version of the close that superseded it.
        long version = _detachVersion;
        var source = _reconnectCts = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
        var token = source.Token;
        _reconnectTask = Task.Run(() => RunReconnectLoopAsync(version, source, token), CancellationToken.None);
    }

    private static void TryCancel(CancellationTokenSource? cts)
    {
        if (cts is null)
            return;
        try
        {
            cts.Cancel();
        }
        catch (ObjectDisposedException)
        {
        }
    }

    private static void TryCancelAndDispose(CancellationTokenSource cts)
    {
        TryCancel(cts);
        try
        {
            cts.Dispose();
        }
        catch (ObjectDisposedException)
        {
        }
    }
}
