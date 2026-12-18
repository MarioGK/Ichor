using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Git.Evidence;
using Noe.Git.Runner;
using Noe.Git.Worktrees;
using Noe.GitHub.Cleanup;
using Noe.GitHub.Verification;

namespace Noe.GitHub.Merge;

public static class NoeGitHubMergeServiceCollectionExtensions
{
    /// <summary>Register after the queue, ledger, policy, GitHub App client and event bus. Supply
    /// IFreezeStateProvider and IMergeContextProvider, and configure installation authentication
    /// for GitHubMergeApi.ClientName using configureApp.</summary>
    public static IServiceCollection AddNoeGitHubMerge(this IServiceCollection services,
        Action<IHttpClientBuilder>? configureApp = null)
    {
        services.AddNoeVerificationReducer();
        var client = services.AddHttpClient(GitHubMergeApi.ClientName, http =>
        {
            http.BaseAddress = new("https://api.github.com/");
            http.DefaultRequestHeaders.UserAgent.ParseAdd("Noe-GitHub-Merge/1.0");
        }).ConfigurePrimaryHttpMessageHandler(() => new HttpClientHandler { AllowAutoRedirect = false });
        configureApp?.Invoke(client);
        services.TryAddSingleton<GitProcessRunner>();
        services.TryAddSingleton<CloneLockRegistry>();
        services.TryAddSingleton<GitLandedBranchCleaner>();
        services.TryAddSingleton<GitHubMergeApi>();
        services.TryAddSingleton<MergeIntentStore>();
        services.TryAddSingleton<PostMergeCleanupService>();
        services.TryAddSingleton<RevertPrHelper>();
        services.TryAddSingleton<NoeMergeExecutor>();
        services.TryAddSingleton<IMergeExecutor>(sp => sp.GetRequiredService<NoeMergeExecutor>());
        services.TryAddEnumerable(ServiceDescriptor.Singleton<IEffectReconciler, GitHubMergeReconciler>());
        return services;
    }
}
