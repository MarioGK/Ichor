using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.GitHub.Merge;

/// <summary>Both reads must succeed. A peer can impose a freeze before its replication reaches the authority.</summary>
public interface IFreezeStateProvider
{
    ValueTask<bool> IsLocallyFrozenAsync(ProjectId project, CancellationToken ct);
    ValueTask<bool> IsAuthoritativelyFrozenAsync(ProjectId project, CancellationToken ct);
}

/// <summary>
/// Host-owned project binding, grants and effective App bypass decision. Resolve these for the live
/// installation, branch protection and applicable rulesets. An unknown bypass decision denies direct merge.
/// Local paths and settlement targets must never come from a handler or a PR body.
/// </summary>
public interface IMergeContextProvider
{
    ValueTask<MergeContext> GetAsync(ProjectId project, GitHubPullRequestState pullRequest,
        string? headRepository, string headRef, CancellationToken ct);
}

public sealed record MergeContext(
    WorkspaceId WorkspaceId,
    bool? AppBypassesProtection,
    bool NoeOwnedBranch,
    bool ContributorAuthorizedUpdate,
    IReadOnlyList<ThreadId> OwningThreads,
    string? LocalRepositoryPath = null);
