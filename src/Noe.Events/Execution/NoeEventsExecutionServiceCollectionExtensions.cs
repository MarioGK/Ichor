using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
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
    /// effect bridge that fails every effect until the host registers its own <see cref="IEventHostBridge"/>, and
    /// <see cref="DurableHandlerWorkerHostedService"/>, which recovers and then drains <c>handler_runs</c> in the background
    /// (<see cref="DurableEventsOptions.RunHostedWorker"/>), together with the bus's wait deadlines when the host also
    /// registers <see cref="Bus.WaitForRegistry"/> (<c>AddNoeEventBus</c>).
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
            // Constructing hosted services must not open the writer (and take noe.db.lock) before NoeDbInitializer ran:
            // the initializer resolves it when it starts (RNEW4-L12).
            services.TryAddSingleton(provider => new DurableEventsSchemaInitializer(provider.GetRequiredService<ISqliteWriteExecutor>));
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

        // Drains handler_runs in the background; it resolves the queue and the executor only once it runs (RNEW4-L12).
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IHostedService, DurableHandlerWorkerHostedService>());
        return services;
    }
}
