using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

namespace Noe.GitHub.Ingress;

/// <summary>
/// Periodically purges expired unreferenced GitHub webhook payload blobs after startup.
/// Constructor injects only <see cref="IServiceProvider"/> (plus optional logger and clock) so SQLite writer
/// actors are never resolved before <c>NoeDbInitializer</c> completes host initialization.
/// </summary>
public sealed partial class GitHubPayloadRetentionWorker : BackgroundService
{
    public static readonly TimeSpan DefaultSweepInterval = TimeSpan.FromHours(6);

    private readonly IServiceProvider _services;
    private readonly ILogger<GitHubPayloadRetentionWorker> _logger;
    private readonly TimeProvider _timeProvider;

    public GitHubPayloadRetentionWorker(
        IServiceProvider services,
        ILogger<GitHubPayloadRetentionWorker>? logger = null,
        TimeProvider? timeProvider = null)
    {
        _services = services ?? throw new ArgumentNullException(nameof(services));
        _logger = logger ?? NullLogger<GitHubPayloadRetentionWorker>.Instance;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Startup purge is performed once by GitHubIngressSchemaInitializer; wait for the first periodic tick.
        using var timer = new PeriodicTimer(DefaultSweepInterval, _timeProvider);
        try
        {
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false))
            {
                var inbox = _services.GetService<GitHubInboxStore>();
                var payloads = _services.GetService<GitHubPayloadStore>();
                if (inbox is null || payloads is null)
                    return;

                await RunSweepTickAsync(inbox, payloads, stoppingToken).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
            // Normal host shutdown.
        }
    }

    private async Task RunSweepTickAsync(GitHubInboxStore inbox, GitHubPayloadStore payloads, CancellationToken ct)
    {
        try
        {
            var deleted = await inbox.PurgeExpiredPayloadsAsync(
                payloads, payloads.PayloadRetention, _timeProvider.GetUtcNow(), ct).ConfigureAwait(false);
            if (deleted > 0)
                LogPurged(_logger, deleted);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception error)
        {
            LogSweepFailed(_logger, error);
        }
    }

    [LoggerMessage(EventId = 4114, Level = LogLevel.Information, Message = "Purged {DeletedCount} expired GitHub webhook payload blob(s).")]
    private static partial void LogPurged(ILogger logger, int deletedCount);

    [LoggerMessage(EventId = 4115, Level = LogLevel.Warning, Message = "Periodic GitHub webhook payload retention sweep failed; will retry on the next tick.")]
    private static partial void LogSweepFailed(ILogger logger, Exception error);
}
