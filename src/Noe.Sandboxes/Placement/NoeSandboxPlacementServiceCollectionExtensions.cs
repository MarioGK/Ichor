using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Dependency injection registration for sandbox placement scoring, atomic reservations, and pre-wake queueing (§10.9, S03).
/// </summary>
public static class NoeSandboxPlacementServiceCollectionExtensions
{
    /// <summary>
    /// Registers <see cref="SandboxPlacementService"/> as <see cref="ISandboxPlacementService"/> along with
    /// thread-safe in-memory <see cref="IPlacementStore"/> and <see cref="IPlacementInventory"/> defaults.
    /// </summary>
    public static IServiceCollection AddNoeSandboxPlacement(
        this IServiceCollection services,
        Action<SandboxPlacementOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new SandboxPlacementOptions();
        configure?.Invoke(options);

        return services.AddNoeSandboxPlacement(options);
    }

    /// <summary>
    /// Registers <see cref="SandboxPlacementService"/> and its defaults using a pre-configured <see cref="SandboxPlacementOptions"/> instance.
    /// </summary>
    public static IServiceCollection AddNoeSandboxPlacement(
        this IServiceCollection services,
        SandboxPlacementOptions options)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(options);

        var validation = options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);

        services.TryAddSingleton<InMemoryPlacementInventory>();
        services.TryAddSingleton<IPlacementInventory>(sp => sp.GetRequiredService<InMemoryPlacementInventory>());

        services.TryAddSingleton<IPlacementStore>(sp =>
            new InMemoryPlacementStore(sp.GetService<IPlacementReservationPersistenceHook>()));

        services.TryAddSingleton(sp => new SandboxPlacementService(
            sp.GetRequiredService<SandboxPlacementOptions>(),
            sp.GetRequiredService<IPlacementInventory>(),
            sp.GetRequiredService<IPlacementStore>(),
            sp.GetService<ISandboxBudgetService>(),
            sp.GetService<INoeQueue>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<IPlacementCompensationSink>(),
            sp.GetService<ILogger<SandboxPlacementService>>()));

        services.TryAddSingleton<ISandboxPlacementService>(sp => sp.GetRequiredService<SandboxPlacementService>());

        return services;
    }

    /// <summary>
    /// Enables transactional SQLite persistence and restart recovery for <see cref="IPlacementStore"/> against
    /// <c>placement_reservations</c> (and companion <c>placement_reservation_meta</c>) using the registered
    /// <see cref="ISqliteWriteExecutor"/> (RMERGE-H13).
    /// </summary>
    public static IServiceCollection AddNoeSqlitePlacementPersistence(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.Replace(ServiceDescriptor.Singleton<IPlacementStore>(
            sp => new SqlitePlacementStore(sp.GetRequiredService<ISqliteWriteExecutor>())));

        services.TryAddSingleton<IPlacementReservationPersistenceHook>(sp =>
            new SqlitePlacementReservationPersistenceHook(sp.GetRequiredService<ISqliteWriteExecutor>()));

        return services;
    }

    /// <summary>
    /// Enables transactional SQLite persistence and restart recovery for <see cref="IPlacementStore"/> backed by
    /// a standalone SQLite database file path (RMERGE-H13).
    /// </summary>
    public static IServiceCollection AddNoeSqlitePlacementPersistence(
        this IServiceCollection services,
        string databasePath)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);

        services.Replace(ServiceDescriptor.Singleton<IPlacementStore>(
            _ => new SqlitePlacementStore(databasePath)));

        return services;
    }
}
