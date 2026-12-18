using System.Net;
using System.Text.RegularExpressions;
using Noe.Contracts.Events;

namespace Noe.GitHub.Ingress;

/// <summary>A GitHub API call failed. Messages never carry credentials: tokens, JWTs and key material are redacted.</summary>
public class GitHubApiException : Exception
{
    public GitHubApiException(string message, HttpStatusCode? statusCode = null, TimeSpan? retryAfter = null)
        : base(message)
    {
        StatusCode = statusCode;
        RetryAfter = retryAfter;
    }

    public HttpStatusCode? StatusCode { get; }

    public TimeSpan? RetryAfter { get; }
}

/// <summary>GitHub answered with a redirect. The client never follows redirects (credentials must not leave the API host).</summary>
public sealed class GitHubRedirectRefusedException(HttpStatusCode statusCode)
    : GitHubApiException($"GitHub answered with redirect {(int)statusCode}; redirects are not followed.", statusCode);

/// <summary>App authentication could not be established (key, JWT or installation token).</summary>
public sealed class GitHubAppAuthenticationException(string message, HttpStatusCode? statusCode = null)
    : GitHubApiException(message, statusCode);

public sealed record GitHubPullRequestDetail(
    GitHubPullRequestState State,
    string NodeId,
    string HeadRef,
    string? HeadRepository,
    bool Merged,
    string? AuthorLogin,
    bool MaintainerCanModify,
    string? HtmlUrl);

public sealed record GitHubCheckRunSource(GitHubCheckRun Run, long? AppId, string? AppSlug);

public sealed record GitHubCheckSuite(long Id, string HeadSha, string? Status, string? Conclusion, long? AppId, string? AppSlug);

public sealed record GitHubCommitStatus(string Context, string State, string? TargetUrl, long? CreatorId, string? CreatorLogin);

public sealed record GitHubCombinedStatus(string State, IReadOnlyList<GitHubCommitStatus> Statuses);

public enum GitHubReviewEvent { Comment, Approve, RequestChanges }

public sealed record GitHubUpdateBranchResult(bool Accepted, bool HeadMismatch, string? Message);

public sealed record GitHubMergeQueueResult(bool Enqueued, string? EntryId, int? Position, string? State, string? ErrorMessage);

/// <summary>Branch protection and rulesets as they bear on autonomous merging (§17.4).</summary>
/// <param name="AppCanBypass">The App can bypass an applicable ruleset, so required checks are not server-enforced on it.</param>
/// <param name="AppCanBypassReviews">Classic protection lets the App bypass required pull request reviews.</param>
/// <param name="BypassUnknown">A ruleset's bypass list could not be read; treat as unsafe.</param>
public sealed record GitHubBranchProtectionReport(
    GitHubBranchProtection Protection,
    bool AppCanBypass,
    bool AppCanBypassReviews,
    bool BypassUnknown,
    IReadOnlyList<long> RulesetIds,
    IReadOnlyList<string> Warnings)
{
    /// <summary>
    /// Auto-merge needs server-enforced gating without App bypass: a merge queue, or strict up-to-date required
    /// status checks with at least one required check.
    /// </summary>
    public bool SafeForAutoMerge => !AppCanBypass && !BypassUnknown
        && (Protection.UsesMergeQueue || (Protection.StrictUpToDate && Protection.RequiredStatusChecks.Count > 0));
}

/// <summary>Validation for values interpolated into GitHub API paths. Nothing unvalidated reaches a URL.</summary>
public static partial class GitHubSlugs
{
    public static (string Owner, string Repo) ParseRepository(string repository)
    {
        ArgumentNullException.ThrowIfNull(repository);
        var slash = repository.IndexOf('/');
        if (slash <= 0 || slash != repository.LastIndexOf('/'))
            throw new ArgumentException("Repository must be 'owner/repo'.", nameof(repository));
        var owner = repository[..slash];
        var repo = repository[(slash + 1)..];
        if (!IsValidSlug(owner) || !IsValidSlug(repo))
            throw new ArgumentException("Repository owner and name must match ^[A-Za-z0-9_.-]{1,100}$ and must not be '.' or '..'.", nameof(repository));
        return (owner, repo);
    }

    public static bool IsValidSlug(string? value) =>
        value is not null && value is not ("." or "..") && SlugRegex().IsMatch(value);

    public static string ValidateLogin(string login)
    {
        if (login is null || !LoginRegex().IsMatch(login))
            throw new ArgumentException("Login must be a GitHub user name.", nameof(login));
        return login;
    }

    public static string ValidateSha(string sha, string parameterName)
    {
        if (string.IsNullOrEmpty(sha) || !ShaRegex().IsMatch(sha))
            throw new ArgumentException("A full 40- or 64-hex commit SHA is required.", parameterName);
        return sha.ToLowerInvariant();
    }

    public static string ValidateBranch(string branch)
    {
        if (string.IsNullOrEmpty(branch) || branch.Length > 255 || !BranchRegex().IsMatch(branch)
            || branch.Contains("..", StringComparison.Ordinal) || branch.Contains("//", StringComparison.Ordinal)
            || branch.StartsWith('/') || branch.EndsWith('/') || branch.StartsWith('.') || branch.EndsWith('.')
            || branch.EndsWith(".lock", StringComparison.Ordinal) || branch.StartsWith('-'))
            throw new ArgumentException("Branch name is not a safe Git branch name.", nameof(branch));
        return branch;
    }

    public static int ValidateNumber(int number, string parameterName)
    {
        if (number <= 0)
            throw new ArgumentOutOfRangeException(parameterName, number, "Pull request and issue numbers are positive.");
        return number;
    }

    /// <summary>Escapes a validated value as one path segment.</summary>
    internal static string Segment(string value) => Uri.EscapeDataString(value);

    [GeneratedRegex("^[A-Za-z0-9_.-]{1,100}$", RegexOptions.CultureInvariant)]
    private static partial Regex SlugRegex();

    [GeneratedRegex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$", RegexOptions.CultureInvariant)]
    private static partial Regex LoginRegex();

    [GeneratedRegex("^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$", RegexOptions.CultureInvariant)]
    private static partial Regex ShaRegex();

    [GeneratedRegex("^[A-Za-z0-9._/+-]+$", RegexOptions.CultureInvariant)]
    private static partial Regex BranchRegex();
}
