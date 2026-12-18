using System.Text.Json;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Vpn;

/// <summary>The queue owns the one-shot deadline, delivery and retry backoff.</summary>
internal sealed class NetBirdSetupKeyRevocationWorker(
    NetBirdMeshProvider provider, INetBirdSetupKeyStore keys, INoeQueue? queue = null) : BackgroundService
{
    private static readonly QueueName Queue = new("netbird-setup-key-revoke");

    internal static async ValueTask ScheduleAsync(INoeQueue queue, NetBirdSetupKeyMetadata key, CancellationToken ct)
    {
        var result = await queue.EnqueueAsync(Queue, new EnqueueRequest
        {
            IdempotencyKey = $"revoke:{key.KeyId}",
            NotBefore = key.RevokeAtUtc,
            PayloadJson = JsonSerializer.Serialize(key, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata)
        }, ct);
        if (result.Status == EnqueueStatus.IdempotencyConflict)
            throw new InvalidOperationException("Conflicting NetBird setup key revocation deadline.");
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (queue is null)
            return;

        // Recover a crash between persisting the key and scheduling it. Existing items deduplicate by ID.
        foreach (var key in keys.ListPending())
            await ScheduleAsync(queue, key, stoppingToken);

        var options = new ConsumeOptions { MaxBatch = 1, VisibilityTimeout = TimeSpan.FromMinutes(2) };
        await foreach (var lease in queue.ConsumeAsync(Queue, QueueLane.Default, options, stoppingToken))
        {
            QueueFailure? failure = null;
            try
            {
                var key = JsonSerializer.Deserialize(lease.PayloadJson, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata)
                    ?? throw new JsonException("Missing NetBird setup key metadata.");
                // The queue can outlive an in-memory metadata store.
                var result = await provider.RevokeEnrollmentAsync(key.KeyId, key.OriginalGroups, stoppingToken);
                if (!result.Revoked)
                    failure = new QueueFailure("Revocation not confirmed");
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                failure = new QueueFailure(ex.GetType().Name);
            }

            if (failure is null)
                await queue.AckAsync(lease, stoppingToken);
            else
                await queue.NackAsync(lease, failure, stoppingToken);
        }
    }
}
