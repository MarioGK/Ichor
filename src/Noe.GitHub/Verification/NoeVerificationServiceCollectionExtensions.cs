using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

public static class NoeVerificationServiceCollectionExtensions
{
    /// <summary>Use the main writer and ledger for durable rounds. Register journals for runner receipts.</summary>
    public static IServiceCollection AddNoeSqliteVerificationRounds(this IServiceCollection services)
    {
        services.AddNoeVerificationReducer();
        services.TryAddSingleton<Func<IWriteUnit, ISqliteVerificationRoundRows>>(sp =>
        {
            var currentTerm = sp.GetRequiredService<Func<AuthorityTerm>>();
            return unit => new SqliteVerificationRoundRows(unit, currentTerm);
        });
        services.TryAddSingleton<SqliteVerificationRoundStore>();
        services.Replace(ServiceDescriptor.Singleton<IVerificationRoundStore>(sp =>
            sp.GetRequiredService<SqliteVerificationRoundStore>()));
        return services;
    }

    /// <summary>Register after the ledger. A host may supply a transactional IVerificationRoundStore.</summary>
    public static IServiceCollection AddNoeVerificationReducer(
        this IServiceCollection services, FindingSeverity blockingSeverity = FindingSeverity.High)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IVerificationRoundStore, InMemoryVerificationRoundStore>();
        services.TryAddSingleton(new VerificationRoundReducer(blockingSeverity));
        services.TryAddSingleton<IVerificationRoundReducer>(sp => sp.GetRequiredService<VerificationRoundReducer>());
        services.TryAddSingleton<VerificationRoundCoordinator>();
        return services;
    }
}
