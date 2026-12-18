using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Vpn;

/// <summary>The queue owns the one-shot deadline, delivery and retry backoff.</summary>
internal sealed class NetBirdSetupKeyRevocationWorker(IServiceProvider services) : BackgroundService
{
    private static readonly QueueName Queue = new("netbird-setup-key-revoke");

    internal static async ValueTask ScheduleAsync(INoeQueue queue, NetBirdSetupKeyMetadata key, CancellationToken ct)
    {
        var result = await queue.EnqueueAsync(Queue, new EnqueueRequest
        {
            IdempotencyKey = $"netbird-revoke:{key.KeyId}:g{key.RescheduleGeneration}",
            NotBefore = key.RevokeAtUtc,
            PayloadJson = JsonSerializer.Serialize(key, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata)
        }, ct);
        if (result.Status == EnqueueStatus.IdempotencyConflict)
            throw new InvalidOperationException("Conflicting NetBird setup key revocation deadline.");
    }

    private static ValueTask RescheduleAsync(
        INoeQueue queue, INetBirdSetupKeyStore keys, NetBirdSetupKeyMetadata key, CancellationToken ct)
    {
        // SQLite retains dead rows and their unique idempotency keys. Persist the new generation
        // before enqueueing so recovery can resume even after a crash between these two writes.
        var next = key with { RescheduleGeneration = checked(key.RescheduleGeneration + 1) };
        keys.Save(next);
        return ScheduleAsync(queue, next, ct);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        // Hosted services are constructed before database initialization releases the writer lock.
        var queue = services.GetService<INoeQueue>();
        var keys = services.GetRequiredService<INetBirdSetupKeyStore>();
        var pending = keys.ListPending();
        if (queue is null)
        {
            if (pending.Count != 0)
                throw new InvalidOperationException("Pending NetBird setup key revocations require an INoeQueue.");
            return;
        }

        var provider = services.GetRequiredService<NetBirdMeshProvider>();
        var clock = services.GetRequiredService<NetBirdOptions>().TimeProvider;
        foreach (var key in pending)
        {
            // Future deadlines cannot have exhausted their deliveries yet. Keep them idempotent.
            if (key.RevokeAtUtc > clock.GetUtcNow())
                await ScheduleAsync(queue, key, stoppingToken);
            else
                await RescheduleAsync(queue, keys, key, stoppingToken);
        }

        var options = new ConsumeOptions { MaxBatch = 1, VisibilityTimeout = TimeSpan.FromMinutes(2) };
        await foreach (var lease in queue.ConsumeAsync(Queue, QueueLane.Default, options, stoppingToken))
        {
            QueueFailure? failure = null;
            NetBirdSetupKeyMetadata? key = null;
            try
            {
                key = JsonSerializer.Deserialize(lease.PayloadJson, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata)
                    ?? throw new JsonException("Missing NetBird setup key metadata.");
                var current = keys.Get(key.KeyId);
                if (current is null)
                    keys.Save(key); // Recover jobs issued before metadata was durable by default.

                // A previously queued delivery may have been superseded during startup.
                if (current is null || (!current.Revoked && current.RescheduleGeneration <= key.RescheduleGeneration))
                {
                    var result = await provider.RevokeEnrollmentAsync(key.KeyId, key.OriginalGroups, stoppingToken);
                    if (!result.Revoked)
                        failure = new QueueFailure("Revocation not confirmed");
                }
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                failure = new QueueFailure(ex.GetType().Name);
            }

            if (failure is null)
                await queue.AckAsync(lease, stoppingToken);
            else if (await queue.NackAsync(lease, failure, stoppingToken) == NackOutcome.DeadLettered && key is not null)
                await RescheduleAsync(queue, keys, key, stoppingToken);
        }
    }
}
