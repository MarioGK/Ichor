using System.Net;
using Noe.Primitives;

namespace Noe.Web.Blazor.Adapters;

/// <summary>GitHub API access through an isolated workspace's authenticated GitHub CLI.</summary>
public interface INoeReviewGitHubCli
{
    bool IsAvailable { get; }
    Task<bool> HasAsync(WorkspaceId workspace, CancellationToken ct);

    Task<NoeGitHubCliResponse> GetAsync(WorkspaceId workspace, string host, string relative, CancellationToken ct);
}

public sealed record NoeGitHubCliResponse(HttpStatusCode Status, byte[] Body, bool RateLimited = false, DateTimeOffset? RetryAt = null);
