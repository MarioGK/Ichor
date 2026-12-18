using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Events.Bus;
using Noe.Primitives;

namespace Noe.Events.Execution;

/// <summary>
/// The durable executor's background worker (RNEW4-L12): once the host has started, it runs
/// <see cref="DurableHandlerExecutor.RecoverAsync"/> and <see cref="WaitForRegistry.RestorePersistedWaitsAsync"/> once,
/// then keeps draining <c>handler_runs</c> through <see cref="DurableHandlerExecutor.ProcessPendingAsync"/> and the bus's
/// <see cref="EventBusQueues.WaitTimeouts"/> deadlines through <see cref="WaitForRegistry.HandleTimeoutLeaseAsync"/>
/// (FX-EVSEC3 L2), sleeping <see cref="DurableEventsOptions.WorkerIdleDelay"/> when a pass found nothing and backing off
/// <see cref="DurableEventsOptions.WorkerFaultBackoff"/> after a failed pass, so one bad pass never stops it.
/// </summary>
/// <remarks>
/// It depends on nothing but the <see cref="IServiceProvider"/>: the host constructs every hosted service before it
/// starts any, and resolving <see cref="INoeQueue"/> or the SQLite stores opens the <c>noe.db</c> writer and takes
/// <c>noe.db.lock</c>, which must wait for <c>NoeDbInitializer</c>. The queue, the executor and the bus's
/// <see cref="WaitForRegistry"/> are resolved inside <see cref="ExecuteAsync"/>, after
/// <see cref="IHostApplicationLifetime.ApplicationStarted"/> (when the host has one). Either consumer runs alone when the
/// other is not available; without a queue, without either consumer or with
/// <see cref="DurableEventsOptions.RunHostedWorker"/> off it exits cleanly.
/// </remarks>
public sealed partial class DurableHandlerWorkerHostedService : BackgroundService
{
    private readonly IServiceProvider _services;
    private readonly ILogger _logger;

    public DurableHandlerWorkerHostedService(IServiceProvider services, ILogger<DurableHandlerWorkerHostedService>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        _services = services;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            // Never run inside the host's StartAsync: later hosted services (and NoeDbInitializer) start first.
            await Task.Yield();
            await WaitForHostStartedAsync(stoppingToken).ConfigureAwait(false);

            var options = _services.GetService<DurableEventsOptions>() ?? new DurableEventsOptions();
            if (!options.RunHostedWorker)
            {
                LogDisabled(_logger);
                return;
            }

            if (Resolve<INoeQueue>(logMissing: true) is not { } queue)
            {
                return;
            }

            var executor = Resolve<DurableHandlerExecutor>(logMissing: true);

            // The bus is optional (AddNoeEventBus): a host without it simply has no bus deadlines to drain.
            var waits = Resolve<WaitForRegistry>(logMissing: false);
            if (executor is null && waits is null)
            {
                return;
            }

            var time = _services.GetService<TimeProvider>() ?? TimeProvider.System;
            await RunAsync(new Consumers(queue, executor, waits), options, time, stoppingToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Host shutdown: a clean exit.
        }
    }

    private async Task RunAsync(Consumers consumers, DurableEventsOptions options, TimeProvider time, CancellationToken stoppingToken)
    {
        var recovered = false;
        while (!stoppingToken.IsCancellationRequested)
        {
            TimeSpan pause;
            try
            {
                if (!recovered)
                {
                    var touched = consumers.Executor is { } recovering
                        ? await recovering.RecoverAsync(stoppingToken).ConfigureAwait(false)
                        : 0;
                    var restored = consumers.Waits is { } restoring
                        ? await restoring.RestorePersistedWaitsAsync(stoppingToken).ConfigureAwait(false)
                        : 0;
                    recovered = true;
                    LogRecovered(_logger, touched, restored);
                }

                var processed = consumers.Executor is { } executor
                    ? await executor.ProcessPendingAsync(ct: stoppingToken).ConfigureAwait(false)
                    : 0;
                if (consumers.Waits is { } waits)
                {
                    processed += await DrainWaitTimeoutsAsync(consumers.Queue, waits, options, stoppingToken).ConfigureAwait(false);
                }

                pause = processed == 0 ? options.WorkerIdleDelay : TimeSpan.Zero;
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
#pragma warning disable CA1031 // One bad pass (a locked database, a crashed bridge) must never stop the worker.
            catch (Exception ex)
#pragma warning restore CA1031
            {
                LogPassFailed(_logger, ex, recovered ? "processing" : "recovery", options.WorkerFaultBackoff);
                pause = options.WorkerFaultBackoff;
            }

            if (pause > TimeSpan.Zero)
            {
                await Task.Delay(pause, time, stoppingToken).ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// One batch of the bus's due <see cref="EventBusQueues.WaitTimeouts"/> deadlines. A deadline that fails is released
    /// (nacked) for a later pass instead of failing the whole batch; the lease count is returned so a full batch keeps
    /// the worker busy.
    /// </summary>
    private async Task<int> DrainWaitTimeoutsAsync(INoeQueue queue, WaitForRegistry waits, DurableEventsOptions options, CancellationToken stoppingToken)
    {
        var leases = await queue
            .DequeueAsync(EventBusQueues.WaitTimeouts, QueueLane.Housekeeping, WaitTimeoutBatch, options.LeaseVisibility, stoppingToken)
            .ConfigureAwait(false);
        foreach (var lease in leases)
        {
            try
            {
                await waits.HandleTimeoutLeaseAsync(lease, stoppingToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                throw;
            }
#pragma warning disable CA1031 // One bad deadline (a locked database, a malformed row) must not strand the rest of the batch.
            catch (Exception ex)
#pragma warning restore CA1031
            {
                LogWaitTimeoutFailed(_logger, ex, lease.Id);
                await queue.NackAsync(lease, new QueueFailure("The bus wait deadline failed; it is retried.", "WaitTimeoutFailed", ex.Message), stoppingToken).ConfigureAwait(false);
            }
        }

        return leases.Count;
    }

    private async Task WaitForHostStartedAsync(CancellationToken stoppingToken)
    {
        if (_services.GetService<IHostApplicationLifetime>() is not { } lifetime || lifetime.ApplicationStarted.IsCancellationRequested)
        {
            return;
        }

        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var onStarted = lifetime.ApplicationStarted.Register(static state => ((TaskCompletionSource)state!).TrySetResult(), started);
        await started.Task.WaitAsync(stoppingToken).ConfigureAwait(false);
    }

    /// <summary>A consumer, or <c>null</c> (logged) when this host does not register it or lacks one of its dependencies.</summary>
    private T? Resolve<T>(bool logMissing)
        where T : class
    {
        try
        {
            var service = _services.GetService<T>();
            if (service is null && logMissing)
            {
                LogUnavailable(_logger, typeof(T).Name, null);
            }

            return service;
        }
        catch (InvalidOperationException ex)
        {
            // A dependency the consumer requires (ledger, policy engine, writer) is not registered in this host.
            LogUnavailable(_logger, typeof(T).Name, ex);
            return null;
        }
    }

    private const int WaitTimeoutBatch = 64;

    private sealed record Consumers(INoeQueue Queue, DurableHandlerExecutor? Executor, WaitForRegistry? Waits);

    [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Durable handler worker disabled (DurableEventsOptions.RunHostedWorker is off).")]
    private static partial void LogDisabled(ILogger logger);

    [LoggerMessage(EventId = 2, Level = LogLevel.Warning, Message = "Durable handler worker: {Service} is not available in this host.")]
    private static partial void LogUnavailable(ILogger logger, string service, Exception? exception);

    [LoggerMessage(EventId = 3, Level = LogLevel.Information, Message = "Durable handler recovery touched {Touched} item(s) and restored {Restored} bus wait(s).")]
    private static partial void LogRecovered(ILogger logger, int touched, int restored);

    [LoggerMessage(EventId = 4, Level = LogLevel.Warning, Message = "Durable handler worker {Phase} pass failed; retrying in {Backoff}.")]
    private static partial void LogPassFailed(ILogger logger, Exception exception, string phase, TimeSpan backoff);

    [LoggerMessage(EventId = 5, Level = LogLevel.Warning, Message = "Bus wait deadline {LeaseId} failed; it was released for a later pass.")]
    private static partial void LogWaitTimeoutFailed(ILogger logger, Exception exception, long leaseId);
}
