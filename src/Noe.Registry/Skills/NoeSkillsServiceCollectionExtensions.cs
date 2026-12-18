using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;

namespace Noe.Registry.Skills;

/// <summary>
/// Dependency injection registration helpers for the Noe skill manager subsystem (N09).
/// </summary>
public static class NoeSkillsServiceCollectionExtensions
{
    public static IServiceCollection AddNoeSkills(
        this IServiceCollection services,
        Action<NoeSkillsOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new NoeSkillsOptions();
        configure?.Invoke(options);

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(SkillFrontmatterParser.Default);
        services.TryAddSingleton(SkillBundleHasher.Default);

        if (!string.IsNullOrWhiteSpace(options.StoreFilePath))
        {
            var storePath = options.StoreFilePath;
            services.TryAddSingleton<ISkillStore>(_ => new JsonFileSkillStore(storePath));
        }
        else
        {
            services.TryAddSingleton<ISkillStore, InMemorySkillStore>();
        }

        services.TryAddSingleton(sp => new SkillRegistryService(
            store: sp.GetRequiredService<ISkillStore>(),
            policyEngine: sp.GetService<IPolicyEngine>(),
            parser: sp.GetRequiredService<SkillFrontmatterParser>(),
            hashProvider: sp.GetRequiredService<SkillBundleHasher>(),
            timeProvider: sp.GetRequiredService<TimeProvider>()));

        services.TryAddSingleton<ISkillRegistry>(sp => sp.GetRequiredService<SkillRegistryService>());
        return services;
    }
}
