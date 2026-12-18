using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Provider.Antigravity.Elicitation;
using Noe.Provider.Antigravity.Mcp;
using Noe.Provider.Antigravity.Transport;

namespace Noe.Provider.Antigravity;

/// <summary>DI registration for the first-party Antigravity ACP adapter (E07).</summary>
public static class NoeAntigravityProviderServiceCollectionExtensions
{
    /// <summary>Service key of the adapter in keyed registrations.</summary>
    public const string ServiceKey = "antigravity";

    /// <summary>
    /// Registers <see cref="AntigravityProviderAdapter"/> (keyed <c>"antigravity"</c> and as an enumerable
    /// <see cref="INoeProviderAdapter"/>), its process transport factory and the Connect-RPC MCP
    /// readiness client. Register an <see cref="IAntigravityElicitationHandler"/> to route forms to "Needs you";
    /// without one, elicitations are declined.
    /// </summary>
    public static IServiceCollection AddNoeAntigravityProvider(
        this IServiceCollection services,
        Action<AntigravityProviderOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<AntigravityProviderOptions>();
        if (configure is not null)
            optionsBuilder.Configure(configure);

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<AntigravityProviderOptions>>().Value);
        services.TryAddSingleton<IAntigravityAcpTransportFactory>(sp =>
            new ProcessAntigravityAcpTransportFactory(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IMcpReadinessClient>(sp => new AntigravityMcpReadinessClient(
            sp.GetRequiredService<AntigravityProviderOptions>().McpReadiness,
            handler: null,
            sp.GetService<TimeProvider>()));

        services.TryAddSingleton(sp => new AntigravityProviderAdapter(
            sp.GetRequiredService<AntigravityProviderOptions>(),
            sp.GetRequiredService<IAntigravityAcpTransportFactory>(),
            sp.GetRequiredService<IMcpReadinessClient>(),
            sp.GetService<IAntigravityElicitationHandler>(),
            sp.GetService<TimeProvider>(),
            sp.GetService<ILogger<AntigravityProviderAdapter>>()));

        services.TryAddKeyedSingleton<INoeProviderAdapter>(ServiceKey, (sp, _) => sp.GetRequiredService<AntigravityProviderAdapter>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<INoeProviderAdapter, AntigravityProviderAdapter>(
            static sp => sp.GetRequiredService<AntigravityProviderAdapter>()));

        return services;
    }
}
