using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;

namespace Noe.Events.Execution;

/// <summary>
/// The durable executor's background worker (RNEW4-L12): once the host has started, it runs
/// <see cref="DurableHandlerExecutor.RecoverAsync"/> once, then keeps draining <c>handler_runs</c> through
/// <see cref="DurableHandlerExecutor.ProcessPendingAsync"/>, sleeping <see cref="DurableEventsOptions.WorkerIdleDelay"/>
/// when a pass found nothing and backing off <see cref="DurableEventsOptions.WorkerFaultBackoff"/> after a failed pass, so
/// one bad pass never stops it.
/// </summary>
/// <remarks>
/// It depends on nothing but the <see cref="IServiceProvider"/>: the host constructs every hosted service before it
/// starts any, and resolving <see cref="INoeQueue"/> or the SQLite stores opens the <c>noe.db</c> writer and takes
/// <c>noe.db.lock</c>, which must wait for <c>NoeDbInitializer</c>. The queue and the executor are resolved inside
/// <see cref="ExecuteAsync"/>, after <see cref="IHostApplicationLifetime.ApplicationStarted"/> (when the host has one);
/// without a queue, without the executor's dependencies or with <see cref="DurableEventsOptions.RunHostedWorker"/> off
/// it exits cleanly.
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

            if (Resolve() is not { } executor)
            {
                return;
            }

            var time = _services.GetService<TimeProvider>() ?? TimeProvider.System;
            await RunAsync(executor, options, time, stoppingToken).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Host shutdown: a clean exit.
        }
    }

    private async Task RunAsync(DurableHandlerExecutor executor, DurableEventsOptions options, TimeProvider time, CancellationToken stoppingToken)
    {
        var recovered = false;
        while (!stoppingToken.IsCancellationRequested)
        {
            TimeSpan pause;
            try
            {
                if (!recovered)
                {
                    var touched = await executor.RecoverAsync(stoppingToken).ConfigureAwait(false);
                    recovered = true;
                    LogRecovered(_logger, touched);
                }

                var processed = await executor.ProcessPendingAsync(ct: stoppingToken).ConfigureAwait(false);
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

    /// <summary>The executor, or <c>null</c> (logged) when this host has no queue or lacks one of its dependencies.</summary>
    private DurableHandlerExecutor? Resolve()
    {
        try
        {
            if (_services.GetService<INoeQueue>() is null)
            {
                LogUnavailable(_logger, nameof(INoeQueue), null);
                return null;
            }

            var executor = _services.GetService<DurableHandlerExecutor>();
            if (executor is null)
            {
                LogUnavailable(_logger, nameof(DurableHandlerExecutor), null);
            }

            return executor;
        }
        catch (InvalidOperationException ex)
        {
            // A dependency the executor requires (ledger, policy engine, writer) is not registered in this host.
            LogUnavailable(_logger, nameof(DurableHandlerExecutor), ex);
            return null;
        }
    }

    [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Durable handler worker disabled (DurableEventsOptions.RunHostedWorker is off).")]
    private static partial void LogDisabled(ILogger logger);

    [LoggerMessage(EventId = 2, Level = LogLevel.Warning, Message = "Durable handler worker not started: {Service} is not available in this host.")]
    private static partial void LogUnavailable(ILogger logger, string service, Exception? exception);

    [LoggerMessage(EventId = 3, Level = LogLevel.Information, Message = "Durable handler recovery touched {Touched} item(s).")]
    private static partial void LogRecovered(ILogger logger, int touched);

    [LoggerMessage(EventId = 4, Level = LogLevel.Warning, Message = "Durable handler worker {Phase} pass failed; retrying in {Backoff}.")]
    private static partial void LogPassFailed(ILogger logger, Exception exception, string phase, TimeSpan backoff);
}
