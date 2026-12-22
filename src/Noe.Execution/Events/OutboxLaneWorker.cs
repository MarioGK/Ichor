using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// Consumer of one <c>effects</c> lane. It holds at most <c>HardCap + MaxWaitingLeasesPerLane</c> leases at once,
/// dispatches each through <see cref="FourLaneOutbox.ProcessDequeuedLeaseAsync"/> (which enforces the lane's permits), and
/// relies on the queue engine's "one in flight per ordering key" rule for per-thread FIFO.
/// </summary>
public sealed class OutboxLaneWorker
{
    private static readonly TimeSpan ConsumeRetryDelay = TimeSpan.FromSeconds(1);

    private readonly FourLaneOutbox _outbox;
    private readonly OutboxLaneLimits _limits;

    internal OutboxLaneWorker(FourLaneOutbox outbox, OutboxLaneLimits limits, QueueLane lane)
    {
        _outbox = outbox;
        _limits = limits;
        Lane = lane;
    }

    public QueueLane Lane { get; }

    /// <summary>Runs until <paramref name="ct"/> is cancelled, then waits for in-flight dispatches to finish.</summary>
    public async Task RunAsync(CancellationToken ct)
    {
        int capacity = _limits.HardCap + _outbox.Options.MaxWaitingLeasesPerLane;
        using var intake = new SemaphoreSlim(capacity, capacity);
        var singleConsume = new ConsumeOptions
        {
            MaxBatch = 1,
            VisibilityTimeout = _outbox.Options.VisibilityTimeout,
            OwnerId = $"{_outbox.Incarnation.Id:N}:{OutboxEnvelope.LaneName(Lane)}",
        };

        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    await ConsumeAsync(intake, singleConsume, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    break;
                }
                catch (Exception ex) when (ex is not OutOfMemoryException)
                {
                    _outbox.Logger.LogError(ex, "Outbox lane {Lane} consumer failed; restarting.", OutboxEnvelope.LaneName(Lane));
                    try
                    {
                        await Task.Delay(ConsumeRetryDelay, _outbox.Time, ct).ConfigureAwait(false);
                    }
                    catch (OperationCanceledException) when (ct.IsCancellationRequested)
                    {
                        break;
                    }
                }
            }
        }
        finally
        {
            // Drain: every in-flight dispatch returns its intake slot when it finishes.
            for (int i = 0; i < capacity; i++)
                await intake.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        }
    }

    private async Task ConsumeAsync(SemaphoreSlim intake, ConsumeOptions singleConsume, CancellationToken ct)
    {
        int syncDispatches = 0;
        // Keep the single-item (MaxBatch=1) consumer enumerator across idle wakes so its
        // tracked commitSeq is preserved instead of resetting to 0 on every idle period.
        IAsyncEnumerator<QueueLease>? idleConsumer = null;

        try
        {
            while (!ct.IsCancellationRequested)
            {
                await intake.WaitAsync(ct).ConfigureAwait(false);
                int reserved = 1;
                try
                {
                    // Bound batch acquisition by currently available intake capacity (drops to 1 when near saturation)
                    // so no leased item ever sits buffered behind a full intake gate without a lease keeper.
                    while (reserved < _limits.Soft && intake.Wait(0))
                        reserved++;

                    var batch = await _outbox.Queue.DequeueAsync(
                            FourLaneOutbox.QueueName, Lane, reserved, _outbox.Options.VisibilityTimeout, ct)
                        .ConfigureAwait(false);

                    if (batch.Count > 0)
                    {
                        int unused = reserved - batch.Count;
                        if (unused > 0)
                            intake.Release(unused);
                        reserved = Math.Min(reserved, batch.Count);

                        for (int i = 0; i < batch.Count; i++)
                        {
                            if (reserved > 0)
                                reserved--;
                            else
                                await intake.WaitAsync(ct).ConfigureAwait(false);

                            var dispatchTask = DispatchAsync(batch[i], intake, ct);
                            if (dispatchTask.IsCompleted)
                            {
                                if ((++syncDispatches & 15) == 0)
                                    await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding);
                            }
                            else
                            {
                                syncDispatches = 0;
                            }
                        }
                        continue;
                    }

                    // Queue is currently idle: release extra permits and wait on the single-item consumer so we never buffer.
                    if (reserved > 1)
                    {
                        intake.Release(reserved - 1);
                        reserved = 1;
                    }

                    idleConsumer ??= _outbox.Queue.ConsumeAsync(FourLaneOutbox.QueueName, Lane, singleConsume, ct)
                        .GetAsyncEnumerator(ct);
                    if (!await idleConsumer.MoveNextAsync().ConfigureAwait(false))
                    {
                        intake.Release();
                        reserved = 0;
                        return;
                    }

                    var lease = idleConsumer.Current;
                    reserved = 0;
                    var singleDispatchTask = DispatchAsync(lease, intake, ct);
                    if (singleDispatchTask.IsCompleted)
                    {
                        if ((++syncDispatches & 15) == 0)
                            await Task.CompletedTask.ConfigureAwait(ConfigureAwaitOptions.ForceYielding);
                    }
                    else
                    {
                        syncDispatches = 0;
                    }
                }
                catch
                {
                    if (reserved > 0)
                        intake.Release(reserved);
                    throw;
                }
            }
        }
        finally
        {
            if (idleConsumer is not null)
                await idleConsumer.DisposeAsync().ConfigureAwait(false);
        }
    }

    private async Task DispatchAsync(QueueLease lease, SemaphoreSlim intake, CancellationToken ct)
    {
        try
        {
            await _outbox.ProcessDequeuedLeaseAsync(lease, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            // Shutdown; the lease expires or was handed back.
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            // The lease expires and is redelivered (and fenced) on the next attempt.
            _outbox.Logger.LogError(ex, "Outbox lane {Lane} failed to process lease {LeaseId}.", OutboxEnvelope.LaneName(Lane), lease.Id);
        }
        finally
        {
            intake.Release();
        }
    }
}

/// <summary>
/// Runs the startup retirement sweep (stale process incarnations) and then one <see cref="OutboxLaneWorker"/> per lane.
/// </summary>
public sealed class FourLaneOutboxHostedService : IHostedService, IAsyncDisposable, IDisposable
{
    private readonly FourLaneOutbox _outbox;
    private readonly ILogger _logger;
    private CancellationTokenSource? _stopping;
    private Task[] _workers = [];

    public FourLaneOutboxHostedService(FourLaneOutbox outbox, ILogger<FourLaneOutboxHostedService>? logger = null)
    {
        _outbox = outbox ?? throw new ArgumentNullException(nameof(outbox));
        _logger = (ILogger?)logger ?? NullLogger.Instance;
    }

    public OutboxRetirementReport? StartupReport { get; private set; }

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        await _outbox.ReclaimAbandonedLeasesAsync(cancellationToken).ConfigureAwait(false);
        StartupReport = await _outbox.RetireStaleIncarnationsAsync(cancellationToken).ConfigureAwait(false);
        _logger.LogInformation("Effects outbox started (incarnation {Incarnation}); startup sweep retired {Retired}, released {Released}.",
            _outbox.Incarnation.Id, StartupReport.Retired, StartupReport.Released);

        _stopping = new CancellationTokenSource();
        var token = _stopping.Token;
        _workers = [.. FourLaneOutbox.Lanes.Select(lane => Task.Run(() => _outbox.CreateWorker(lane).RunAsync(token), CancellationToken.None))];
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        if (_stopping is null)
            return;
        await _stopping.CancelAsync().ConfigureAwait(false);
        try
        {
            await Task.WhenAll(_workers).WaitAsync(cancellationToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested)
        {
            _logger.LogWarning("Effects outbox workers did not drain before the host stop deadline.");
        }
    }

    public ValueTask DisposeAsync()
    {
        Dispose();
        return ValueTask.CompletedTask;
    }

    public void Dispose() => _stopping?.Dispose();
}
