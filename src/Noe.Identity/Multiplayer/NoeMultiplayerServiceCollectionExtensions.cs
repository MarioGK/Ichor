using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Dependency-injection registration helpers for multiplayer semantics (packet P03).
/// </summary>
public static class NoeMultiplayerServiceCollectionExtensions
{
    public static IServiceCollection AddNoeMultiplayer(
        this IServiceCollection services,
        Action<MultiplayerOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new MultiplayerOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IAuthorityTermProvider>(
            sp => new StaticAuthorityTermProvider(sp.GetRequiredService<MultiplayerOptions>().DefaultAuthorityTerm));
        services.TryAddSingleton<InMemoryMultiplayerStore>();
        services.TryAddSingleton<IMultiplayerStore>(static sp => sp.GetRequiredService<InMemoryMultiplayerStore>());
        services.TryAddSingleton<IAuditLogStore>(static sp => sp.GetRequiredService<IMultiplayerStore>());
        services.TryAddSingleton<MultiplayerService>(static sp => new MultiplayerService(
            sp.GetRequiredService<MultiplayerOptions>(),
            sp.GetRequiredService<IMultiplayerStore>(),
            sp.GetRequiredService<IAuthorityTermProvider>(),
            sp.GetService<INoeQueue>(),
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<IMultiplayerService>(static sp => sp.GetRequiredService<MultiplayerService>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IHostedService, NeedsYouClaimExpiryWorker>());

        return services;
    }

    /// <summary>
    /// Registers the SQLite-backed <see cref="SqliteMultiplayerStore"/> using the registered
    /// <see cref="ISqliteWriteExecutor"/> (D04). Call <see cref="SqliteMultiplayerStore.InitializeAsync"/>
    /// during startup/migrations.
    /// </summary>
    public static IServiceCollection AddNoeSqliteMultiplayerStore(
        this IServiceCollection services,
        string? databasePath = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.Replace(ServiceDescriptor.Singleton<SqliteMultiplayerStore>(
            sp => new SqliteMultiplayerStore(sp.GetRequiredService<ISqliteWriteExecutor>(), databasePath)));
        services.Replace(ServiceDescriptor.Singleton<IMultiplayerStore>(
            static sp => sp.GetRequiredService<SqliteMultiplayerStore>()));
        services.Replace(ServiceDescriptor.Singleton<IAuditLogStore>(
            static sp => sp.GetRequiredService<IMultiplayerStore>()));

        return services;
    }
}
