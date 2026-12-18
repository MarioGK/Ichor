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
using Noe.Sandboxes.Placement;

namespace Noe.Sandboxes.Lifecycle;

public static class NoeSandboxLifecycleServiceCollectionExtensions
{
    /// <summary>Register with the noe.db writer, queue, ledger, mesh and sandbox provider. The host
    /// supplies ISandboxDrainHook and records the complete local inventory or overrides its reader.</summary>
    public static IServiceCollection AddNoeSandboxLifecycle(this IServiceCollection services,
        Agent37ProviderOptions? options = null, SandboxEvacuationOptions? evacuation = null)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(sp =>
        {
            var settings = options ?? sp.GetService<Agent37ClientOptions>()?.Provider ?? new Agent37ProviderOptions();
            var validation = settings.Validate();
            return validation.IsSuccess ? settings : throw new ArgumentException(validation.Error.Message, nameof(options));
        });
        services.TryAddSingleton(evacuation ?? new SandboxEvacuationOptions());
        services.TryAddSingleton<IRestoreDrillGate, SqliteRestoreDrillGate>();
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
            sp.GetRequiredService<IExecutionLedger>, sp.GetRequiredService<IMeshProvider>(),
            sp.GetRequiredService<IRestoreDrillGate>()));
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
        var ids = await store.Write(db => db.Set<SandboxEntity>()
            .Where(s => s.MeshPeerId != null || s.State == "draining" || s.State == "waking" ||
                s.State == "starting" || s.State == "deleting")
            .Select(s => s.SandboxId).ToArray(), cancellationToken);
        foreach (string id in ids)
        {
            var snapshot = await store.WithSandbox(new(id), box =>
            {
                box.PublishPeerState();
                return (box.Status, box.Control.PauseCommitted);
            }, cancellationToken);
            try
            {
                switch (snapshot.Status.State)
                {
                    case SandboxState.Deleting:
                        var recovery = await evacuation.DeleteWithEvacuationAsync(new(id), currentTerm(), cancellationToken);
                        if (!recovery.IsSuccess)
                            log.LogWarning("Deletion of {SandboxId} pending: {Reason}", id, recovery.Error.Message);
                        break;
                    case SandboxState.Draining:
                        await arbiter.RecoverTransitionAsync(snapshot.Status, snapshot.PauseCommitted,
                            currentTerm(), cancellationToken);
                        break;
                    case SandboxState.Waking or SandboxState.Starting:
                        await arbiter.RecoverWakeAsync(new(id), null, currentTerm(), cancellationToken);
                        break;
                }
            }
            catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
            {
                log.LogWarning(ex, "Lifecycle recovery for {SandboxId} remains pending", id);
            }
        }
        await store.ReconcileDeadlinesAsync(cancellationToken);
        var deadlines = await store.Write(db => db.Set<LifecycleControl>()
            .Where(c => c.DeadlineMs != null).Select(c => c.DeadlineMs!.Value).ToArray(), cancellationToken);
        var topic = SqliteQueueEngine.QueueTopic(SandboxLifecycleStore.DeadlineQueue, QueueLane.Housekeeping);
        foreach (var due in deadlines)
            scheduler.Schedule(due, topic);
        await base.StartAsync(cancellationToken);
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        Task.WhenAll(Consume(QueueLane.Housekeeping, stoppingToken), Consume(QueueLane.Control, stoppingToken));

    private async Task Consume(QueueLane lane, CancellationToken ct)
    {
        await foreach (var lease in queue.ConsumeAsync(SandboxLifecycleStore.DeadlineQueue, lane,
            new ConsumeOptions { MaxBatch = 1 }, ct))
        {
            SandboxDeadline? deadline = null;
            try
            {
                if (lane == QueueLane.Control)
                    await ProcessWake(lease, ct);
                else
                {
                    deadline = JsonSerializer.Deserialize<SandboxDeadline>(lease.PayloadJson)
                        ?? throw new InvalidDataException("Missing lifecycle deadline.");
                    await Process(deadline, ct);
                }
                await queue.AckAsync(lease, ct);
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                log.LogWarning(ex, "Sandbox lifecycle delivery {LeaseId} failed", lease.Id);
                var outcome = await queue.NackAsync(lease, new QueueFailure(ex.GetType().Name), ct);
                if (outcome == NackOutcome.DeadLettered && deadline is not null)
                    await store.WithSandbox(deadline.SandboxId, box =>
                    {
                        if (!box.Matches(deadline))
                            return false;
                        // Keep the exhausted delivery for diagnostics. Give ongoing obligations
                        // a fresh timer and a cooldown instead of leaving the old key wedged.
                        box.SetDeadline(null);
                        if (deadline.Action is "held" or "peer" or "wake")
                            box.SetDeadline(deadline with { DueAtMs = box.NowMs + 60_000 });
                        return true;
                    }, ct);
            }
        }
    }

    private static readonly JsonSerializerOptions WakeJson = new(JsonSerializerDefaults.Web)
    {
        RespectRequiredConstructorParameters = true
    };

    private async Task ProcessWake(QueueLease lease, CancellationToken ct)
    {
        var request = JsonSerializer.Deserialize<SandboxLifecycleWakePayload>(lease.PayloadJson, WakeJson);
        if (request is not { Action: "wake" } || request.ProjectId == default || request.SandboxId == default ||
            !Enum.IsDefined(request.Trigger) || request.RequestedAtUtc == default)
            throw new InvalidDataException("Invalid execution intent.");
        var term = currentTerm();
        if (lease.AuthorityTerm != default && lease.AuthorityTerm != term)
            return;
        var result = await arbiter.Wake(request.SandboxId, term, request, ct);
        if (!result.IsSuccess)
            log.LogInformation("Wake skipped for {SandboxId}: {Reason}", request.SandboxId, result.Error.Message);
    }

    private async Task Process(SandboxDeadline deadline, CancellationToken ct)
    {
        var id = deadline.SandboxId;
        if (!await store.WithSandbox(id, box => box.Matches(deadline), ct))
            return;
        switch (deadline.Action)
        {
            case "wake":
                await arbiter.RecoverWakeAsync(id, deadline, currentTerm(), ct);
                break;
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
