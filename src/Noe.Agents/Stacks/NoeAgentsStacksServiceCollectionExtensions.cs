using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Git.Runner;
using Noe.Git.Worktrees;

namespace Noe.Agents.Stacks;

/// <summary>
/// Dependency-injection registration helpers for stacked PR chains and multi-repository task folders (Packet A04).
/// </summary>
public static class NoeAgentsStacksServiceCollectionExtensions
{
    public static IServiceCollection AddNoeStackedPrsAndTaskFolders(
        this IServiceCollection services,
        Action<TaskFolderServiceOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new TaskFolderServiceOptions();
        configure?.Invoke(options);

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);

        services.TryAddSingleton<IPrStackStore, InMemoryPrStackStore>();
        services.TryAddSingleton<StackedPrService>(sp =>
            new StackedPrService(
                sp.GetRequiredService<IPrStackStore>(),
                sp.GetService<IMergeExecutor>(),
                sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<IStackedPrService>(static sp => sp.GetRequiredService<StackedPrService>());

        services.TryAddSingleton<ITaskFolderStore, InMemoryTaskFolderStore>();
        services.TryAddSingleton<WorktreeMutationLeaseManager>(sp =>
            new WorktreeMutationLeaseManager(timeProvider: sp.GetRequiredService<TimeProvider>()));

        if (!string.IsNullOrWhiteSpace(options.WorktreeRoot))
        {
            services.TryAddSingleton<GitProcessRunner>();
            services.TryAddSingleton<CloneLockRegistry>();
            services.TryAddSingleton<GitWorktreeManager>(sp =>
                new GitWorktreeManager(
                    sp.GetRequiredService<GitProcessRunner>(),
                    sp.GetRequiredService<CloneLockRegistry>(),
                    sp.GetRequiredService<WorktreeMutationLeaseManager>()));
            services.TryAddSingleton<MultiRepoTaskFolders>(sp =>
                new MultiRepoTaskFolders(
                    sp.GetRequiredService<GitWorktreeManager>(),
                    sp.GetRequiredService<TaskFolderServiceOptions>().WorktreeRoot!));
        }

        services.TryAddSingleton<TaskFolderService>(sp =>
            new TaskFolderService(
                sp.GetRequiredService<ITaskFolderStore>(),
                sp.GetService<MultiRepoTaskFolders>(),
                sp.GetService<WorktreeMutationLeaseManager>(),
                sp.GetService<IMergeExecutor>(),
                sp.GetRequiredService<TimeProvider>(),
                sp.GetRequiredService<TaskFolderServiceOptions>(),
                sp.GetService<CloneLockRegistry>()));
        services.TryAddSingleton<ITaskFolderService>(static sp => sp.GetRequiredService<TaskFolderService>());

        return services;
    }
}
