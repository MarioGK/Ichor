using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Provider.Pi.Transport;
using Noe.Providers.DirectApi;

namespace Noe.Compaction.Adapters;

public static class NoeCompactionAdaptersServiceCollectionExtensions
{
    /// <summary>
    /// Supply the host's epoch-bound session lookup to enable Direct API speculative capabilities.
    /// Call before AddNoePiProvider or supply a PiCompactionTransportFactory around the custom transport.
    /// Register the bridges' AsProvider views in the provider registry used by AddNoeBackgroundCompaction.
    /// </summary>
    public static IServiceCollection AddNoeCompactionAdapters(this IServiceCollection services,
        Func<ProviderSession, IAgentSpeculativeCompactionSession?>? resolveAgent = null)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<CompactionFlightGate>();
        services.TryAddSingleton<IPiRpcTransportFactory>(sp => new PiCompactionTransportFactory(
            new ProcessPiRpcTransportFactory(sp.GetRequiredService<TimeProvider>())));
        if (resolveAgent != null)
        {
            services.TryAddSingleton(sp => new CodeAltaSessionSpeculativeBackend(resolveAgent, sp.GetRequiredService<TimeProvider>()));
            services.TryAddSingleton<ISpeculativeCompactionBackend>(sp => sp.GetRequiredService<CodeAltaSessionSpeculativeBackend>());
        }
        services.TryAddSingleton<DirectApiSpeculativeCompactionBridge>();
        services.TryAddSingleton<CodexAsyncCompactionAdapter>();
        services.TryAddSingleton<PiCompactionCoordinator>();
        return services;
    }
}
