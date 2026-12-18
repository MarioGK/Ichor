using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>
/// Dependency-injection registration helpers for N03 logical peer transport
/// and N04 generation-bound journal &amp; attachment replication.
/// </summary>
public static class NoeMeshTransportServiceCollectionExtensions
{
    public static IServiceCollection AddNoeMeshTransportAndReplication(
        this IServiceCollection services,
        PeerIncarnation localIdentity,
        Action<PeerTransportOptions>? configureTransport = null,
        Action<JournalReplicationOptions>? configureReplication = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(localIdentity);

        var transportOptionsBuilder = services.AddOptions<PeerTransportOptions>();
        if (configureTransport is not null)
            transportOptionsBuilder.Configure(configureTransport);

        var replicationOptionsBuilder = services.AddOptions<JournalReplicationOptions>();
        if (configureReplication is not null)
            replicationOptionsBuilder.Configure(configureReplication);

        services.TryAddSingleton(localIdentity);
        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<PeerTransportOptions>>().Value);
        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<JournalReplicationOptions>>().Value);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IPeerStateChecker, InMemoryPeerStateChecker>();

        services.TryAddSingleton(sp =>
            new LogicalPeerTransportRegistry(
                sp.GetRequiredService<PeerIncarnation>(),
                sp.GetRequiredService<IPeerWireDialer>(),
                sp.GetRequiredService<IPeerStateChecker>(),
                sp.GetRequiredService<PeerTransportOptions>(),
                sp.GetRequiredService<TimeProvider>()));

        services.TryAddSingleton(sp =>
            new JournalAttachmentReplicator(
                sp.GetRequiredService<PeerIncarnation>().PeerId,
                sp.GetRequiredService<ThreadJournalStore>(),
                sp.GetRequiredService<AttachmentCasStore>(),
                sp.GetRequiredService<IJournalReferenceStore>(),
                sp.GetRequiredService<JournalReplicationOptions>(),
                sp.GetRequiredService<TimeProvider>(),
                sp.GetService<IAuthoritativeThreadOwnershipResolver>(),
                () => sp.GetService<ISqliteWriteExecutor>()));

        services.TryAddSingleton<IJournalReplicator>(sp => sp.GetRequiredService<JournalAttachmentReplicator>());

        return services;
    }
}
