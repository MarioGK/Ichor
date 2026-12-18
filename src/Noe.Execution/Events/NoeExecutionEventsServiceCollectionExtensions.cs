using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Execution.Admission;
using Noe.Execution.Concurrency;

namespace Noe.Execution.Events;

public static class NoeExecutionEventsServiceCollectionExtensions
{
    /// <summary>
    /// Explicitly registers the durable SQLite-backed execution state store (<see cref="SqliteExecutionEventStateStore"/>)
    /// for <see cref="IRunAttemptStore"/>, <see cref="IRunFactStore"/>, and <see cref="IExecutionPendingEventStore"/>.
    /// Requires <see cref="ISqliteWriteExecutor"/> to be registered.
    /// </summary>
    public static IServiceCollection AddNoeSqliteExecutionStateStore(this IServiceCollection services)
    {
        ArgumentNullException.ThrowIfNull(services);
        services.TryAddSingleton(sp => new SqliteExecutionEventStateStore(
            () => sp.GetRequiredService<ISqliteWriteExecutor>(),
            sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IRunAttemptStore>(sp => sp.GetRequiredService<SqliteExecutionEventStateStore>());
        services.TryAddSingleton<IRunFactStore>(sp => sp.GetRequiredService<SqliteExecutionEventStateStore>());
        services.TryAddSingleton<IExecutionPendingEventStore>(sp => sp.GetRequiredService<SqliteExecutionEventStateStore>());
        return services;
    }

    /// <summary>
    /// Registers the E01 execution event services: <see cref="ExecutionEventSink"/> (<see cref="IExecutionEventSink"/>),
    /// the <c>effects</c> <see cref="FourLaneOutbox"/> with its hosted lane workers, run attempt, run fact and pending
    /// event stores (automatically backed by <see cref="SqliteExecutionEventStateStore"/> when an
    /// <see cref="ISqliteWriteExecutor"/> is registered, falling back to in-memory defaults otherwise), the process
    /// incarnation, the owner epoch tracker and the thread focus checker.
    /// </summary>
    /// <remarks>
    /// Focus: when an <see cref="ITopicConnectionManager"/> is registered (Noe.Web projections), token deltas are written
    /// only for threads a connection focuses; otherwise every thread counts as focused. <see cref="IEventStream"/>,
    /// <see cref="IJournalFrameAppender"/>, <see cref="IOutboxEffectPlanner"/> and <see cref="IThreadStreamScopeResolver"/>
    /// are optional. The outbox requires an <see cref="INoeQueue"/> registration.
    /// </remarks>
    public static IServiceCollection AddNoeExecutionEvents(this IServiceCollection services, Action<ExecutionEventsOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new ExecutionEventsOptions();
        configure?.Invoke(options);
        options.Outbox.Validate();

        services.TryAddSingleton(options);
        services.TryAddSingleton(options.Outbox);
        services.TryAddSingleton(sp => ProcessIncarnation.Boot(sp.GetService<TimeProvider>()));
        services.TryAddSingleton<IOwnerEpochTracker, OwnerEpochTracker>();
        services.TryAddSingleton(sp => new ForegroundReservedSemaphore(
            sp.GetRequiredService<FourLaneOutboxOptions>().Turns.HardCap,
            sp.GetRequiredService<FourLaneOutboxOptions>().Turns.ReservedForeground,
            sp.GetService<TimeProvider>()));
        services.TryAddSingleton(sp =>
        {
            bool hasWriter = sp.GetService<IServiceProviderIsService>() is { } isService
                ? isService.IsService(typeof(ISqliteWriteExecutor))
                : sp.GetService<ISqliteWriteExecutor>() is not null;
            return new OptionalSqliteExecutionStateStore(
                hasWriter
                    ? new SqliteExecutionEventStateStore(
                        () => sp.GetRequiredService<ISqliteWriteExecutor>(),
                        sp.GetService<TimeProvider>())
                    : null);
        });
        services.TryAddSingleton<IRunAttemptStore>(sp =>
            sp.GetRequiredService<OptionalSqliteExecutionStateStore>().Store ?? (IRunAttemptStore)new InMemoryRunAttemptStore());
        services.TryAddSingleton<IRunFactStore>(sp =>
            sp.GetRequiredService<OptionalSqliteExecutionStateStore>().Store ?? (IRunFactStore)new InMemoryRunFactStore());
        services.TryAddSingleton<IExecutionPendingEventStore>(sp =>
            sp.GetRequiredService<OptionalSqliteExecutionStateStore>().Store ?? (IExecutionPendingEventStore)NullExecutionPendingEventStore.Instance);
        services.TryAddSingleton<IOutboxRetirementLog>(_ => new InMemoryOutboxRetirementLog());
        services.TryAddSingleton(sp => new RunFactRecorder(sp.GetRequiredService<IRunFactStore>(), sp.GetService<ILogger<RunFactRecorder>>()));
        services.TryAddSingleton<IThreadFocusChecker>(sp =>
            sp.GetService<ITopicConnectionManager>() is { } connections
                ? new TopicConnectionThreadFocusChecker(connections)
                : AlwaysFocusedThreadFocusChecker.Instance);

        services.TryAddSingleton(sp => new OutboxEffectHandlerRegistry(sp.GetServices<IOutboxEffectHandler>()));
        services.TryAddSingleton(sp => new FourLaneOutbox(
            () => sp.GetRequiredService<INoeQueue>(),
            sp.GetRequiredService<OutboxEffectHandlerRegistry>(),
            sp.GetRequiredService<ProcessIncarnation>(),
            sp.GetRequiredService<IOwnerEpochTracker>(),
            sp.GetRequiredService<FourLaneOutboxOptions>(),
            sp.GetRequiredService<IOutboxRetirementLog>(),
            sp.GetService<IRunAttemptStore>(),
            sp.GetService<TimeProvider>(),
            sp.GetService<ILogger<FourLaneOutbox>>(),
            () => sp.GetService<AdmittedCommandDispatcher>(),
            () => sp.GetService<ISqliteWriteExecutor>(),
            sp.GetService<ForegroundReservedSemaphore>()));
        services.TryAddSingleton<IOutboxEffectEnqueuer>(sp => sp.GetRequiredService<FourLaneOutbox>());

        services.TryAddSingleton(sp =>
        {
            var planner = sp.GetService<IOutboxEffectPlanner>();
            return new ExecutionEventSink(
                sp.GetRequiredService<IRunAttemptStore>(),
                sp.GetRequiredService<RunFactRecorder>(),
                sp.GetRequiredService<IOwnerEpochTracker>(),
                sp.GetRequiredService<IThreadFocusChecker>(),
                sp.GetService<IEventStream>(),
                sp.GetService<IJournalFrameAppender>(),
                sp.GetService<IThreadStreamScopeResolver>(),
                sp.GetRequiredService<ExecutionEventsOptions>(),
                sp.GetService<TimeProvider>(),
                planner,
                planner is null ? null : sp.GetService<IOutboxEffectEnqueuer>(),
                sp.GetService<ILogger<ExecutionEventSink>>(),
                sp.GetService<IExecutionPendingEventStore>());
        });
        services.TryAddSingleton<IExecutionEventSink>(sp => sp.GetRequiredService<ExecutionEventSink>());

        if (options.HostOutboxWorkers)
            services.TryAddEnumerable(ServiceDescriptor.Singleton<IHostedService, FourLaneOutboxHostedService>());

        return services;
    }

    private sealed class OptionalSqliteExecutionStateStore(SqliteExecutionEventStateStore? store)
    {
        public SqliteExecutionEventStateStore? Store { get; } = store;
    }
}
