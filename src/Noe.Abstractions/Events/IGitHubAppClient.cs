using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Abstractions.Events;

public interface IGitHubAppClient
{
    Task<GitHubPullRequestState?> GetPullRequestAsync(string repository, int prNumber, CancellationToken ct = default);
    Task<IReadOnlyList<GitHubCheckRun>> ListCheckRunsAsync(string repository, string refSha, CancellationToken ct = default);
    Task<GitHubCheckRun> UpsertCheckRunAsync(GitHubCheckRunUpsert request, CancellationToken ct = default);
    Task<GitHubMergeResult> MergePullRequestAsync(GitHubMergeRequest request, CancellationToken ct = default);
    Task<GitHubBranchProtection> GetBranchProtectionAsync(string repository, string branch, CancellationToken ct = default);
    Task<GitHubCollaboratorPermission> GetCollaboratorPermissionAsync(string repository, string username, CancellationToken ct = default);
    Task<IReadOnlyList<GitHubFailedDelivery>> ListFailedDeliveriesAsync(DateTimeOffset since, CancellationToken ct = default);
    Task<bool> RequestRedeliveryAsync(string deliveryId, CancellationToken ct = default);
    Task<string> PostCommentAsync(string repository, int issueNumber, string body, EffectId effectId, CancellationToken ct = default);
}
