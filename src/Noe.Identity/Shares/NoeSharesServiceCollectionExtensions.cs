using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;
using Noe.Secrets.Masking;

namespace Noe.Identity.Shares;

/// <summary>
/// Dependency-injection registration helpers for shared read-only snapshot links.
/// </summary>
public static class NoeSharesServiceCollectionExtensions
{
    public static IServiceCollection AddNoeShareSnapshots(
        this IServiceCollection services,
        Action<ShareSnapshotOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new ShareSnapshotOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IShareSnapshotStore, InMemoryShareSnapshotStore>();
        services.TryAddSingleton<IShareSnapshotContentStore, InMemoryShareSnapshotContentStore>();
        services.TryAddSingleton<IShareSnapshotSourceProvider>(EmptyShareSnapshotSourceProvider.Instance);
        services.TryAddSingleton<IShareSigningKeyProvider, StaticShareSigningKeyProvider>();
        // Redact with the vault's snapshot masker when the vault is registered. Otherwise the placeholder stays
        // unconfigured and freezing fails closed rather than publishing unredacted content (T15-M2).
        services.TryAddSingleton<ISecretRedactor>(static sp =>
            sp.GetService<StreamingSecretMasker>() is not null
                ? new DelegateSecretRedactor(sp.GetRequiredService<StreamingSecretMasker>)
                : NoOpSecretRedactor.Instance);
        services.TryAddSingleton<IShareSnapshotAuditSink, InMemoryShareSnapshotAuditSink>();
        services.TryAddSingleton<ShareSnapshotFreezer>();
        services.TryAddSingleton<ShareSnapshotService>();
        services.TryAddSingleton<IShareSnapshotService>(
            static sp => sp.GetRequiredService<ShareSnapshotService>());

        return services;
    }
}
