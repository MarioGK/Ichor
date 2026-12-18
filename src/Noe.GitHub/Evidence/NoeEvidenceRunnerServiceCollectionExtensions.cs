using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Secrets.Masking;

namespace Noe.GitHub.Evidence;

public static class NoeEvidenceRunnerServiceCollectionExtensions
{
    /// <summary>Register alongside Noe policy, verification rounds and journals. D09 maskers are transient.</summary>
    public static IServiceCollection AddNoeEvidenceRunner(this IServiceCollection services,
        Action<EvidenceRunnerOptions>? configure = null)
    {
        var options = new EvidenceRunnerOptions();
        configure?.Invoke(options);
        services.TryAddSingleton(options);
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton<GitProcessRunner>();
        services.TryAddSingleton<CloneLockRegistry>();
        services.TryAddSingleton<GitWorktreeManager>();
        services.TryAddSingleton<GitEvidenceSnapshotter>();
        services.TryAddSingleton<EnvironmentDigestBuilder>();
        services.TryAddSingleton<Func<StreamingSecretMasker>>(sp =>
            () => sp.GetService<StreamingSecretMasker>() ?? new StreamingSecretMasker([]));
        services.TryAddSingleton<IEvidenceProcessExecutor, ProcessEvidenceExecutor>();
        services.TryAddSingleton<EvidenceWorktree>();
        services.TryAddSingleton<EvidenceRunner>();
        services.TryAddSingleton<IEvidenceRunner>(sp => sp.GetRequiredService<EvidenceRunner>());
        return services;
    }
}
