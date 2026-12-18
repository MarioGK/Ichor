using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Agents.Drive;

namespace Noe.Agents.Bot;

/// <summary>
/// Dependency-injection registration helpers for the Project Bot service, version-CAS Drive store,
/// and nested sticky <c>AGENTS.md</c> loader.
/// </summary>
public static class NoeAgentsBotServiceCollectionExtensions
{
    public static IServiceCollection AddNoeProjectBotAndDrive(
        this IServiceCollection services,
        Action<DriveStoreOptions>? configureDrive = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new DriveStoreOptions();
        configureDrive?.Invoke(options);

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IProjectWorkspaceContext, InMemoryProjectWorkspaceContext>();
        services.TryAddSingleton(sp =>
        {
            var opts = sp.GetRequiredService<DriveStoreOptions>();
            return new NestedAgentsLoader(
                opts.NestedAgentsMaxFileBytes,
                opts.NestedAgentsMaxTotalBytes,
                opts.IncludeAgentsOverride);
        });

        services.TryAddSingleton<DriveStoreService>();
        services.TryAddSingleton<IDriveStore>(static sp => sp.GetRequiredService<DriveStoreService>());

        services.TryAddSingleton<IProjectBotStore, InMemoryProjectBotStore>();
        services.TryAddSingleton<ProjectBotService>();
        services.TryAddSingleton<IProjectBotService>(static sp => sp.GetRequiredService<ProjectBotService>());

        return services;
    }
}
