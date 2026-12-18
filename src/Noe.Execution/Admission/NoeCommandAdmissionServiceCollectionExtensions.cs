using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Execution.Concurrency;
using Noe.Execution.Events;
using Noe.Primitives;

namespace Noe.Execution.Admission;

public static class NoeCommandAdmissionServiceCollectionExtensions
{
    /// <summary>
    /// Register after the main writer and queue. The host supplies ISessionBridgeDispatcher and a live
    /// authority term. Ownership defaults to Noe.Data's tables. Run the importer explicitly during migration.
    /// </summary>
    public static IServiceCollection AddNoeCommandAdmission(
        this IServiceCollection services, PeerId localPeerId, Func<AuthorityTerm>? currentTerm = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(localPeerId.Value);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IThreadOwnershipProvider, SqliteThreadOwnershipProvider>();
        services.TryAddSingleton<IExecutionReadinessGuard>(sp =>
            new SqliteExecutionReadinessGuard(sp.GetService<IAuthorityLog>()));
        services.TryAddSingleton(sp =>
        {
            var options = sp.GetService<FourLaneOutboxOptions>();
            return options is null
                ? new ForegroundReservedSemaphore(timeProvider: sp.GetService<TimeProvider>())
                : new ForegroundReservedSemaphore(options.Turns.HardCap, options.Turns.ReservedForeground, sp.GetService<TimeProvider>());
        });
        services.TryAddSingleton(sp => new SqliteCommandReceiptStore(() => sp.GetRequiredService<ISqliteWriteExecutor>()));
        services.AddHostedService(sp => sp.GetRequiredService<SqliteCommandReceiptStore>());
        services.TryAddSingleton(sp => new DurableCommandAdmissionService(
            () => sp.GetRequiredService<ISqliteWriteExecutor>(), sp.GetRequiredService<SqliteCommandReceiptStore>(),
            () => sp.GetRequiredService<INoeQueue>(), sp.GetRequiredService<IThreadOwnershipProvider>(),
            localPeerId, currentTerm ?? (() => sp.GetRequiredService<IAuthorityLog>().CurrentTerm),
            sp.GetRequiredService<TimeProvider>(),
            sp.GetService<IExecutionReadinessGuard>()));
        services.TryAddSingleton<ICommandAdmissionService>(sp => sp.GetRequiredService<DurableCommandAdmissionService>());
        services.TryAddSingleton(sp => new AdmittedCommandDispatcher(
            sp.GetRequiredService<DurableCommandAdmissionService>(),
            () => sp.GetRequiredService<INoeQueue>(),
            sp.GetRequiredService<ISessionBridgeDispatcher>(),
            sp.GetRequiredService<ForegroundReservedSemaphore>(),
            sp.GetService<FourLaneOutboxOptions>(),
            sp.GetService<TimeProvider>()));
        services.TryAddSingleton<UpstreamResumeImporter>();
        return services;
    }
}
