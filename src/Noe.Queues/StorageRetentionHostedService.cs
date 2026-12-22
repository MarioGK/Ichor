using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Queues.Engine;
using Noe.Queues.Stream;

namespace Noe.Queues;

/// <summary>
/// Applies the documented retention of <c>stream_events</c> and of finished <c>queue_items</c>, their expired dedupe
/// receipts and old presence rows. Each pass deletes in batches, so other writers run in between.
/// </summary>
public sealed class StorageRetentionHostedService(
    SqliteEventStream stream,
    StreamEngineOptions streamOptions,
    IQueueMaintenance queue,
    QueueEngineOptions queueOptions,
    TimeProvider time,
    ILogger<StorageRetentionHostedService> logger) : BackgroundService
{
    private static readonly TimeSpan StartDelay = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan Interval = TimeSpan.FromHours(1);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        try
        {
            // Leave the startup burst alone.
            await Task.Delay(StartDelay, time, stoppingToken).ConfigureAwait(false);
            using var timer = new PeriodicTimer(Interval, time);
            do
            {
                try
                {
                    await SweepAsync(stoppingToken).ConfigureAwait(false);
                }
                catch (Exception ex) when (ex is not OperationCanceledException and not OutOfMemoryException)
                {
                    logger.LogWarning(ex, "Storage retention pass failed; it runs again in {Interval}", Interval);
                }
            }
            while (await timer.WaitForNextTickAsync(stoppingToken).ConfigureAwait(false));
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
        {
        }
    }

    private async Task SweepAsync(CancellationToken ct)
    {
        int events = 0, items = 0, batch;
        do
        {
            batch = (await stream.PruneRetentionAsync(ct).ConfigureAwait(false)).DeletedCount;
            events += batch;
        }
        while (batch >= streamOptions.PurgeBatchSize);
        await stream.PruneStalePresenceAsync(TimeSpan.FromHours(streamOptions.RetentionHours), ct).ConfigureAwait(false);

        // Receipts first: a purged item leaves a fresh receipt that must live for its whole retention.
        await queue.PurgeExpiredDedupeReceiptsAsync(ct).ConfigureAwait(false);
        var cutoff = time.GetUtcNow() - queueOptions.CompletedRetention;
        do
        {
            batch = await queue.PurgeCompletedAsync(cutoff, ct: ct).ConfigureAwait(false);
            items += batch;
        }
        while (batch >= queueOptions.PurgeBatchSize);

        if (events + items > 0)
            logger.LogInformation("Storage retention removed {Events} stream events and {Items} finished queue items", events, items);
    }
}
