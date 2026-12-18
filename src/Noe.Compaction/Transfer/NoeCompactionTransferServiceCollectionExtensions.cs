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
            AddTransferProjection(services);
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

    // Mode A enumerates hooks, while Mode B resolves just one. Expose one ordered
    // projection to both, leaving construction, lifetime and disposal to DI.
    private static readonly object ProjectionKey = new();

    private static void AddTransferProjection(IServiceCollection services)
    {
        var type = typeof(IAuthorityEntryProjectionHook);
        var existing = services.Where(d => !d.IsKeyedService && d.ServiceType == type).ToArray();
        if (existing.Length == 0)
        {
            services.AddSingleton<IAuthorityEntryProjectionHook, SqliteTransferAuthorityProjectionHook>();
            return;
        }
        if (existing is [var only] && (only.ImplementationType == typeof(SqliteTransferAuthorityProjectionHook) ||
            only.ImplementationInstance is SqliteTransferAuthorityProjectionHook or CompositeAuthorityEntryProjectionHook ||
            only.ImplementationFactory == ComposeProjections)) return;

        foreach (var descriptor in existing)
        {
            services.Remove(descriptor);
            if (descriptor.ImplementationFactory == ComposeProjections) continue;
            services.Add(descriptor.ImplementationInstance is { } instance
                ? ServiceDescriptor.KeyedSingleton(type, ProjectionKey, instance)
                : descriptor.ImplementationFactory is { } factory
                    ? ServiceDescriptor.DescribeKeyed(type, ProjectionKey, (sp, _) => factory(sp), descriptor.Lifetime)
                    : ServiceDescriptor.DescribeKeyed(type, ProjectionKey, descriptor.ImplementationType!, descriptor.Lifetime));
        }
        services.Add(ServiceDescriptor.Describe(type, ComposeProjections, existing.Max(d => d.Lifetime)));
    }

    private static IAuthorityEntryProjectionHook ComposeProjections(IServiceProvider services)
    {
        var hooks = services.GetKeyedServices<IAuthorityEntryProjectionHook>(ProjectionKey).ToList();
        // A factory may itself provide the transfer hook.
        if (!hooks.Any(h => h is SqliteTransferAuthorityProjectionHook or CompositeAuthorityEntryProjectionHook))
            hooks.Add(new SqliteTransferAuthorityProjectionHook(services.GetService<ModeAOptions>()));
        return hooks.Count == 1 ? hooks[0] : new CompositeAuthorityEntryProjectionHook(hooks);
    }

    private sealed class CompositeAuthorityEntryProjectionHook(List<IAuthorityEntryProjectionHook> hooks)
        : IAuthorityEntryProjectionHook
    {
        public async ValueTask ApplyAsync(IWriteUnit unit, CommittedCommand entry, CancellationToken ct)
        {
            foreach (var hook in hooks)
                await hook.ApplyAsync(unit, entry, ct);
        }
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
