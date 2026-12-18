using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Events;
using Noe.Abstractions.Queues;
using Noe.Events.Breakers;
using Noe.Events.Execution;
using Noe.Events.Filtering;

namespace Noe.Events.Bus;

/// <summary>
/// Dependency injection registration extensions for the Noe reactive event bus, 3-way router,
/// deadline-bounded coalescing stores, circuit breakers, and one-shot wait registry.
/// </summary>
public static class NoeEventsBusServiceCollectionExtensions
{
    public static IServiceCollection AddNoeEventBus(
        this IServiceCollection services,
        Action<EventBusOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new EventBusOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(options);
        services.TryAddSingleton<JsonPointerFilterEngine>();
        services.TryAddSingleton(sp => new SelfFeedbackSuppressor(
            sp.GetRequiredService<EventBusOptions>().SelfFeedbackOptions,
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton(sp => new HandlerCircuitBreaker(
            sp.GetRequiredService<EventBusOptions>().DefaultCircuitBreakerOptions,
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<ICoalescingBucketStore, InMemoryCoalescingBucketStore>();
        services.TryAddSingleton<IRoutingDecisionStore>(sp => new InMemoryRoutingDecisionStore(
            sp.GetRequiredService<EventBusOptions>().MaxInMemoryRoutingDecisions));
        services.TryAddSingleton<IBotContextBuffer, InMemoryBotContextBuffer>();

        services.TryAddSingleton(sp => new WaitForRegistry(
            sp.GetRequiredService<INoeQueue>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<IWaitSubscriptionStore>()));

        services.TryAddSingleton(sp => new EventRouter(
            sp.GetRequiredService<INoeQueue>(),
            sp.GetRequiredService<SelfFeedbackSuppressor>(),
            sp.GetRequiredService<JsonPointerFilterEngine>(),
            sp.GetRequiredService<HandlerCircuitBreaker>(),
            sp.GetRequiredService<ICoalescingBucketStore>(),
            sp.GetRequiredService<IRoutingDecisionStore>(),
            sp.GetRequiredService<IBotContextBuffer>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetRequiredService<EventBusOptions>()));

        services.TryAddSingleton(sp => new NoeEventBus(
            sp.GetRequiredService<INoeQueue>(),
            sp.GetRequiredService<EventRouter>(),
            sp.GetRequiredService<WaitForRegistry>(),
            sp.GetService<IEventStream>(),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetRequiredService<EventBusOptions>()));

        services.TryAddSingleton<IEventBus>(sp => sp.GetRequiredService<NoeEventBus>());

        return services;
    }

    /// <summary>
    /// Replaces the default in-memory coalescing bucket and routing decision stores with SQLite-backed
    /// implementations powered by <see cref="ISqliteWriteExecutor"/>.
    /// </summary>
    public static IServiceCollection AddNoeSqliteEventBusStores(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);

        services.Replace(ServiceDescriptor.Singleton<ICoalescingBucketStore>(sp =>
            new SqliteCoalescingBucketStore(
                sp.GetRequiredService<ISqliteWriteExecutor>(),
                sp.GetRequiredService<TimeProvider>())));

        services.Replace(ServiceDescriptor.Singleton<IRoutingDecisionStore>(sp =>
            new SqliteRoutingDecisionStore(
                sp.GetRequiredService<ISqliteWriteExecutor>())));

        services.Replace(ServiceDescriptor.Singleton<IWaitSubscriptionStore>(sp =>
            new SqliteWaitSubscriptionStore(
                sp.GetRequiredService<ISqliteWriteExecutor>())));

        return services;
    }
}
