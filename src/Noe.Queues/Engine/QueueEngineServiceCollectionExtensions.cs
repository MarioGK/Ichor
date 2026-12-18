using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;

namespace Noe.Queues.Engine;

public static class QueueEngineServiceCollectionExtensions
{
    public static IServiceCollection AddNoeQueueEngine(
        this IServiceCollection services,
        Action<QueueEngineOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new QueueEngineOptions();
        configure?.Invoke(options);
        options.Validate();

        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton(options);
        services.TryAddSingleton<DeadlineScheduler>(sp => new DeadlineScheduler(sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<SqliteQueueEngine>(sp => new SqliteQueueEngine(
            sp.GetRequiredService<ISqliteWriteExecutor>(),
            sp.GetRequiredService<ICommitNotifier>(),
            sp.GetRequiredService<DeadlineScheduler>(),
            sp.GetRequiredService<QueueEngineOptions>(),
            sp.GetRequiredService<TimeProvider>()));
        services.TryAddSingleton<INoeQueue>(sp => sp.GetRequiredService<SqliteQueueEngine>());
        services.TryAddSingleton<IQueueMaintenance>(sp => sp.GetRequiredService<SqliteQueueEngine>());
        services.TryAddSingleton<IQueueDeadLetterMaintenance>(sp => sp.GetRequiredService<SqliteQueueEngine>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IHostedService, QueueEngineStartupHostedService>());

        return services;
    }
}
