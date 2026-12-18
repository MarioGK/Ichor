using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Policy;
using Noe.Primitives;

namespace Noe.Ledger;

public static class NoeLedgerServiceCollectionExtensions
{
    /// <summary>Register after the noe.db writer. The term provider stamps plans and fences standalone dispatch.
    /// Authority registrations supply a dispatch guard that reads the current writer transaction.</summary>
    public static IServiceCollection AddNoeLedger(this IServiceCollection services, Func<AuthorityTerm>? currentTerm = null)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<Func<AuthorityTerm>>(provider => currentTerm ?? (() =>
        {
            var log = provider.GetRequiredService<IAuthorityLog>();
            if (!log.IsAuthority)
                throw new InvalidOperationException("This node is not the current authority.");
            return log.CurrentTerm;
        }));
        services.TryAddSingleton(sp => new LedgerSchemaInitializer(sp));
        services.AddHostedService(provider => provider.GetRequiredService<LedgerSchemaInitializer>());
        services.TryAddSingleton<SqliteExecutionLedger>();
        services.TryAddSingleton(provider => provider.GetRequiredService<SqliteExecutionLedger>().Reconcilers);
        services.TryAddSingleton<IExecutionLedger>(provider => provider.GetRequiredService<SqliteExecutionLedger>());
        services.TryAddSingleton(sp => (ITransactionalEffectPlanner)sp.GetRequiredService<IExecutionLedger>());
        services.TryAddSingleton(sp => (IDispatchRetryAuthorizer)sp.GetRequiredService<IExecutionLedger>());
        services.TryAddSingleton(sp => (IAttemptSettlement)sp.GetRequiredService<IExecutionLedger>());
        services.TryAddSingleton(sp => (IRunScopedCallLedger)sp.GetRequiredService<IExecutionLedger>());
        return services;
    }
}
