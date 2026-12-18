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
using Noe.Sandboxes.Bootstrap;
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
        services.TryAddKeyedSingleton<ISandboxProvider>("managed", (sp, _) =>
            NoeSandboxBootstrapServiceCollectionExtensions.ResolvePrimarySandboxProvider(sp));
        services.TryAddSingleton<SandboxLifecycleArbiter>();
        services.TryAddSingleton<ISandboxLifecycleArbiter>(sp => sp.GetRequiredService<SandboxLifecycleArbiter>());
        // Agent37 requires its verifier at construction. Resolve the provider and its ledger only on dispatch.
        services.TryAddSingleton(sp => new SandboxEvacuationService(
            sp.GetRequiredService<SandboxLifecycleStore>(), sp.GetRequiredService<ISandboxEvacuationInventory>(),
            sp.GetRequiredService<SandboxLifecycleArbiter>, () => sp.GetRequiredKeyedService<ISandboxProvider>("managed"),
            sp.GetRequiredService<IExecutionLedger>, sp.GetRequiredService<IMeshProvider>(),
            sp.GetRequiredService<IRestoreDrillGate>()));
        services.TryAddSingleton<ISandboxEvacuationService>(sp => sp.GetRequiredService<SandboxEvacuationService>());
        services.TryAddSingleton<IGenerationBoundDeletionReceiptVerifier>(sp => sp.GetRequiredService<SandboxEvacuationService>());
        services.TryAddSingleton<IDeletionReceiptVerifier>(sp => sp.GetRequiredService<SandboxEvacuationService>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IEffectReconciler, SandboxDeleteReconciler>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IEffectReconciler, NetBirdPeerDeleteReconciler>());
        services.TryAddSingleton<SandboxDeadlineProcessor>();
        services.AddHostedService<SandboxDeadlineWorker>();
        return services;
    }
}

internal sealed class SandboxDeadlineWorker(IServiceProvider services) : BackgroundService
{
    public override async Task StartAsync(CancellationToken cancellationToken)
    {
        // Resolving the writer acquires noe.db.lock. Wait for NoeDbInitializer to finish.
        await services.GetRequiredService<SandboxDeadlineProcessor>().InitializeAsync(cancellationToken);
        await base.StartAsync(cancellationToken);
    }

    protected override Task ExecuteAsync(CancellationToken stoppingToken) =>
        services.GetRequiredService<SandboxDeadlineProcessor>().RunAsync(stoppingToken);
}

internal sealed class SandboxDeadlineProcessor(
    SandboxLifecycleStore store, SandboxLifecycleArbiter arbiter, SandboxEvacuationService evacuation,
    INoeQueue queue, DeadlineScheduler scheduler, Func<AuthorityTerm> currentTerm, TimeProvider clock,
    ILogger<SandboxDeadlineWorker> log)
{
    private bool _recovered;

    public async Task InitializeAsync(CancellationToken ct)
    {
        await store.InitializeAsync(ct);
        var peers = await store.Write(db => db.Set<SandboxEntity>()
            .Where(s => s.MeshPeerId != null).Select(s => s.SandboxId).ToArray(), ct);
        foreach (var id in peers)
            await store.ProjectAsync(new(id), ct);
        _recovered = await TryRecoverAsync(ct);
    }

    private async Task<bool> HasAuthorityAsync(CancellationToken ct)
    {
        try { return await store.HasAuthorityAsync(currentTerm(), ct); }
        catch (InvalidOperationException) { return false; } // Follower or quarantined node.
    }

    private async Task<bool> TryRecoverAsync(CancellationToken ct)
    {
        if (!await HasAuthorityAsync(ct))
            return false;
        try
        {
            var ids = await store.Write(db => db.Set<SandboxEntity>()
                .Where(s => s.State == "draining" || s.State == "waking" || s.State == "starting" || s.State == "deleting")
                .Select(s => s.SandboxId).ToArray(), ct);
            foreach (string id in ids)
            {
                var term = currentTerm();
                var state = await store.WithSandbox(new(id), box =>
                {
                    if (!box.Authoritative(term))
                        throw new InvalidOperationException("Authority changed during lifecycle recovery.");
                    // Older catalogs did not schedule recovery for pending drains or deletes.
                    if (box.Control.DeadlineMs is null)
                        box.Schedule();
                    return box.State;
                }, ct);
                try
                {
                    switch (state)
                    {
                        case SandboxState.Deleting:
                            var recovery = await evacuation.DeleteWithEvacuationAsync(new(id), term, ct);
                            if (!recovery.IsSuccess)
                                log.LogWarning("Deletion of {SandboxId} pending: {Reason}", id, recovery.Error.Message);
                            break;
                        case SandboxState.Draining:
                            await arbiter.RecoverDrainAsync(new(id), null, term, ct);
                            break;
                        case SandboxState.Waking or SandboxState.Starting:
                            await arbiter.RecoverWakeAsync(new(id), null, term, ct);
                            break;
                    }
                }
                catch (Exception ex) when (!ct.IsCancellationRequested)
                {
                    log.LogWarning(ex, "Lifecycle recovery for {SandboxId} remains pending", id);
                }
            }
            await store.ReconcileDeadlinesAsync(ct);
            var deadlines = await store.Write(db => db.Set<LifecycleControl>()
                .Where(c => c.DeadlineMs != null).Select(c => c.DeadlineMs!.Value).ToArray(), ct);
            var topic = SqliteQueueEngine.QueueTopic(SandboxLifecycleStore.DeadlineQueue, QueueLane.Housekeeping);
            foreach (var due in deadlines)
                scheduler.Schedule(due, topic);
            return true;
        }
        catch (InvalidOperationException ex) when (!ct.IsCancellationRequested)
        {
            log.LogWarning(ex, "Lifecycle recovery deferred");
            return false;
        }
    }

    public async Task RunAsync(CancellationToken ct)
    {
        while (!_recovered)
        {
            await Task.Delay(TimeSpan.FromMinutes(1), clock, ct);
            _recovered = await TryRecoverAsync(ct);
        }
        await Task.WhenAll(Consume(QueueLane.Housekeeping, ct), Consume(QueueLane.Control, ct),
            RecoverExpiredDeliveriesAsync(ct));
    }

    private async Task RecoverExpiredDeliveriesAsync(CancellationToken ct)
    {
        // A lease accepted at startup can later expire on its final attempt without a NACK.
        while (true)
        {
            await Task.Delay(TimeSpan.FromMinutes(1), clock, ct);
            try
            {
                if (await store.HasDeadLetteredDeadlinesAsync(ct) && await HasAuthorityAsync(ct))
                    await store.ReconcileDeadlinesAsync(ct);
            }
            catch (InvalidOperationException ex) when (!ct.IsCancellationRequested)
            {
                log.LogWarning(ex, "Expired lifecycle delivery recovery deferred");
            }
        }
    }

    private ValueTask<bool> Rearm(SandboxDeadline deadline, CancellationToken ct) =>
        store.WithSandbox(deadline.SandboxId, box =>
        {
            if (!box.Matches(deadline))
                return false;
            if (!box.Authoritative(box.Term))
                throw new InvalidOperationException("Authority changed while rearming deadline.");
            box.SetDeadline(deadline with { DueAtMs = box.NowMs + 60_000 });
            return true;
        }, ct);

    private async Task Consume(QueueLane lane, CancellationToken ct)
    {
        await foreach (var lease in queue.ConsumeAsync(SandboxLifecycleStore.DeadlineQueue, lane,
            new ConsumeOptions { MaxBatch = 1 }, ct))
        {
            SandboxDeadline? deadline = null;
            try
            {
                if (!await HasAuthorityAsync(ct))
                    throw new InvalidOperationException("Lifecycle delivery requires current authority.");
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
                await RecoverDeliveryAsync(lease, outcome, deadline, ct);
            }
        }
    }

    private async Task RecoverDeliveryAsync(QueueLease lease, NackOutcome outcome, SandboxDeadline? deadline, CancellationToken ct)
    {
        // Authority can return immediately after a NACK that preceded deserialization.
        bool needsReconcile = lease.Lane == QueueLane.Housekeeping &&
            (deadline is null || lease.Attempt >= lease.MaxAttempts || outcome == NackOutcome.DeadLettered);
        while (true)
        {
            try
            {
                if (await HasAuthorityAsync(ct))
                {
                    if (outcome == NackOutcome.DeadLettered && deadline is not null)
                        await Rearm(deadline, ct);
                    if (needsReconcile)
                        await store.ReconcileDeadlinesAsync(ct);
                    return;
                }
            }
            catch (InvalidOperationException ex) when (!ct.IsCancellationRequested)
            {
                log.LogWarning(ex, "Lifecycle deadline recovery deferred for {LeaseId}", lease.Id);
            }
            // After waiting for authority, recover from the persisted deadlines.
            deadline = null;
            needsReconcile = true;
            await Task.Delay(TimeSpan.FromMinutes(1), clock, ct);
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
            case "drain":
                await arbiter.RecoverDrainAsync(id, deadline, currentTerm(), ct);
                await Rearm(deadline, ct);
                break;
            case "delete":
            case "recover-delete":
                var deletion = await evacuation.DeleteWithDeadlineAsync(id, currentTerm(), deadline, ct);
                if (!deletion.IsSuccess)
                {
                    log.LogInformation("Deletion of {SandboxId} deferred: {Reason}", id, deletion.Error.Message);
                    await Rearm(deadline, ct);
                }
                break;
            default:
                throw new InvalidDataException("Unknown sandbox deadline.");
        }
    }
}
