using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Execution.Admission;

namespace Noe.Execution.Events;

public static class NoeExecutionEventsServiceCollectionExtensions
{
    /// <summary>
    /// Registers the E01 execution event services: <see cref="ExecutionEventSink"/> (<see cref="IExecutionEventSink"/>),
    /// the <c>effects</c> <see cref="FourLaneOutbox"/> with its hosted lane workers, run attempt and run fact stores
    /// (in-memory defaults; register a SQLite implementation first to replace them), the process incarnation, the owner
    /// epoch tracker and the thread focus checker.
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
        services.TryAddSingleton<IRunAttemptStore, InMemoryRunAttemptStore>();
        services.TryAddSingleton<IRunFactStore, InMemoryRunFactStore>();
        services.TryAddSingleton<IOutboxRetirementLog>(_ => new InMemoryOutboxRetirementLog());
        services.TryAddSingleton(sp => new RunFactRecorder(sp.GetRequiredService<IRunFactStore>(), sp.GetService<ILogger<RunFactRecorder>>()));
        services.TryAddSingleton<IThreadFocusChecker>(sp =>
            sp.GetService<ITopicConnectionManager>() is { } connections
                ? new TopicConnectionThreadFocusChecker(connections)
                : AlwaysFocusedThreadFocusChecker.Instance);

        services.TryAddSingleton(sp => new OutboxEffectHandlerRegistry(sp.GetServices<IOutboxEffectHandler>()));
        services.TryAddSingleton(sp => new FourLaneOutbox(
            sp.GetRequiredService<INoeQueue>(),
            sp.GetRequiredService<OutboxEffectHandlerRegistry>(),
            sp.GetRequiredService<ProcessIncarnation>(),
            sp.GetRequiredService<IOwnerEpochTracker>(),
            sp.GetRequiredService<FourLaneOutboxOptions>(),
            sp.GetRequiredService<IOutboxRetirementLog>(),
            sp.GetService<IRunAttemptStore>(),
            sp.GetService<TimeProvider>(),
            sp.GetService<ILogger<FourLaneOutbox>>(),
            sp.GetService<AdmittedCommandDispatcher>()));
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
                sp.GetService<ILogger<ExecutionEventSink>>());
        });
        services.TryAddSingleton<IExecutionEventSink>(sp => sp.GetRequiredService<ExecutionEventSink>());

        if (options.HostOutboxWorkers)
            services.TryAddEnumerable(ServiceDescriptor.Singleton<IHostedService, FourLaneOutboxHostedService>());

        return services;
    }
}
