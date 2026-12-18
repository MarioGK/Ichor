using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

public static class NoeVerificationServiceCollectionExtensions
{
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
