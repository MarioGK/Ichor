using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Policy;
using Noe.Git.Runner;
using Noe.Policy.Engine;

namespace Noe.Policy.Service;

/// <summary>
/// Dependency-injection registration helpers for <see cref="NoePolicyEngine"/>.
/// </summary>
public static class NoePolicyServiceCollectionExtensions
{
    public static IServiceCollection AddNoePolicy(
        this IServiceCollection services,
        Action<PolicyEngineOptions>? configure = null)
    {
        ArgumentNullException.ThrowIfNull(services);

        var options = new PolicyEngineOptions();
        configure?.Invoke(options);

        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<IDnsResolver>(SystemDnsResolver.Instance);
        services.TryAddSingleton(_ => new GitProcessRunner(options.MaxPolicyOutputBytes));
        services.TryAddSingleton<IProjectRepositoryLocator, InMemoryProjectRepositoryLocator>();
        services.TryAddSingleton<ITrustedPolicySource, GitTrustedPolicySource>();
        services.TryAddSingleton<IAdminPolicyStore, InMemoryAdminPolicyStore>();
        services.TryAddSingleton<IHandlerManifestStore, InMemoryHandlerManifestStore>();
        services.TryAddSingleton<IRoundPolicyContextStore, InMemoryRoundPolicyContextStore>();
        services.TryAddSingleton<IPeerTrustResolver, InMemoryPeerTrustResolver>();
        services.TryAddSingleton<IGrantGenerationProvider, InMemoryGrantGenerationProvider>();
        services.TryAddSingleton<IPolicyEngine, NoePolicyEngine>();

        return services;
    }
}
