using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Mesh;
using Noe.Secrets.Service;

namespace Noe.Registry.Mcp;

/// <summary>
/// Dependency injection registration helpers for the Noe MCP manager subsystem (N08).
/// </summary>
public static class NoeMcpServiceCollectionExtensions
{
    public static IServiceCollection AddNoeMcpRegistry(
        this IServiceCollection services,
        Action<NoeMcpOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new NoeMcpOptions();
        configure?.Invoke(options);

        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(options.MaxConfigBytes, 0, nameof(options.MaxConfigBytes));
        ArgumentOutOfRangeException.ThrowIfLessThan(options.MaxProxySchemaBytes, 2, nameof(options.MaxProxySchemaBytes));

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IMcpUpstreamAdapter>(StandaloneMcpUpstreamAdapter.Default);
        services.TryAddSingleton<OAuthRefreshCoordinator>();
        services.TryAddSingleton(McpCompatibilityMatrix.Default);
        services.TryAddSingleton(sp => new McpConfigImporter(
            adapter: sp.GetRequiredService<IMcpUpstreamAdapter>(),
            maxConfigBytes: sp.GetRequiredService<NoeMcpOptions>().MaxConfigBytes));
        services.TryAddSingleton(sp => new McpToolExposureService(
            invoker: null,
            adapter: sp.GetRequiredService<IMcpUpstreamAdapter>(),
            maxProxySchemaBytes: sp.GetRequiredService<NoeMcpOptions>().MaxProxySchemaBytes));

        services.TryAddSingleton<IMcpStore>(sp =>
        {
            var opts = sp.GetRequiredService<NoeMcpOptions>();
            return !string.IsNullOrWhiteSpace(opts.StoreFilePath)
                ? new JsonFileMcpStore(opts.StoreFilePath)
                : new InMemoryMcpStore();
        });

        services.TryAddSingleton(sp => new McpRegistryService(
            store: sp.GetRequiredService<IMcpStore>(),
            oauthCoordinator: sp.GetRequiredService<OAuthRefreshCoordinator>(),
            compatibilityMatrix: sp.GetRequiredService<McpCompatibilityMatrix>(),
            importer: sp.GetRequiredService<McpConfigImporter>(),
            adapter: sp.GetRequiredService<IMcpUpstreamAdapter>(),
            timeProvider: sp.GetRequiredService<TimeProvider>()));

        services.TryAddSingleton<IMcpRegistry>(sp => sp.GetRequiredService<McpRegistryService>());
        return services;
    }
}
