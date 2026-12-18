using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Agents.Checkpoints;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Dependency-injection registration helpers for specialist registry (A02),
/// dynamic parallel flash swarm <c>fan_out</c> dispatcher and work-item orchestrator (A03),
/// and checkpoint rollback/undo service (A05).
/// </summary>
public static class NoeAgentsOrchestrationServiceCollectionExtensions
{
    public static IServiceCollection AddNoeAgentOrchestration(
        this IServiceCollection services,
        Action<SpecialistRegistryOptions>? configureSpecialists = null,
        Action<FanOutDispatcherOptions>? configureFanOut = null,
        Action<CheckpointRollbackOptions>? configureCheckpoints = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var specialistOptions = new SpecialistRegistryOptions();
        configureSpecialists?.Invoke(specialistOptions);

        var fanOutOptions = new FanOutDispatcherOptions();
        configureFanOut?.Invoke(fanOutOptions);

        var checkpointOptions = new CheckpointRollbackOptions();
        configureCheckpoints?.Invoke(checkpointOptions);

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(specialistOptions);
        services.TryAddSingleton(fanOutOptions);
        services.TryAddSingleton(checkpointOptions);

        // Provider profiles & FlashRouter (E04).
        services.TryAddSingleton(static sp =>
        {
            var time = sp.GetRequiredService<TimeProvider>();
            var wire = EndpointWireCatalog.CreateDefault();
            var pricing = VersionedPricingCatalog.CreateDefault(new DeepSeekPeakSchedule());
            var asOf = DateOnly.FromDateTime(time.GetUtcNow().UtcDateTime);
            return ModelProfileRegistry.CreateBuiltIn(wire, pricing, asOf);
        });

        services.TryAddSingleton(static sp =>
            FlashRouter.CreateDefault(sp.GetRequiredService<TimeProvider>()));

        // Specialist registry (A02).
        services.TryAddSingleton<SpecialistRegistryService>();
        services.TryAddSingleton<ISpecialistRegistry>(static sp => sp.GetRequiredService<SpecialistRegistryService>());

        // Git worktree leases & checkpoints (D12).
        services.TryAddSingleton<GitProcessRunner>();
        services.TryAddSingleton<IMutationLeaseStore, InMemoryMutationLeaseStore>();
        services.TryAddSingleton(static sp => new WorktreeMutationLeaseManager(
            sp.GetRequiredService<IMutationLeaseStore>(),
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<WorktreeMutationLeaseAdapter>();
        services.TryAddSingleton<IWorktreeMutationLeaseService>(
            static sp => sp.GetRequiredService<WorktreeMutationLeaseAdapter>());

        services.TryAddSingleton<ICheckpointStore, InMemoryCheckpointStore>();
        services.TryAddSingleton(static sp => new GitCheckpointManager(
            sp.GetRequiredService<GitProcessRunner>(),
            sp.GetRequiredService<WorktreeMutationLeaseManager>(),
            sp.GetRequiredService<ICheckpointStore>(),
            sp.GetRequiredService<TimeProvider>()));

        // Checkpoint rollback/undo service (A05).
        services.TryAddSingleton<CheckpointRollbackService>();
        services.TryAddSingleton<ICheckpointService>(
            static sp => sp.GetRequiredService<CheckpointRollbackService>());

        // Fan-out dispatcher & work-item orchestrator (A03).
        services.TryAddSingleton<FanOutDispatcher>();
        services.TryAddSingleton<IFanOutDispatcher>(static sp => sp.GetRequiredService<FanOutDispatcher>());
        services.TryAddSingleton<WorkItemOrchestrator>();

        return services;
    }
}
