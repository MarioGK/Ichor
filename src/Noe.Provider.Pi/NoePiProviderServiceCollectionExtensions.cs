using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Provider.Pi.Transport;

namespace Noe.Provider.Pi;

/// <summary>DI registration helpers for the Noe Pi direct RPC provider adapter (E08).</summary>
public static class NoePiProviderServiceCollectionExtensions
{
    public static IServiceCollection AddNoePiProvider(
        this IServiceCollection services,
        Action<PiProviderOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<PiProviderOptions>();
        if (configure is not null)
        {
            optionsBuilder.Configure(configure);
        }

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<PiProviderOptions>>().Value);
        services.TryAddSingleton<IPiRpcTransportFactory>(sp =>
            new ProcessPiRpcTransportFactory(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IPiCliVersionRunner, ProcessPiCliVersionRunner>();

        services.TryAddSingleton<PiProviderAdapter>(sp => new PiProviderAdapter(
            sp.GetRequiredService<PiProviderOptions>(),
            sp.GetRequiredService<IPiRpcTransportFactory>(),
            sp.GetRequiredService<IPiCliVersionRunner>(),
            sp.GetService<TimeProvider>()));

        services.TryAddKeyedSingleton<INoeProviderAdapter>("pi", (sp, _) => sp.GetRequiredService<PiProviderAdapter>());
        services.TryAddSingleton<INoeProviderAdapter>(sp => sp.GetRequiredService<PiProviderAdapter>());

        return services;
    }
}
