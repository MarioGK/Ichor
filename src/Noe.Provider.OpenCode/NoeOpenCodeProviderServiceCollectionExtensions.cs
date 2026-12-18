using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Options;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode;

/// <summary>
/// DI registration helpers for the Noe OpenCode v1 and v2 direct HTTP/SSE provider adapters (E05b, E05c).
/// </summary>
public static class NoeOpenCodeProviderServiceCollectionExtensions
{
    public const string ProviderKey = "opencode";

    public static IServiceCollection AddNoeOpenCodeProvider(
        this IServiceCollection services,
        Action<OpenCodeProviderOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var optionsBuilder = services.AddOptions<OpenCodeProviderOptions>();
        if (configure is not null)
        {
            optionsBuilder.Configure(configure);
        }

        services.TryAddSingleton(sp => sp.GetRequiredService<IOptions<OpenCodeProviderOptions>>().Value);
        services.TryAddSingleton<IProcessInspector>(_ => SystemProcessInspector.Shared);
        services.TryAddSingleton<IOpenCodeProcessLauncher>(sp => new SystemOpenCodeProcessLauncher(
            sp.GetRequiredService<IProcessInspector>(),
            sp.GetService<TimeProvider>()));
        services.TryAddSingleton<OpenCodeVersionProbe>(sp => new OpenCodeVersionProbe(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<OpenCodeSseReader>(sp => new OpenCodeSseReader(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<OpenCodeProviderFactory>(sp => new OpenCodeProviderFactory(
            handlerFactory: null,
            processLauncher: sp.GetService<IOpenCodeProcessLauncher>(),
            serverLedger: sp.GetService<OpenCodeServerLedger>(),
            processInspector: sp.GetService<IProcessInspector>(),
            portAllocator: null,
            timeProvider: sp.GetService<TimeProvider>()));
        services.TryAddKeyedSingleton<OpenCodeProviderFactory>(
            ProviderKey,
            (sp, _) => sp.GetRequiredService<OpenCodeProviderFactory>());

        return services;
    }
}
