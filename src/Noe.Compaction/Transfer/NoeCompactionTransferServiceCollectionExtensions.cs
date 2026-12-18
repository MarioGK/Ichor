using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Authority;
using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Git.Runner;
using Noe.Git.Transfer;
using Noe.Git.Worktrees;

namespace Noe.Compaction.Transfer;

public sealed class SqliteTransferAuthorityProjectionHook(ModeAOptions? modeA = null) : IAuthorityEntryProjectionHook
{
    public ValueTask ApplyAsync(IWriteUnit unit, CommittedCommand entry, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        // Mode A also calls the hook for local submissions when no CoCommit was supplied.
        if (modeA is { CoCommit: null } && modeA.LocalPeerId == entry.AuthorityPeerId)
            return SqliteTransferStore.CoCommitAsync(unit, entry);
        SqliteTransferStore.ApplyCommittedTransferProjection(unit, entry);
        return ValueTask.CompletedTask;
    }
}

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
            services.TryAddSingleton<IAuthorityEntryProjectionHook, SqliteTransferAuthorityProjectionHook>();
            if (spoolDirectory != null)
                services.TryAddSingleton(sp => new TransferSpool(spoolDirectory, sp.GetService<DirectorySync>()));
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
