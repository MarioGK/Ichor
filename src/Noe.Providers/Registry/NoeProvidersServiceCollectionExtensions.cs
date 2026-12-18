using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Providers;
using Noe.Execution.Concurrency;
using Noe.Providers.DirectApi;
using Noe.Providers.Profiles;
using Noe.Providers.Routing;

namespace Noe.Providers.Registry;

/// <summary>DI registration helpers for Noe provider profiles, capability registry, and Direct API adapter (E03 + E09).</summary>
public static class NoeProvidersServiceCollectionExtensions
{
    public static IServiceCollection AddNoeProviders(
        this IServiceCollection services,
        DirectApiOptions? directApiOptions = null,
        DateOnly? effectiveDate = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.TryAddSingleton(_ => EndpointWireCatalog.CreateDefault());
        services.TryAddSingleton(_ => VersionedPricingCatalog.CreateDefault());
        services.TryAddSingleton(_ => new EmberOutputGuard());
        services.TryAddSingleton(sp =>
        {
            var asOf = effectiveDate ?? DateOnly.FromDateTime(
                (sp.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow().UtcDateTime);
            return ModelProfileRegistry.CreateBuiltIn(
                sp.GetRequiredService<EndpointWireCatalog>(),
                sp.GetRequiredService<VersionedPricingCatalog>(),
                asOf);
        });

        services.TryAddSingleton<ProviderCapabilityRegistry>(sp =>
            new ProviderCapabilityRegistry(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IProviderCapabilityRegistry>(sp =>
            sp.GetRequiredService<ProviderCapabilityRegistry>());

        if (directApiOptions is not null)
        {
            services.TryAddSingleton(directApiOptions);
            services.TryAddSingleton<DirectApiProviderAdapter>(sp =>
            {
                var options = sp.GetRequiredService<DirectApiOptions>();
                var keyProvider = sp.GetRequiredService<IApiKeyProvider>();
                var httpClient = new HttpClient(DirectApiOptions.CreateNoRedirectHandler(), disposeHandler: true)
                {
                    Timeout = options.RequestTimeout,
                };
                return new DirectApiProviderAdapter(
                    options,
                    keyProvider,
                    httpClient,
                    sp.GetService<EndpointWireCatalog>(),
                    sp.GetService<VersionedPricingCatalog>(),
                    sp.GetService<EmberOutputGuard>(),
                    sp.GetService<AimdConcurrencyGovernor>(),
                    sp.GetService<ISpeculativeCompactionBackend>(),
                    sp.GetService<TimeProvider>());
            });
            services.TryAddKeyedSingleton<INoeProviderAdapter>("direct-api", (sp, _) =>
                sp.GetRequiredService<DirectApiProviderAdapter>());
            services.AddSingleton<INoeProviderAdapter>(sp =>
                sp.GetRequiredKeyedService<INoeProviderAdapter>("direct-api"));
        }

        return services;
    }
}
