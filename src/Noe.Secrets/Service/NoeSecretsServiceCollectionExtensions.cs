using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;
using Noe.Identity.Shares;
using Noe.Secrets.Crypto;

namespace Noe.Secrets.Service;

public static class NoeSecretsServiceCollectionExtensions
{
    public static IServiceCollection AddNoeProductionVault(this IServiceCollection services,
        Action<ProductionVaultOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);
        var options = new ProductionVaultOptions();
        configure(options);
        ArgumentException.ThrowIfNullOrWhiteSpace(options.DataDirectory);
        options.DataDirectory = Path.GetFullPath(options.DataDirectory);
        services.AddSingleton(options);
        services.AddSingleton(_ => new FileVaultStore(options.PathFor("vault.json")));
        services.AddSingleton<IVaultStore>(sp => sp.GetRequiredService<FileVaultStore>());
        services.AddSingleton<FileVaultKeyRingStore>();
        services.AddSingleton(sp => sp.GetRequiredService<FileVaultKeyRingStore>().Open(sp.GetRequiredService<IVaultStore>()));
        services.TryAddSingleton<ISecretRedactor, VaultServiceSecretRedactor>();
        services.AddSingleton<IVaultHealthProbe, VaultHealthProbe>();
        return services.AddNoeVaultService();
    }

    /// <summary>Defaults to an ephemeral vault. Register IVaultStore and the unlocked VaultKeyRing for durable use.</summary>
    public static IServiceCollection AddNoeVaultService(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IVaultStore, InMemoryVaultStore>();
        services.TryAddSingleton(sp =>
        {
            var clock = sp.GetRequiredService<TimeProvider>();
            return new VaultKeyRing(VaultKeyMaterial.Generate(clock: clock), clock);
        });
        services.TryAddSingleton<VaultService>();
        services.TryAddSingleton<IVaultService>(sp => sp.GetRequiredService<VaultService>());
        services.TryAddTransient(sp => sp.GetRequiredService<VaultService>().CreateMasker());
        services.TryAddTransient(sp => sp.GetRequiredService<VaultService>().CreateSnapshotMasker());
        services.TryAddSingleton<OAuthRefreshCoordinator>();
        return services;
    }
}
