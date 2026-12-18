using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;

namespace Noe.Queues.Engine;

/// <summary>
/// Recovers expired queue leases and seeds persisted future deadlines into
/// <see cref="DeadlineScheduler"/> during host startup before consumers begin waiting.
/// </summary>
public sealed class QueueEngineStartupHostedService(
    IServiceProvider serviceProvider,
    QueueEngineOptions options) : IHostedService
{
    private readonly IServiceProvider _serviceProvider = serviceProvider ?? throw new ArgumentNullException(nameof(serviceProvider));
    private readonly QueueEngineOptions _options = options ?? throw new ArgumentNullException(nameof(options));

    public async Task StartAsync(CancellationToken cancellationToken)
    {
        if (!_options.EnableStartupRecovery)
        {
            return;
        }

        // Resolve ISqliteWriteExecutor lazily during StartAsync (never during ConfigureServices)
        // and no-op cleanly in isolated DI containers without a registered write executor.
        if (_serviceProvider.GetService<ISqliteWriteExecutor>() is null)
        {
            return;
        }

        var engine = _serviceProvider.GetRequiredService<SqliteQueueEngine>();
        await engine.RecoverAndSeedDeadlinesAsync(cancellationToken).ConfigureAwait(false);
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
