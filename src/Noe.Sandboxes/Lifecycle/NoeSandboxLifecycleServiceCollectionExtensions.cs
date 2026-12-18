using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Queues;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Sandboxes.Agent37;

namespace Noe.Sandboxes.Lifecycle;

public static class NoeSandboxLifecycleServiceCollectionExtensions
{
    /// <summary>Register with the noe.db writer, queue, ledger, mesh and sandbox provider. The host
    /// supplies ISandboxDrainHook and records the complete local inventory or overrides its reader.</summary>
    public static IServiceCollection AddNoeSandboxLifecycle(this IServiceCollection services,
        Agent37ProviderOptions? options = null)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(sp =>
        {
            var settings = options ?? sp.GetService<Agent37ClientOptions>()?.Provider ?? new Agent37ProviderOptions();
            var validation = settings.Validate();
            return validation.IsSuccess ? settings : throw new ArgumentException(validation.Error.Message, nameof(options));
        });
        services.TryAddSingleton<ISandboxHeartbeat, Agent37Heartbeat>();
        services.TryAddSingleton<SandboxLifecycleStore>();
        services.TryAddSingleton<SqliteSandboxEvacuationInventory>();
        services.TryAddSingleton<ISandboxEvacuationInventory>(sp => sp.GetRequiredService<SqliteSandboxEvacuationInventory>());
        services.TryAddSingleton<SandboxLifecycleArbiter>();
        services.TryAddSingleton<ISandboxLifecycleArbiter>(sp => sp.GetRequiredService<SandboxLifecycleArbiter>());
        // Agent37 requires its verifier at construction. Resolve the provider and its ledger only on dispatch.
        services.TryAddSingleton(sp => new SandboxEvacuationService(
            sp.GetRequiredService<SandboxLifecycleStore>(), sp.GetRequiredService<ISandboxEvacuationInventory>(),
            sp.GetRequiredService<SandboxLifecycleArbiter>, sp.GetRequiredService<ISandboxProvider>,
            sp.GetRequiredService<IExecutionLedger>, sp.GetRequiredService<IMeshProvider>()));
        services.TryAddSingleton<ISandboxEvacuationService>(sp => sp.GetRequiredService<SandboxEvacuationService>());
        services.TryAddSingleton<IDeletionReceiptVerifier>(sp => sp.GetRequiredService<SandboxEvacuationService>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IEffectReconciler, SandboxDeleteReconciler>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IEffectReconciler, NetBirdPeerDeleteReconciler>());
        services.AddHostedService<SandboxDeadlineWorker>();
        return services;
    }
}

internal sealed class SandboxDeadlineWorker(
    SandboxLifecycleStore store, SandboxLifecycleArbiter arbiter, SandboxEvacuationService evacuation,
    INoeQueue queue, DeadlineScheduler scheduler, Func<AuthorityTerm> currentTerm, ILogger<SandboxDeadlineWorker> log)
    : BackgroundService
{
    public override async Task StartAsync(CancellationToken cancellationToken)
    {
        await store.InitializeAsync(cancellationToken);
        var interrupted = await store.Write(db => db.Set<SandboxEntity>()
            .Where(s => s.State == "draining" || s.State == "waking")
            .Select(s => s.SandboxId).ToArray(), cancellationToken);
        foreach (string id in interrupted)
        {
            var snapshot = await store.WithSandbox(new(id), box => (box.Status, box.Control.PauseCommitted), cancellationToken);
            if (snapshot.Status.State is not (SandboxState.Draining or SandboxState.Waking))
                continue;
            await arbiter.RecoverTransitionAsync(snapshot.Status,
                snapshot.PauseCommitted || snapshot.Status.State == SandboxState.Waking, currentTerm(), cancellationToken);
        }
        var deadlines = await store.Write(db => db.Set<LifecycleControl>()
            .Where(c => c.DeadlineMs != null).Select(c => c.DeadlineMs!.Value).ToArray(), cancellationToken);
        var topic = SqliteQueueEngine.QueueTopic(SandboxLifecycleStore.DeadlineQueue, QueueLane.Housekeeping);
        foreach (var due in deadlines)
            scheduler.Schedule(due, topic);
        await base.StartAsync(cancellationToken);
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        await foreach (var lease in queue.ConsumeAsync(SandboxLifecycleStore.DeadlineQueue, QueueLane.Housekeeping,
            new ConsumeOptions { MaxBatch = 1 }, stoppingToken))
        {
            try
            {
                var deadline = JsonSerializer.Deserialize<SandboxDeadline>(lease.PayloadJson)!;
                await Process(deadline, stoppingToken);
                await queue.AckAsync(lease, stoppingToken);
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                log.LogWarning(ex, "Sandbox lifecycle deadline {LeaseId} failed", lease.Id);
                await queue.NackAsync(lease, new QueueFailure(ex.GetType().Name), stoppingToken);
            }
        }
    }

    private async Task Process(SandboxDeadline deadline, CancellationToken ct)
    {
        var id = deadline.SandboxId;
        if (!await store.WithSandbox(id, box => box.Matches(deadline), ct))
            return;
        switch (deadline.Action)
        {
            case "held":
                if (!await arbiter.SendActivityHeartbeatIfHeldAsync(id, ct) &&
                    await arbiter.ShouldSendKeepaliveHeartbeat(id, ct))
                    throw new IOException("Guest heartbeat failed.");
                break;
            case "peer":
                if (!await evacuation.RetryPeer(id, currentTerm(), ct))
                    throw new IOException("NetBird peer deletion remains unconfirmed.");
                break;
            case "sleep":
                var result = await arbiter.Sleep(id, currentTerm(), deadline, ct);
                if (!result.IsSuccess)
                    log.LogInformation("Sleep deferred for {SandboxId}: {Reason}", id, result.Error.Message);
                break;
            case "delete":
                // §10.6 gates destructive auto-delete on T21. The timer only evaluates eligibility.
                var check = await evacuation.EvaluateDeletionEligibilityAsync(id, ct);
                await store.WithSandbox(id, box =>
                {
                    if (box.Matches(deadline))
                        box.SetDeadline(null);
                    return true;
                }, ct);
                log.LogInformation("Deletion eligibility for {SandboxId}: {Eligible}, {Blockers} blockers",
                    id, check.Eligible, check.BlockingReasons.Count);
                break;
            default:
                throw new InvalidDataException("Unknown sandbox deadline.");
        }
    }
}
