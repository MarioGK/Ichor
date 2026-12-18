using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Authority;
using Noe.Authority.ModeA;
using Noe.Contracts.Mesh;
using Noe.Data;
using Noe.Git.Runner;
using Noe.Git.Transfer;
using Noe.Git.Worktrees;

namespace Noe.Compaction.Transfer;

public sealed class SqliteTransferAuthorityProjectionHook(ModeAOptions? modeA = null) : IAuthorityEntryProjectionHook
{
    public ValueTask ApplyAsync(IWriteUnit unit, CommittedCommand entry, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (entry.Command.Kind != TransferSnapshot.CommandKind) return ValueTask.CompletedTask;
        // Historical repair also visits our own commits. Only a new local
        // submission needs proof of a live dispatch reservation.
        if (modeA is { CoCommit: null } && modeA.LocalPeerId == entry.AuthorityPeerId &&
            !SqliteTransferStore.IsAppliedModeAEntry(unit, entry))
            return SqliteTransferStore.CoCommitAsync(unit, entry);
        SqliteTransferStore.ApplyCommittedTransferProjection(unit, entry);
        return ValueTask.CompletedTask;
    }
}

public static class NoeCompactionTransferServiceCollectionExtensions
{
    /// <summary>Register alongside authority, ledger and journals. For Mode A pass
    /// SqliteTransferStore.CoCommitAsync as the log's CoCommit callback. Supply the host
    /// runtimes and spool for local workspaces, or register remote agents before calling.
    /// For a spool under the provisioned Noe data directory, flush through that
    /// durable directory. Other layouts can register a bounded DirectorySync.</summary>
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
                services.TryAddSingleton(sp => new TransferSpool(spoolDirectory, SpoolSync(sp, spoolDirectory)));
            services.TryAddSingleton<GitProcessRunner>();
            services.TryAddSingleton(sp => new GitTransferPackageExporter(sp.GetRequiredService<GitProcessRunner>(),
                sp.GetService<TransferSpool>()?.Sync ?? sp.GetService<DirectorySync>()));
            services.TryAddSingleton(sp => new GitTransferPackageImporter(sp.GetRequiredService<GitProcessRunner>(),
                sp.GetService<TransferSpool>()?.Sync ?? sp.GetService<DirectorySync>()));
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

    private static DirectorySync SpoolSync(IServiceProvider services, string spoolDirectory)
    {
        if (services.GetService<DirectorySync>() is { } configured) return configured;
        if (services.GetService<NoeDataPaths>() is { } paths && Directory.Exists(paths.DataDirectory))
        {
            var relative = Path.GetRelativePath(paths.DataDirectory, spoolDirectory);
            if (!Path.IsPathRooted(relative) && relative != ".." &&
                !relative.StartsWith($"..{Path.DirectorySeparatorChar}", StringComparison.Ordinal))
                return new DirectorySync(stopAtDirectory: paths.DataDirectory);
        }
        return DirectorySync.Default;
    }
}
