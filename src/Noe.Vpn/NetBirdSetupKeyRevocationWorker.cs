using System.Collections.Immutable;
using System.Globalization;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Vpn;

/// <summary>The queue owns the one-shot deadline, delivery and retry backoff.</summary>
internal sealed class NetBirdSetupKeyRevocationWorker(IServiceProvider services) : BackgroundService
{
    private const int InitialDeadLetterScanLimit = 1000;
    private const int MaxDeadLetterScanLimit = 100_000;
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
        if (keys.Get(key.KeyId) is { Revoked: true })
            return ValueTask.CompletedTask;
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
        var logger = services.GetService<ILogger<NetBirdSetupKeyRevocationWorker>>()
            ?? NullLogger<NetBirdSetupKeyRevocationWorker>.Instance;
        var maintenance = services.GetService<IQueueDeadLetterMaintenance>() ?? queue as IQueueDeadLetterMaintenance;
        if (maintenance is null)
        {
            logger.LogWarning(
                "Queue implementation {QueueType} does not expose IQueueDeadLetterMaintenance; dead-letter recovery and lease-lost reconciliation are disabled.",
                queue.GetType().Name);
        }

        var deadByKey = await LoadDeadLettersByKeyAsync(maintenance, logger, stoppingToken);
        var handledIds = GetHandledDeadLetterIds(keys);
        var handledPendingKeys = new HashSet<string>(StringComparer.Ordinal);

        foreach (var key in pending)
        {
            handledPendingKeys.Add(key.KeyId);
            if (deadByKey.TryGetValue(key.KeyId, out var deadInfo))
            {
                var baseKey = deadInfo.MaxGeneration > key.RescheduleGeneration
                    ? key with { RescheduleGeneration = deadInfo.MaxGeneration }
                    : key;
                await RescheduleAsync(queue, keys, baseKey, stoppingToken);
                MarkDeadLettersHandled(keys, deadInfo.Entries);
            }
            // Future deadlines cannot have exhausted their deliveries yet. Keep them idempotent.
            else if (key.RevokeAtUtc > clock.GetUtcNow())
                await ScheduleAsync(queue, key, stoppingToken);
            else
                await RescheduleAsync(queue, keys, key, stoppingToken);
        }

        // Recover dead-lettered revocations surviving an upgrade from before metadata was durable by default.
        foreach (var (keyId, deadInfo) in deadByKey)
        {
            if (handledPendingKeys.Contains(keyId))
                continue;
            if (deadInfo.Entries.All(entry => handledIds.Contains(entry.Id)))
                continue;

            var current = keys.Get(keyId);
            if (current is { Revoked: true })
            {
                MarkDeadLettersHandled(keys, deadInfo.Entries);
                continue;
            }

            if (current is null)
            {
                if (deadInfo.Latest.Revoked)
                {
                    MarkDeadLettersHandled(keys, deadInfo.Entries);
                    continue;
                }

                var restored = deadInfo.Latest with
                {
                    Revoked = false,
                    RescheduleGeneration = deadInfo.MaxGeneration
                };
                await RescheduleAsync(queue, keys, restored, stoppingToken);
                MarkDeadLettersHandled(keys, deadInfo.Entries);
                continue;
            }

            var baseKey = deadInfo.MaxGeneration > current.RescheduleGeneration
                ? current with { RescheduleGeneration = deadInfo.MaxGeneration }
                : current;
            await RescheduleAsync(queue, keys, baseKey, stoppingToken);
            MarkDeadLettersHandled(keys, deadInfo.Entries);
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
            {
                await queue.AckAsync(lease, stoppingToken);
            }
            else
            {
                var outcome = await queue.NackAsync(lease, failure, stoppingToken);
                if (key is not null)
                {
                    if (outcome == NackOutcome.DeadLettered)
                        await RescheduleAsync(queue, keys, key, stoppingToken);
                    else if (outcome == NackOutcome.LeaseLost)
                        await ReconcileLeaseLostAsync(queue, maintenance, keys, lease, key, stoppingToken);
                }
            }
        }
    }

    private static async ValueTask ReconcileLeaseLostAsync(
        INoeQueue queue,
        IQueueDeadLetterMaintenance? maintenance,
        INetBirdSetupKeyStore keys,
        QueueLease lease,
        NetBirdSetupKeyMetadata key,
        CancellationToken ct)
    {
        if (maintenance is null)
            return;

        var current = keys.Get(key.KeyId);
        if (current is { Revoked: true })
            return;
        if (current is not null && current.RescheduleGeneration > key.RescheduleGeneration)
            return;

        // If the visibility timeout just elapsed on the final attempt before the deadline scheduler
        // ticked, transition expired rows atomically so SQLite reports the true durable status.
        await maintenance.RecoverExpiredLeasesAsync(ct);

        var dead = await maintenance.TryGetDeadLetterAsync(lease.Id, ct);
        if (dead is not { } deadItem)
            return;

        current = keys.Get(key.KeyId);
        if (current is { Revoked: true })
            return;
        if (current is not null && current.RescheduleGeneration > key.RescheduleGeneration)
            return;

        long baseGen = Math.Max(current?.RescheduleGeneration ?? key.RescheduleGeneration, key.RescheduleGeneration);
        if (TryParseGeneration(deadItem.IdempotencyKey) is { } parsedGen && parsedGen > baseGen)
            baseGen = parsedGen;

        var baseKey = (current ?? key) with { RescheduleGeneration = baseGen };
        await RescheduleAsync(queue, keys, baseKey, ct);
        MarkDeadLettersHandled(keys, [(deadItem.Id, key.KeyId)]);
    }

    private static async ValueTask<Dictionary<string, DeadLetterGroup>> LoadDeadLettersByKeyAsync(
        IQueueDeadLetterMaintenance? maintenance, ILogger<NetBirdSetupKeyRevocationWorker> logger, CancellationToken ct)
    {
        var result = new Dictionary<string, DeadLetterGroup>(StringComparer.Ordinal);
        if (maintenance is null)
            return result;

        var deadLetters = await ListDeadLettersAsync(maintenance, Queue, logger, ct);
        if (deadLetters.Count == 0)
            return result;

        foreach (var item in deadLetters)
        {
            NetBirdSetupKeyMetadata? metadata;
            try
            {
                metadata = JsonSerializer.Deserialize(item.PayloadJson, NetBirdJsonContext.Default.NetBirdSetupKeyMetadata);
                if (metadata is null || string.IsNullOrWhiteSpace(metadata.KeyId))
                    throw new JsonException("Missing NetBird setup key metadata.");
                NetBirdArgGuard.ValidateExternalId(metadata.KeyId, nameof(metadata.KeyId));
            }
            catch (Exception ex) when (ex is JsonException or ArgumentException)
            {
                logger.LogWarning("Skipping malformed dead-lettered NetBird setup key revocation row {DeadLetterId}.", item.Id);
                continue;
            }

            var normalized = metadata.OriginalGroups.IsDefault
                ? metadata with { OriginalGroups = ImmutableArray<string>.Empty }
                : metadata;
            long generation = normalized.RescheduleGeneration;
            if (TryParseGeneration(item.IdempotencyKey) is { } parsedGen && parsedGen > generation)
                generation = parsedGen;

            if (result.TryGetValue(normalized.KeyId, out var group))
            {
                group.Entries.Add((item.Id, normalized.KeyId));
                if (generation > group.MaxGeneration || (generation == group.MaxGeneration && group.Latest.Revoked && !normalized.Revoked))
                {
                    group.MaxGeneration = generation;
                    group.Latest = normalized;
                }
            }
            else
            {
                result[normalized.KeyId] = new DeadLetterGroup(normalized, generation, [(item.Id, normalized.KeyId)]);
            }
        }

        return result;
    }

    private static long? TryParseGeneration(string? idempotencyKey)
    {
        if (string.IsNullOrEmpty(idempotencyKey))
            return null;
        int marker = idempotencyKey.LastIndexOf(":g", StringComparison.Ordinal);
        if (marker < 0 || marker + 2 >= idempotencyKey.Length)
            return null;
        return long.TryParse(
            idempotencyKey.AsSpan(marker + 2),
            NumberStyles.None,
            CultureInfo.InvariantCulture,
            out long gen)
            ? gen
            : null;
    }

    private static IReadOnlySet<long> GetHandledDeadLetterIds(INetBirdSetupKeyStore keys) =>
        keys is NetBirdSetupKeyStore store ? store.GetHandledDeadLetterIds() : new HashSet<long>();

    private static void MarkDeadLettersHandled(INetBirdSetupKeyStore keys, IEnumerable<(long Id, string KeyId)> entries)
    {
        if (keys is NetBirdSetupKeyStore store)
            store.MarkDeadLettersHandled(entries);
    }

    private static async ValueTask<IReadOnlyList<DeadLetterQueueItem>> ListDeadLettersAsync(
        IQueueDeadLetterMaintenance maintenance,
        QueueName queueName,
        ILogger<NetBirdSetupKeyRevocationWorker> logger,
        CancellationToken ct)
    {
        int limit = InitialDeadLetterScanLimit;
        while (true)
        {
            var batch = await maintenance.ListDeadLettersAsync(queueName, limit, ct);
            if (batch.Count < limit)
                return batch;
            if (limit >= MaxDeadLetterScanLimit)
            {
                logger.LogWarning(
                    "Dead-letter scan for queue {Queue} reached MaxDeadLetterScanLimit ({Limit}); remaining dead-letter entries were not scanned.",
                    queueName.Value,
                    MaxDeadLetterScanLimit);
                return batch;
            }
            limit = Math.Min(limit * 2, MaxDeadLetterScanLimit);
        }
    }

    private sealed class DeadLetterGroup(
        NetBirdSetupKeyMetadata latest, long maxGeneration, List<(long Id, string KeyId)> entries)
    {
        public NetBirdSetupKeyMetadata Latest { get; set; } = latest;
        public long MaxGeneration { get; set; } = maxGeneration;
        public List<(long Id, string KeyId)> Entries { get; } = entries;
    }
}
