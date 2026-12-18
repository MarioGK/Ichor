using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// Consumer of one <c>effects</c> lane. It holds at most <c>HardCap + MaxWaitingLeasesPerLane</c> leases at once,
/// dispatches each through <see cref="FourLaneOutbox.ProcessLeaseAsync"/> (which enforces the lane's permits), and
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
        var consume = new ConsumeOptions
        {
            MaxBatch = _limits.Soft,
            VisibilityTimeout = _outbox.Options.VisibilityTimeout,
            OwnerId = $"{_outbox.Incarnation.Id:N}:{OutboxEnvelope.LaneName(Lane)}",
        };

        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    await ConsumeAsync(intake, consume, ct).ConfigureAwait(false);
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

    private async Task ConsumeAsync(SemaphoreSlim intake, ConsumeOptions consume, CancellationToken ct)
    {
        await using var leases = _outbox.Queue.ConsumeAsync(FourLaneOutbox.QueueName, Lane, consume, ct).GetAsyncEnumerator(ct);
        while (true)
        {
            await intake.WaitAsync(ct).ConfigureAwait(false);
            bool hasLease;
            try
            {
                hasLease = await leases.MoveNextAsync().ConfigureAwait(false);
            }
            catch
            {
                intake.Release();
                throw;
            }

            if (!hasLease)
            {
                intake.Release();
                return;
            }

            _ = DispatchAsync(leases.Current, intake, ct);
        }
    }

    private async Task DispatchAsync(QueueLease lease, SemaphoreSlim intake, CancellationToken ct)
    {
        try
        {
            await Task.Yield();
            await _outbox.ProcessLeaseAsync(lease, ct).ConfigureAwait(false);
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
