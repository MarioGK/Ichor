using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Git.Runner;
using Noe.Git.Transfer;
using Noe.Git.Worktrees;

namespace Noe.Compaction.Transfer;

public static class NoeCompactionTransferServiceCollectionExtensions
{
    /// <summary>Register alongside authority, ledger and journals. For Mode A pass
    /// SqliteTransferStore.CoCommitAsync as the log's CoCommit callback. Supply the host
    /// runtimes and spool for local workspaces, or register remote agents before calling.</summary>
    public static IServiceCollection AddNoeThreadTransfer(this IServiceCollection services,
        string? spoolDirectory = null, bool inMemory = false)
    {
        services.TryAddSingleton(TimeProvider.System);
        if (inMemory)
        {
            services.TryAddSingleton<ITransferStore, InMemoryTransferStore>();
            services.TryAddSingleton<InMemoryTransferAgent>();
            services.TryAddSingleton<ITransferSourceAgent>(sp => sp.GetRequiredService<InMemoryTransferAgent>());
            services.TryAddSingleton<ITransferDestinationAgent>(sp => sp.GetRequiredService<InMemoryTransferAgent>());
        }
        else
        {
            services.TryAddSingleton<ITransferStore, SqliteTransferStore>();
            if (spoolDirectory != null) services.TryAddSingleton(new TransferSpool(spoolDirectory));
            services.TryAddSingleton<GitProcessRunner>();
            services.TryAddSingleton<GitTransferPackageExporter>();
            services.TryAddSingleton<GitTransferPackageImporter>();
            services.TryAddSingleton<CloneLockRegistry>();
            services.TryAddSingleton<WorktreeMutationLeaseManager>();
            services.TryAddSingleton<ITransferSourceAgent, WorkspaceTransferSourceAgent>();
            services.TryAddSingleton<ITransferDestinationAgent, WorkspaceTransferDestinationAgent>();
        }
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IEffectReconciler, ThreadTransferReconciler>());
        services.TryAddSingleton<ThreadTransferOrchestrator>();
        services.TryAddSingleton<IThreadTransferService>(sp => sp.GetRequiredService<ThreadTransferOrchestrator>());
        return services;
    }
}
