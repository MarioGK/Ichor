using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Mesh.Crdt;

namespace Noe.Mesh.Oplog;

public static class NoeMeshOplogServiceCollectionExtensions
{
    /// <summary>
    /// Register after the main SQLite writer. The host provides the domain state applier and
    /// delta replayer and seeds the incarnation tracker from trusted peer registrations.
    /// </summary>
    public static IServiceCollection AddNoeMeshOplog(this IServiceCollection services, PeerIncarnation local)
    {
        ArgumentNullException.ThrowIfNull(local);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<PeerIncarnationTracker>();
        services.TryAddSingleton(sp => new SqliteOplogStore(sp.GetRequiredService<ISqliteWriteExecutor>(), local,
            sp.GetRequiredService<PeerIncarnationTracker>(), sp.GetRequiredService<TimeProvider>(),
            sp.GetRequiredService<IOplogDeltaReplayer>()));
        services.TryAddSingleton<IOplogStore>(sp => sp.GetRequiredService<SqliteOplogStore>());
        services.TryAddSingleton(sp => sp.GetRequiredService<SqliteOplogStore>().Cursors);
        services.TryAddSingleton<SnapshotGenerationManager>();
        services.TryAddSingleton<SnapshotInstaller>();
        services.TryAddSingleton<IOplogSnapshotSync>(sp => sp.GetRequiredService<SnapshotInstaller>());
        services.AddHostedService<Initializer>();
        return services;
    }

    private sealed class Initializer(SqliteOplogStore store) : IHostedService
    {
        public Task StartAsync(CancellationToken cancellationToken) => store.InitializeAsync(cancellationToken).AsTask();
        public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
    }
}
