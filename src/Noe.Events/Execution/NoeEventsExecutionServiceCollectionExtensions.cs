using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Data.Writers;
using Noe.Events.Runtime;

namespace Noe.Events.Execution;

public static class NoeEventsExecutionServiceCollectionExtensions
{
    /// <summary>
    /// Register durable <c>@noe/events</c> execution: <see cref="DurableHandlerExecutor"/> as
    /// <see cref="IEventHandlerRuntime"/>, the handler registry, run and wait stores (in-memory by default; SQLite on the
    /// <c>noe.db</c> writer with <see cref="DurableEventsStorage.Sqlite"/>), the policy digest source and a default
    /// effect bridge that fails every effect until the host registers its own <see cref="IEventHostBridge"/>.
    /// Requires <see cref="IExecutionLedger"/> (D07), <see cref="INoeQueue"/> (D05) and <see cref="IPolicyEngine"/> (P01).
    /// </summary>
    public static IServiceCollection AddNoeDurableEvents(this IServiceCollection services, Action<DurableEventsOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);
        var options = new DurableEventsOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        if (options.Storage == DurableEventsStorage.Sqlite)
        {
            services.TryAddSingleton<DurableEventsSchemaInitializer>();
            services.AddHostedService(provider => provider.GetRequiredService<DurableEventsSchemaInitializer>());
            services.TryAddSingleton<IHandlerRegistryStore>(provider => new SqliteHandlerRegistryStore(
                provider.GetRequiredService<ISqliteWriteExecutor>(), provider.GetRequiredService<TimeProvider>()));
            services.TryAddSingleton<IHandlerRunStore>(provider => new SqliteHandlerRunStore(provider.GetRequiredService<ISqliteWriteExecutor>()));
            services.TryAddSingleton<IWaitSubscriptionStore>(provider => new SqliteWaitSubscriptionStore(provider.GetRequiredService<ISqliteWriteExecutor>()));
            // Replay reads use the noe.db read-only pool when the host registered one (RNEW4-L11).
            services.TryAddSingleton<ILedgerCallReader>(provider => new SqliteLedgerCallReader(
                provider.GetRequiredService<ISqliteWriteExecutor>(), provider.GetService<SqliteReadConnectionPool>()));
        }
        else
        {
            services.TryAddSingleton<IHandlerRegistryStore>(provider => new InMemoryHandlerRegistryStore(provider.GetRequiredService<TimeProvider>()));
            services.TryAddSingleton<IHandlerRunStore, InMemoryHandlerRunStore>();
            services.TryAddSingleton<IWaitSubscriptionStore, InMemoryWaitSubscriptionStore>();
        }

        services.TryAddSingleton<IHandlerPolicyDigestSource, ManifestPolicyDigestSource>();
        services.TryAddSingleton<IEventHostBridge, UnconfiguredEventHostBridge>();
        services.TryAddSingleton(provider => new DurableHandlerExecutor(
            provider.GetRequiredService<IExecutionLedger>(),
            provider.GetRequiredService<INoeQueue>(),
            provider.GetRequiredService<IPolicyEngine>(),
            provider.GetRequiredService<IHandlerRegistryStore>(),
            provider.GetRequiredService<IHandlerRunStore>(),
            provider.GetRequiredService<IWaitSubscriptionStore>(),
            provider.GetRequiredService<IEventHostBridge>(),
            provider.GetRequiredService<IHandlerPolicyDigestSource>(),
            provider.GetService<ILedgerCallReader>(),
            provider.GetRequiredService<DurableEventsOptions>(),
            provider.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<IEventHandlerRuntime>(provider => provider.GetRequiredService<DurableHandlerExecutor>());
        return services;
    }
}
