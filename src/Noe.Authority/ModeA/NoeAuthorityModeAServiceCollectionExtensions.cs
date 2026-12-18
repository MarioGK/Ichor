using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.Authority.ModeA;

public static class NoeAuthorityModeAServiceCollectionExtensions
{
    /// <summary>Register alongside AddNoeSqliteWriters. The host restores the durable term at startup.</summary>
    public static IServiceCollection AddNoeAuthorityModeA(this IServiceCollection services, ModeAOptions options)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.AddSingleton(options);
        services.AddSingleton<AuthorityLivenessDetector>();
        services.AddSingleton<Func<SqliteExecutionLedger?>>(sp => () => sp.GetService<SqliteExecutionLedger>());
        services.AddSingleton<AnchorAuthorityLog>();
        services.AddSingleton<IAuthorityDispatchGuard>(sp => sp.GetRequiredService<AnchorAuthorityLog>());
        services.AddSingleton<IAuthorityLog>(sp => sp.GetRequiredService<AnchorAuthorityLog>());
        services.AddSingleton<Func<IWriteUnit, AuthorityTerm, bool>>(sp =>
            (unit, term) => sp.GetRequiredService<AnchorAuthorityLog>().CanDispatch(unit, term));
        services.AddHostedService(sp => sp.GetRequiredService<AnchorAuthorityLog>());
        return services;
    }
}
