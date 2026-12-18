using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Compaction.Background;

public static class NoeCompactionBackgroundServiceCollectionExtensions
{
    /// <summary>Register with the noe.db writer, provider registry and owner-side ICompactionSessionSource.</summary>
    public static IServiceCollection AddNoeBackgroundCompaction(
        this IServiceCollection services, BackgroundCompactionOptions? options = null)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton((options ?? new()).Validate());
        services.TryAddSingleton<CompactionFlightGate>();
        services.TryAddSingleton<ICompactionAdoptionStore, SqliteCompactionAdoptionStore>();
        services.TryAddSingleton<BackgroundCompactionService>();
        services.TryAddSingleton<IBackgroundCompactionService>(sp => sp.GetRequiredService<BackgroundCompactionService>());
        services.AddHostedService<CompactionWorker>();
        return services;
    }
}

/// <summary>QueueLane currently exposes Default for preparation and Housekeeping for scavenging.</summary>
internal sealed class CompactionWorker(BackgroundCompactionService service, ICompactionSessionSource sessions,
    TimeProvider clock, BackgroundCompactionOptions options, INoeQueue? queue = null) : BackgroundService
{
    private static readonly QueueName Queue = new("compaction");
    private sealed record Preparation(ThreadId ThreadId, ProviderInstanceId InstanceId, ProviderThreadId Source,
        OwnerEpoch OwnerEpoch, CompactionTrigger Trigger);

    internal static async ValueTask EnqueueAsync(INoeQueue queue, CompactionContext context,
        CompactionTrigger trigger, CancellationToken ct)
    {
        var session = context.Session;
        var work = new Preparation(session.ThreadId, session.InstanceId, session.NativeSessionId, session.OwnerEpoch, trigger);
        await queue.EnqueueAsync(Queue, new EnqueueRequest
        {
            PayloadJson = JsonSerializer.Serialize(work, NoeJsonConventions.Options),
            OrderingKey = $"providerThread:{session.NativeSessionId}",
            AuthorityTerm = context.AuthorityTerm
        }, ct);
    }

    public override async Task StartAsync(CancellationToken cancellationToken)
    {
        await service.RecoverPendingIntentsAsync(cancellationToken);
        await base.StartAsync(cancellationToken);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (queue == null) return;
        await ScheduleSweepAsync(stoppingToken);
        await Task.WhenAll(ConsumeAsync(QueueLane.Default, stoppingToken), ConsumeAsync(QueueLane.Housekeeping, stoppingToken));
    }

    private async ValueTask ScheduleSweepAsync(CancellationToken ct)
    {
        long period = options.ArtifactTtl.Ticks;
        long deadline = checked((clock.GetUtcNow().UtcTicks / period + 1) * period);
        await queue!.EnqueueAsync(Queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping, PayloadJson = """{"operation":"scavenge"}""",
            IdempotencyKey = $"scavenge:{deadline}", NotBefore = new DateTimeOffset(deadline, TimeSpan.Zero)
        }, ct);
    }

    private async Task ConsumeAsync(QueueLane lane, CancellationToken ct)
    {
        var consume = new ConsumeOptions { MaxBatch = 1, VisibilityTimeout = TimeSpan.FromMinutes(10) };
        await foreach (var lease in queue!.ConsumeAsync(Queue, lane, consume, ct))
        {
            try
            {
                if (lane == QueueLane.Housekeeping)
                {
                    await ScheduleSweepAsync(ct);
                    await service.ScavengeAsync(ct);
                }
                else
                {
                    var work = JsonSerializer.Deserialize<Preparation>(lease.PayloadJson, NoeJsonConventions.Options)
                        ?? throw new JsonException();
                    var current = await sessions.GetCurrentAsync(work.ThreadId, ct);
                    if (current?.Session.InstanceId == work.InstanceId && current.Session.NativeSessionId == work.Source &&
                        current.Session.ThreadId == work.ThreadId && current.Session.OwnerEpoch == work.OwnerEpoch &&
                        current.AuthorityTerm == lease.AuthorityTerm)
                        await service.PrepareAsync(current, work.Trigger, ct);
                }
                await queue.AckAsync(lease, ct);
            }
            catch (Exception e) when (!ct.IsCancellationRequested)
            {
                await queue.NackAsync(lease, new QueueFailure(e.GetType().Name, Permanent: e is JsonException), ct);
            }
        }
    }
}
