using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.Secrets.Masking;
using Noe.Secrets.Service;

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
        services.TryAddSingleton<Func<StreamingSecretMasker>>(sp => () => CreateMasker(sp));
        services.TryAddSingleton<IEvidenceProcessExecutor, ProcessEvidenceExecutor>();
        services.TryAddSingleton<EvidenceWorktree>();
        services.TryAddSingleton<EvidenceRunner>();
        services.TryAddSingleton<IEvidenceRunner>(sp => sp.GetRequiredService<EvidenceRunner>());
        return services;
    }

    /// <summary>
    /// A fresh masker per stream. A registered D09 masker wins; otherwise the vault's live snapshot masker. If a vault
    /// is registered but cannot supply a masker, fail closed instead of silently masking nothing (T15-M3). Only a
    /// host without any vault, and so without secrets to leak, gets the empty masker.
    /// </summary>
    private static StreamingSecretMasker CreateMasker(IServiceProvider sp)
    {
        if (sp.GetService<StreamingSecretMasker>() is { } registered)
            return registered;
        if (sp.GetService<VaultService>() is { } concrete)
            return concrete.CreateSnapshotMasker();
        return sp.GetService<IVaultService>() switch
        {
            VaultService vault => vault.CreateSnapshotMasker(),
            null => new StreamingSecretMasker([]),
            _ => throw new InvalidOperationException(
                "An IVaultService is registered without a StreamingSecretMasker; register one so evidence output is masked."),
        };
    }
}
