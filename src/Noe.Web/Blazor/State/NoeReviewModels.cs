using System.Diagnostics.CodeAnalysis;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Blazor.State;

/// <summary>
/// Read-only pull request, issue and check review over a Project's attached GitHub repositories. Every call is scoped to
/// the viewer's workspace: repositories are named by the alias attached to the Project, and GitHub is reached only with
/// the Project's own credential (a token stored in the workspace vault under the Project scope), never with a node-wide
/// account such as the host's GitHub App, <c>gh</c> login or environment tokens. Nothing here changes anything on GitHub.
/// </summary>
public interface INoeProjectReviewService
{
    Task<NoeReviewOverview?> GetOverviewAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);

    Task<NoeReviewResult<IReadOnlyList<NoeReviewPullRequest>>> ListPullRequestsAsync(ViewerContext viewer, ProjectId projectId,
        string repo, NoeReviewStateFilter state, bool refresh = false, CancellationToken ct = default);

    Task<NoeReviewResult<NoeReviewPullRequestDetail>> GetPullRequestAsync(ViewerContext viewer, ProjectId projectId, string repo,
        int number, bool refresh = false, CancellationToken ct = default);

    Task<NoeReviewResult<IReadOnlyList<NoeReviewIssue>>> ListIssuesAsync(ViewerContext viewer, ProjectId projectId, string repo,
        NoeReviewStateFilter state, bool refresh = false, CancellationToken ct = default);

    /// <summary>Stores the Project's GitHub token in the vault (owner only). Local change; nothing is written to GitHub.</summary>
    Task<NoeReviewActionResult> SaveCredentialAsync(ViewerContext viewer, ProjectId projectId, string token, CancellationToken ct = default);

    /// <summary>Removes the Project's GitHub token from the vault (owner only).</summary>
    Task<NoeReviewActionResult> RemoveCredentialAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default);
}

/// <summary>
/// Where the Project's review credential lives. Implementations must key it by workspace and Project, so one workspace's
/// token can never be read for another workspace's repositories.
/// </summary>
public interface INoeReviewCredentialStore
{
    bool IsAvailable { get; }

    Task<bool> HasAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default);

    Task<string?> ReadAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default);

    Task<bool> WriteAsync(WorkspaceId workspace, ProjectId project, string token, CancellationToken ct = default);

    Task<bool> DeleteAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default);
}

public enum NoeReviewStateFilter { Open, Closed, All }

public enum NoeReviewRepoProblem { None, NoRemote, NotGitHub, Unavailable }

public sealed record NoeReviewOverview(
    ProjectId ProjectId,
    IReadOnlyList<NoeReviewRepository> Repositories,
    bool CredentialConfigured,
    bool CredentialStoreAvailable,
    bool CanManageCredential,
    string WebHost)
{
    public bool GitHubCli { get; init; }
}

/// <summary>An attached repository and the GitHub repository its remote points to (when it does).</summary>
public sealed record NoeReviewRepository(string Alias, bool IsPrimary, string? Owner, string? Name, string? WebUrl, NoeReviewRepoProblem Problem)
{
    [MemberNotNullWhen(true, nameof(Owner), nameof(Name), nameof(WebUrl))]
    public bool IsGitHub => Problem == NoeReviewRepoProblem.None && Owner is not null && Name is not null && WebUrl is not null;

    public string? FullName => IsGitHub ? $"{Owner}/{Name}" : null;
}

/// <summary>An answer from GitHub, or an error that says what the viewer can do about it.</summary>
public sealed record NoeReviewResult<T>(T? Value, NoeReviewError? Error, DateTimeOffset? FetchedAt = null, bool FromCache = false)
{
    [MemberNotNullWhen(true, nameof(Value))]
    [MemberNotNullWhen(false, nameof(Error))]
    public bool Ok => Error is null && Value is not null;

    public static NoeReviewResult<T> Success(T value, DateTimeOffset fetchedAt, bool fromCache = false) => new(value, null, fetchedAt, fromCache);

    public static NoeReviewResult<T> Fail(NoeReviewError error) => new(default, error);
}

/// <param name="Code">Stable code: forbidden, unknown_repo, not_github, no_credential, credential_unavailable,
/// bad_credential, no_access, not_found, rate_limited, github_unavailable, invalid.</param>
/// <param name="Hint">What to do next, in one sentence.</param>
public sealed record NoeReviewError(string Code, string Message, string? Hint = null, DateTimeOffset? RetryAt = null);

public sealed record NoeReviewActionResult(bool Ok, string Code, string Message)
{
    public static NoeReviewActionResult Success(string message) => new(true, "ok", message);

    public static NoeReviewActionResult Fail(string code, string message) => new(false, code, message);
}

public sealed record NoeReviewPullRequest(
    int Number,
    string Title,
    string Url,
    string? Author,
    string State,
    bool Draft,
    string HeadRef,
    string BaseRef,
    string HeadSha,
    IReadOnlyList<string> Labels,
    IReadOnlyList<string> RequestedReviewers,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public sealed record NoeReviewPullRequestDetail(
    NoeReviewPullRequest Summary,
    string? Body,
    bool? Mergeable,
    string? MergeableState,
    int Additions,
    int Deletions,
    int ChangedFiles,
    int Commits,
    IReadOnlyList<NoeReviewCheck> Checks,
    bool ChecksUnavailable,
    IReadOnlyList<NoeReviewReview> Reviews,
    IReadOnlyList<NoeReviewFile> Files,
    bool FilesTruncated)
{
    public NoeReviewCheckOutcome Rollup => NoeReviewFormat.Rollup(Checks);
}

public enum NoeReviewCheckOutcome { None, Passed, Pending, Failed, Neutral }

/// <param name="Kind">"check" for a check run, "status" for a commit status.</param>
public sealed record NoeReviewCheck(string Name, string Kind, string Status, string? Conclusion, string? Url, DateTimeOffset? CompletedAt)
{
    public NoeReviewCheckOutcome Outcome => NoeReviewFormat.Outcome(Status, Conclusion);
}

/// <summary>The latest review of one reviewer.</summary>
public sealed record NoeReviewReview(string Author, string State, DateTimeOffset? SubmittedAt, string? Url);

public sealed record NoeReviewFile(string Path, string Status, int Additions, int Deletions, string? PreviousPath);

public sealed record NoeReviewIssue(
    int Number,
    string Title,
    string Url,
    string? Author,
    string State,
    IReadOnlyList<string> Labels,
    IReadOnlyList<string> Assignees,
    int Comments,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public static class NoeReviewPolicy
{
    /// <summary>Owners, collaborators and viewers of the workspace may read review data.</summary>
    public static bool CanRead(ViewerContext? viewer) =>
        viewer is { Role: WorkspaceRole.Owner or WorkspaceRole.Collaborator or WorkspaceRole.Viewer };

    /// <summary>Only workspace owners connect or disconnect a Project's GitHub credential.</summary>
    public static bool CanManageCredential(ViewerContext? viewer) => viewer is { Role: WorkspaceRole.Owner };
}

public static class NoeReviewFormat
{
    public static NoeReviewCheckOutcome Outcome(string status, string? conclusion) =>
        status switch
        {
            // Commit statuses carry their state in Status: pending, success, failure, error.
            "success" => NoeReviewCheckOutcome.Passed,
            "failure" or "error" => NoeReviewCheckOutcome.Failed,
            "pending" or "queued" or "in_progress" or "waiting" or "requested" => NoeReviewCheckOutcome.Pending,
            "completed" => conclusion switch
            {
                "success" => NoeReviewCheckOutcome.Passed,
                "failure" or "timed_out" or "cancelled" or "action_required" or "startup_failure" => NoeReviewCheckOutcome.Failed,
                "neutral" or "skipped" or "stale" => NoeReviewCheckOutcome.Neutral,
                _ => NoeReviewCheckOutcome.Neutral,
            },
            _ => NoeReviewCheckOutcome.Pending,
        };

    public static NoeReviewCheckOutcome Rollup(IReadOnlyList<NoeReviewCheck> checks)
    {
        if (checks.Count == 0) return NoeReviewCheckOutcome.None;
        if (checks.Any(static c => c.Outcome == NoeReviewCheckOutcome.Failed)) return NoeReviewCheckOutcome.Failed;
        if (checks.Any(static c => c.Outcome == NoeReviewCheckOutcome.Pending)) return NoeReviewCheckOutcome.Pending;
        return checks.Any(static c => c.Outcome == NoeReviewCheckOutcome.Passed) ? NoeReviewCheckOutcome.Passed : NoeReviewCheckOutcome.Neutral;
    }

    public static string Label(NoeReviewCheckOutcome outcome) => outcome switch
    {
        NoeReviewCheckOutcome.Passed => "Passing",
        NoeReviewCheckOutcome.Failed => "Failing",
        NoeReviewCheckOutcome.Pending => "Pending",
        NoeReviewCheckOutcome.Neutral => "Neutral",
        _ => "No checks",
    };

    public static string ReviewLabel(string state) => state switch
    {
        "APPROVED" => "Approved",
        "CHANGES_REQUESTED" => "Changes requested",
        "COMMENTED" => "Commented",
        "DISMISSED" => "Dismissed",
        "PENDING" => "Pending",
        _ => state,
    };

    public static string Ago(DateTimeOffset when, DateTimeOffset now)
    {
        var span = now - when;
        if (span < TimeSpan.FromMinutes(1)) return "just now";
        if (span < TimeSpan.FromHours(1)) return $"{(int)span.TotalMinutes}m ago";
        if (span < TimeSpan.FromDays(1)) return $"{(int)span.TotalHours}h ago";
        if (span < TimeSpan.FromDays(30)) return $"{(int)span.TotalDays}d ago";
        return when.ToString("yyyy-MM-dd", System.Globalization.CultureInfo.InvariantCulture);
    }
}

/// <summary>Recognises GitHub remotes (HTTPS, SSH and scp-like) for one web host and drops any credentials they carry.</summary>
public static class NoeGitHubRemote
{
    public static bool TryParse(string? remote, string webHost, [NotNullWhen(true)] out string? owner, [NotNullWhen(true)] out string? name)
    {
        owner = name = null;
        if (string.IsNullOrWhiteSpace(remote) || string.IsNullOrWhiteSpace(webHost)) return false;
        var text = remote.Trim();
        string host, path;
        if (Uri.TryCreate(text, UriKind.Absolute, out var uri) && uri.Scheme is "https" or "http" or "ssh" or "git")
        {
            host = uri.Host;
            path = Uri.UnescapeDataString(uri.AbsolutePath);
        }
        else
        {
            // scp-like: [user@]host:owner/repo(.git)
            var colon = text.IndexOf(':', StringComparison.Ordinal);
            if (colon <= 0 || text.Contains("://", StringComparison.Ordinal)) return false;
            var hostPart = text[..colon];
            var at = hostPart.LastIndexOf('@');
            host = at >= 0 ? hostPart[(at + 1)..] : hostPart;
            path = text[(colon + 1)..];
        }

        if (!string.Equals(host, webHost, StringComparison.OrdinalIgnoreCase)) return false;
        var parts = path.Trim('/').Split('/');
        if (parts.Length != 2) return false;
        var repo = parts[1].EndsWith(".git", StringComparison.OrdinalIgnoreCase) ? parts[1][..^4] : parts[1];
        if (!IsSlug(parts[0], allowDot: false) || !IsSlug(repo, allowDot: true)) return false;
        owner = parts[0];
        name = repo;
        return true;
    }

    public static bool IsSlug(string value, bool allowDot) =>
        value.Length is > 0 and <= 100 && value is not ("." or "..") &&
        value.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' || (allowDot && c == '.'));
}
