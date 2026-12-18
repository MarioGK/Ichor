using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;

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
        services.TryAddSingleton<ISecretRedactor>(NoOpSecretRedactor.Instance);
        services.TryAddSingleton<IShareSnapshotAuditSink, InMemoryShareSnapshotAuditSink>();
        services.TryAddSingleton<ShareSnapshotFreezer>();
        services.TryAddSingleton<ShareSnapshotService>();
        services.TryAddSingleton<IShareSnapshotService>(
            static sp => sp.GetRequiredService<ShareSnapshotService>());

        return services;
    }
}
