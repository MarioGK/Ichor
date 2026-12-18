using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Provider.Pi.Transport;

namespace Noe.Provider.Pi;

/// <summary>DI registration helpers for the Noe Pi direct RPC provider adapter (E08).</summary>
public static class NoePiProviderServiceCollectionExtensions
{
    public const string ProviderKey = "pi";

    private static readonly System.Reflection.MethodInfo ResolvePiAdapterMethod =
        ((Func<IServiceProvider, INoeProviderAdapter>)ResolvePiAdapter).Method;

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

        services.TryAddKeyedSingleton<INoeProviderAdapter>(ProviderKey, (sp, _) => sp.GetRequiredService<PiProviderAdapter>());

        if (!services.Any(d =>
                !d.IsKeyedService
                && d.ServiceType == typeof(INoeProviderAdapter)
                && d.ImplementationFactory?.Method == ResolvePiAdapterMethod))
        {
            services.AddSingleton<INoeProviderAdapter>(ResolvePiAdapter);
        }

        return services;
    }

    private static INoeProviderAdapter ResolvePiAdapter(IServiceProvider sp) =>
        sp.GetRequiredKeyedService<INoeProviderAdapter>(ProviderKey);
}
