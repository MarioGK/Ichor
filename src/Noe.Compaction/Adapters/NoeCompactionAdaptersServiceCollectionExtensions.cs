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
    /// Works before or after AddNoePiProvider: the effective IPiRpcTransportFactory (or the default
    /// process factory when none is registered yet) is wrapped exactly once in a PiCompactionTransportFactory.
    /// Register the bridges' AsProvider views in the provider registry used by AddNoeBackgroundCompaction.
    /// </summary>
    public static IServiceCollection AddNoeCompactionAdapters(this IServiceCollection services,
        Func<ProviderSession, IAgentSpeculativeCompactionSession?>? resolveAgent = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<CompactionFlightGate>();
        DecoratePiTransportFactory(services);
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

    /// <summary>
    /// Wraps the effective (last) non-keyed IPiRpcTransportFactory registration in place, or registers
    /// the wrapped default when there is none (a later AddNoePiProvider TryAdd then leaves it alone).
    /// Idempotent: an already wrapped registration is never wrapped again.
    /// </summary>
    private static void DecoratePiTransportFactory(IServiceCollection services)
    {
        var index = -1;
        for (var i = services.Count - 1; i >= 0; i--)
        {
            if (!services[i].IsKeyedService && services[i].ServiceType == typeof(IPiRpcTransportFactory))
            {
                index = i;
                break;
            }
        }

        if (index < 0)
        {
            services.AddSingleton<IPiRpcTransportFactory>(new PiTransportDecoration(null).Create);
            return;
        }

        var previous = services[index];
        if (previous.ImplementationFactory?.Target is PiTransportDecoration ||
            previous.ImplementationInstance is PiCompactionTransportFactory ||
            previous.ImplementationType == typeof(PiCompactionTransportFactory))
            return;

        services[index] = ServiceDescriptor.Singleton<IPiRpcTransportFactory>(new PiTransportDecoration(previous).Create);
    }

    /// <summary>The factory behind a decorated registration; also marks it as already decorated.</summary>
    private sealed class PiTransportDecoration(ServiceDescriptor? previous)
    {
        public IPiRpcTransportFactory Create(IServiceProvider sp)
        {
            var inner = previous switch
            {
                null => new ProcessPiRpcTransportFactory(sp.GetService<TimeProvider>()),
                { ImplementationInstance: IPiRpcTransportFactory instance } => instance,
                { ImplementationFactory: { } factory } => (IPiRpcTransportFactory)factory(sp),
                { ImplementationType: { } type } => (IPiRpcTransportFactory)ActivatorUtilities.CreateInstance(sp, type),
                _ => throw new InvalidOperationException("Unsupported IPiRpcTransportFactory registration."),
            };
            return inner as PiCompactionTransportFactory ?? new PiCompactionTransportFactory(inner);
        }
    }
}
