using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Features.Projects;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

public sealed class NoeReviewOptions
{
    /// <summary>GitHub REST API base; <c>https://api.github.com/</c> or a GitHub Enterprise <c>https://host/api/v3/</c>.</summary>
    public Uri ApiBase { get; set; } = new("https://api.github.com/");

    /// <summary>Web host that attached remotes must point at (and that links open on).</summary>
    public string WebHost { get; set; } = "github.com";

    /// <summary>How long a GitHub answer is reused before it is fetched again (Refresh always refetches).</summary>
    public TimeSpan CacheTtl { get; set; } = TimeSpan.FromSeconds(60);

    public int MaxResponseBytes { get; set; } = 4 * 1024 * 1024;

    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(15);

    /// <summary>Builds options from the host's GitHub API base (the address only; no App credential is used).</summary>
    public static NoeReviewOptions FromApiBase(string? apiBase)
    {
        var options = new NoeReviewOptions();
        if (apiBase is { Length: > 0 } && Uri.TryCreate(apiBase.TrimEnd('/') + "/", UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps)
        {
            options.ApiBase = uri;
            options.WebHost = string.Equals(uri.Host, "api.github.com", StringComparison.OrdinalIgnoreCase) ? "github.com" : uri.Host;
        }
        return options;
    }
}

/// <summary>
/// Read-only GitHub review backend for a Project's attached repositories. Repositories come from the viewer's workspace
/// by alias and GitHub repository names come from attached remotes. The live host authenticates through the workspace
/// GitHub CLI session. Only GET requests are sent and response sizes are bounded.
/// </summary>
public sealed class LiveProjectReviewService : INoeProjectReviewService
{
    public const string ApiVersion = "2022-11-28";
    private const int PageSize = 50;
    private const int MaxCacheEntries = 512;

    // One shared handler that never follows redirects, so the token is never replayed to another host.
    private static readonly Lazy<HttpMessageHandler> SharedHandler = new(static () => new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        AutomaticDecompression = DecompressionMethods.All,
        PooledConnectionLifetime = TimeSpan.FromMinutes(5),
        UseCookies = false,
    });

    private readonly SqliteLiveWorkspaceStore _store;
    private readonly LiveProjectRepoStore _repos;
    private readonly IProjectServer? _server;
    private readonly INoeReviewCredentialStore _credentials;
    private readonly NoeReviewOptions _options;
    private readonly TimeProvider _time;
    private readonly HttpClient _http;
    private readonly INoeReviewGitHubCli? _githubCli;
    private readonly string _apiBase;
    private readonly ConcurrentDictionary<string, CacheEntry> _cache = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, string> _origins = new(StringComparer.Ordinal);

    public LiveProjectReviewService(SqliteLiveWorkspaceStore store, LiveProjectRepoStore repos, INoeReviewCredentialStore credentials,
        NoeReviewOptions? options = null, TimeProvider? time = null, HttpMessageHandler? handler = null, INoeReviewGitHubCli? githubCli = null,
        IProjectServer? server = null)
    {
        _store = store;
        _repos = repos;
        _server = server;
        _credentials = credentials;
        _githubCli = githubCli;
        _options = options ?? new NoeReviewOptions();
        _time = time ?? TimeProvider.System;
        if (_options.ApiBase.Scheme != Uri.UriSchemeHttps && !_options.ApiBase.IsLoopback)
            throw new ArgumentException("The GitHub API base must use HTTPS.", nameof(options));
        _apiBase = _options.ApiBase.AbsoluteUri.TrimEnd('/') + "/";
        _http = new HttpClient(handler ?? SharedHandler.Value, disposeHandler: false) { Timeout = _options.RequestTimeout };
    }

    // ------------------------------------------------------------------ overview

    public async Task<NoeReviewOverview?> GetOverviewAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        if (!NoeReviewPolicy.CanRead(viewer) || !ProjectInWorkspace(viewer, projectId)) return null;
        var repos = new List<NoeReviewRepository>();
        foreach (var repo in Attached(viewer, projectId))
            repos.Add(await DescribeAsync(viewer.WorkspaceId, repo, ct));
        bool available = _githubCli?.IsAvailable ?? _credentials.IsAvailable;
        bool configured = available && (_githubCli is { } cli
            ? await cli.HasAsync(viewer.WorkspaceId, ct)
            : await _credentials.HasAsync(viewer.WorkspaceId, projectId, ct));
        return new NoeReviewOverview(projectId, repos, configured, available, NoeReviewPolicy.CanManageCredential(viewer),
            _options.WebHost) { GitHubCli = _githubCli is not null };
    }

    private async Task<NoeReviewRepository> DescribeAsync(WorkspaceId workspace, ProjectRepoSummary repo, CancellationToken ct)
    {
        var remote = repo.RemoteUrl;
        if (string.IsNullOrWhiteSpace(remote))
        {
            remote = await OriginAsync(workspace, repo, ct);
            if (remote is null)
                return new NoeReviewRepository(repo.Alias, repo.IsPrimary, null, null, null, NoeReviewRepoProblem.NoRemote);
        }
        if (!NoeGitHubRemote.TryParse(remote, _options.WebHost, out var owner, out var name))
            return new NoeReviewRepository(repo.Alias, repo.IsPrimary, null, null, null, NoeReviewRepoProblem.NotGitHub);
        return new NoeReviewRepository(repo.Alias, repo.IsPrimary, owner, name, $"https://{_options.WebHost}/{owner}/{name}",
            NoeReviewRepoProblem.None);
    }

    /// <summary>The repository's remote as its server knows it. The last answer is used while the server is away.</summary>
    private async Task<string?> OriginAsync(WorkspaceId workspace, ProjectRepoSummary repo, CancellationToken ct)
    {
        try
        {
            var origin = _server is null ? null
                : await _server.CallAsync<string>(workspace, repo.ProjectId, new(ProjectOperation.Origin, repo.Alias), ct);
            if (origin is null) return null;
            return _origins[repo.RepoId] = origin;
        }
        catch (ProjectUnavailableException) { return _origins.GetValueOrDefault(repo.RepoId); }
    }

    // ------------------------------------------------------------------ reads

    public Task<NoeReviewResult<IReadOnlyList<NoeReviewPullRequest>>> ListPullRequestsAsync(ViewerContext viewer, ProjectId projectId,
        string repo, NoeReviewStateFilter state, bool refresh = false, CancellationToken ct = default) =>
        ReadAsync(viewer, projectId, repo, $"pulls:{state}", refresh, ct, async (scope, get, ct2) =>
        {
            using var doc = await get(
                $"{RepoPath(scope)}/pulls?state={StateQuery(state)}&sort=updated&direction=desc&per_page={PageSize}", ct2);
            return (IReadOnlyList<NoeReviewPullRequest>)Items(doc.RootElement).Select(pr => PullRequest(pr, scope)).ToArray();
        });

    public Task<NoeReviewResult<NoeReviewPullRequestDetail>> GetPullRequestAsync(ViewerContext viewer, ProjectId projectId, string repo,
        int number, bool refresh = false, CancellationToken ct = default)
    {
        if (number is <= 0 or > 1_000_000_000)
            return Task.FromResult(NoeReviewResult<NoeReviewPullRequestDetail>.Fail(new("invalid", "That pull request number isn't valid.")));
        return ReadAsync(viewer, projectId, repo, $"pull:{number}", refresh, ct, async (scope, get, ct2) =>
        {
            var basePath = $"{RepoPath(scope)}/pulls/{number.ToString(CultureInfo.InvariantCulture)}";
            using var prDoc = await get(basePath, ct2);
            var pr = prDoc.RootElement;
            var summary = PullRequest(pr, scope);

            using var reviewsDoc = await get($"{basePath}/reviews?per_page=100", ct2);
            using var filesDoc = await get($"{basePath}/files?per_page=100", ct2);

            var checks = new List<NoeReviewCheck>();
            bool checksUnavailable = false;
            if (summary.HeadSha.Length > 0 && IsSha(summary.HeadSha))
            {
                try
                {
                    using var runs = await get($"{RepoPath(scope)}/commits/{summary.HeadSha}/check-runs?per_page=100", ct2);
                    foreach (var run in Arr(runs.RootElement, "check_runs"))
                        checks.Add(new NoeReviewCheck(Str(run, "name") ?? "check", "check", Str(run, "status") ?? "queued",
                            Str(run, "conclusion"), ExternalUrl(Str(run, "details_url")) ?? WebUrl(Str(run, "html_url")), Date(run, "completed_at")));
                }
                catch (ReviewHttpException e) when (e.Status is HttpStatusCode.Forbidden or HttpStatusCode.NotFound && !e.RateLimited)
                {
                    // Fine-grained tokens without "Checks: read" still see commit statuses.
                    checksUnavailable = true;
                }

                try
                {
                    using var status = await get($"{RepoPath(scope)}/commits/{summary.HeadSha}/status?per_page=100", ct2);
                    foreach (var s in Arr(status.RootElement, "statuses"))
                        checks.Add(new NoeReviewCheck(Str(s, "context") ?? "status", "status", Str(s, "state") ?? "pending", null,
                            ExternalUrl(Str(s, "target_url")), Date(s, "updated_at")));
                }
                catch (ReviewHttpException e) when (e.Status is HttpStatusCode.Forbidden or HttpStatusCode.NotFound && !e.RateLimited)
                {
                    checksUnavailable = true;
                }
            }

            var reviews = Items(reviewsDoc.RootElement)
                .Select(r => new NoeReviewReview(Login(r) ?? "ghost", Str(r, "state") ?? "COMMENTED", Date(r, "submitted_at"), WebUrl(Str(r, "html_url"))))
                .Where(static r => r.State != "PENDING")
                // Latest decisive review per reviewer; plain comments count only when the reviewer has nothing else.
                .GroupBy(static r => r.Author, StringComparer.OrdinalIgnoreCase)
                .Select(static g => g.Where(static r => r.State != "COMMENTED").OrderBy(static r => r.SubmittedAt).LastOrDefault()
                                    ?? g.OrderBy(static r => r.SubmittedAt).Last())
                .OrderByDescending(static r => r.SubmittedAt)
                .ToArray();

            var files = Items(filesDoc.RootElement)
                .Select(f => new NoeReviewFile(Str(f, "filename") ?? "", Str(f, "status") ?? "modified", Int(f, "additions"),
                    Int(f, "deletions"), Str(f, "previous_filename")))
                .Where(static f => f.Path.Length > 0)
                .ToArray();
            int changed = Int(pr, "changed_files");

            return new NoeReviewPullRequestDetail(summary, Trim(Str(pr, "body"), 20_000), Bool(pr, "mergeable"), Str(pr, "mergeable_state"),
                Int(pr, "additions"), Int(pr, "deletions"), changed, Int(pr, "commits"),
                checks.OrderBy(static c => c.Outcome switch
                {
                    NoeReviewCheckOutcome.Failed => 0,
                    NoeReviewCheckOutcome.Pending => 1,
                    _ => 2
                }).ThenBy(static c => c.Name, StringComparer.OrdinalIgnoreCase).ToArray(),
                checksUnavailable, reviews, files, changed > files.Length);
        });
    }

    public Task<NoeReviewResult<IReadOnlyList<NoeReviewIssue>>> ListIssuesAsync(ViewerContext viewer, ProjectId projectId, string repo,
        NoeReviewStateFilter state, bool refresh = false, CancellationToken ct = default) =>
        ReadAsync(viewer, projectId, repo, $"issues:{state}", refresh, ct, async (scope, get, ct2) =>
        {
            using var doc = await get(
                $"{RepoPath(scope)}/issues?state={StateQuery(state)}&sort=updated&direction=desc&per_page={PageSize}", ct2);
            return (IReadOnlyList<NoeReviewIssue>)Items(doc.RootElement)
                .Where(static i => !(i.TryGetProperty("pull_request", out var p) && p.ValueKind == JsonValueKind.Object))
                .Select(i => new NoeReviewIssue(Int(i, "number"), Str(i, "title") ?? "(untitled)",
                    WebUrl(Str(i, "html_url")) ?? $"https://{_options.WebHost}/{scope.Owner}/{scope.Name}/issues/{Int(i, "number")}",
                    Login(i), Str(i, "state") ?? "open", Labels(i),
                    Arr(i, "assignees").Select(Login).OfType<string>().ToArray(), Int(i, "comments"),
                    Date(i, "created_at") ?? DateTimeOffset.MinValue, Date(i, "updated_at") ?? DateTimeOffset.MinValue))
                .ToArray();
        });

    private async Task<NoeReviewResult<T>> ReadAsync<T>(ViewerContext viewer, ProjectId projectId, string alias, string what, bool refresh,
        CancellationToken ct, Func<NoeReviewRepository, Func<string, CancellationToken, Task<JsonDocument>>, CancellationToken, Task<T>> fetch) where T : class
    {
        if (!NoeReviewPolicy.CanRead(viewer))
            return NoeReviewResult<T>.Fail(new("forbidden", "You don't have access to this workspace's reviews."));
        if (!ProjectInWorkspace(viewer, projectId) || Attached(viewer, projectId).Find(r => r.Alias == alias) is not { } attached)
            return NoeReviewResult<T>.Fail(new("unknown_repo", "That repository isn't attached to this project."));
        var scope = await DescribeAsync(viewer.WorkspaceId, attached, ct);
        if (!scope.IsGitHub)
            return NoeReviewResult<T>.Fail(new("not_github", $"“{alias}” has no {_options.WebHost} remote.",
                "Attach the repository with its GitHub URL as the remote, or add an \"origin\" remote that points at GitHub."));
        if (_githubCli is { } cli)
        {
            try
            {
                if (!cli.IsAvailable)
                    return NoeReviewResult<T>.Fail(new("credential_unavailable", "GitHub CLI is unavailable on this host."));
                if (!await cli.HasAsync(viewer.WorkspaceId, ct))
                    return NoeReviewResult<T>.Fail(new("no_credential", "Sign in to GitHub for this workspace."));
                var value = await fetch(scope, async (relative, token) =>
                {
                    var response = await cli.GetAsync(viewer.WorkspaceId, _options.WebHost, relative, token);
                    if ((int)response.Status is < 200 or >= 300)
                        throw new ReviewHttpException(response.Status, response.RateLimited, response.RetryAt);
                    if (response.Body.Length > _options.MaxResponseBytes)
                        throw new IOException("GitHub response too large.");
                    return JsonDocument.Parse(response.Body);
                }, ct);
                return NoeReviewResult<T>.Success(value, _time.GetUtcNow());
            }
            catch (ReviewHttpException error)
            {
                return NoeReviewResult<T>.Fail(Map(error, scope, viewer));
            }
            catch (Exception error) when (error is HttpRequestException or TaskCanceledException or JsonException or IOException && !ct.IsCancellationRequested)
            {
                return NoeReviewResult<T>.Fail(new("github_unavailable", "GitHub CLI could not reach GitHub.", "Try again in a moment."));
            }
        }
        if (!_credentials.IsAvailable)
            return NoeReviewResult<T>.Fail(new("credential_unavailable", "The vault isn't available on this host, so no GitHub token can be used.",
                "Start Noe with the vault enabled, then connect a token for this project."));

        string? token;
        try
        {
            token = await _credentials.ReadAsync(viewer.WorkspaceId, projectId, ct);
        }
        catch (Exception e) when (e is not OperationCanceledException and not OutOfMemoryException)
        {
            return NoeReviewResult<T>.Fail(new("credential_unavailable", "The project's GitHub token couldn't be read from the vault."));
        }
        if (token is null)
            return NoeReviewResult<T>.Fail(new("no_credential", "This project isn't connected to GitHub yet.",
                NoeReviewPolicy.CanManageCredential(viewer)
                    ? "Add a read-only GitHub token for this project below."
                    : "Ask a workspace owner to connect a read-only GitHub token for this project."));

        var key = string.Join('|', viewer.WorkspaceId.Value, projectId.Value, alias, scope.FullName, what, Fingerprint(token));
        var now = _time.GetUtcNow();
        if (!refresh && _cache.TryGetValue(key, out var hit) && now - hit.At < _options.CacheTtl && hit.Value is T cached)
            return NoeReviewResult<T>.Success(cached, hit.At, fromCache: true);

        try
        {
            var value = await fetch(scope, (relative, cancellation) => GetJsonAsync(token, relative, cancellation), ct);
            if (_cache.Count >= MaxCacheEntries) _cache.Clear();
            _cache[key] = new CacheEntry(now, value);
            return NoeReviewResult<T>.Success(value, now);
        }
        catch (ReviewHttpException e)
        {
            return NoeReviewResult<T>.Fail(Map(e, scope, viewer));
        }
        catch (Exception e) when (e is HttpRequestException or TaskCanceledException or JsonException or IOException && !ct.IsCancellationRequested)
        {
            return NoeReviewResult<T>.Fail(new("github_unavailable", $"{_options.WebHost} couldn't be reached.", "Try again in a moment."));
        }
    }

    private NoeReviewError Map(ReviewHttpException e, NoeReviewRepository scope, ViewerContext viewer)
    {
        bool owner = NoeReviewPolicy.CanManageCredential(viewer);
        if (_githubCli is not null && !e.RateLimited)
        {
            return e.Status switch
            {
                HttpStatusCode.Unauthorized => new("bad_credential", "The workspace GitHub session expired. Sign in again."),
                HttpStatusCode.Forbidden => new("no_access", $"The workspace GitHub account cannot read {scope.FullName}."),
                HttpStatusCode.NotFound => new("not_found", $"{scope.FullName} is unavailable to the workspace GitHub account."),
                _ => new("github_unavailable", $"GitHub answered with HTTP {(int)e.Status}.", "Try again in a moment.")
            };
        }
        if (e.RateLimited)
            return new("rate_limited", "GitHub’s rate limit has been reached.",
                e.RetryAt.HasValue ? null : "Try again in a few minutes.", e.RetryAt);
        return e.Status switch
        {
            HttpStatusCode.Unauthorized => new("bad_credential", "GitHub rejected this project's token (expired or revoked).",
                owner ? "Replace the token below." : "Ask a workspace owner to replace the project's GitHub token."),
            HttpStatusCode.Forbidden => new("no_access", $"The project's token can't read {scope.FullName}.",
                "Give the token read access to Metadata, Pull requests, Issues, Checks and Commit statuses for this repository."),
            HttpStatusCode.NotFound => new("not_found", $"{scope.FullName} wasn't found, or the project's token can't see it.",
                "Check the repository remote, and that the token includes this repository."),
            _ => new("github_unavailable", $"GitHub answered with HTTP {(int)e.Status}.", "Try again in a moment."),
        };
    }

    // ------------------------------------------------------------------ credential (local only)

    public async Task<NoeReviewActionResult> SaveCredentialAsync(ViewerContext viewer, ProjectId projectId, string token,
        CancellationToken ct = default)
    {
        if (!NoeReviewPolicy.CanManageCredential(viewer))
            return NoeReviewActionResult.Fail("forbidden", "Only workspace owners can connect GitHub for a project.");
        if (!ProjectInWorkspace(viewer, projectId))
            return NoeReviewActionResult.Fail("unknown_project", "That project isn't in this workspace.");
        if (_githubCli is not null)
            return NoeReviewActionResult.Fail("cli_required", "Connect GitHub using the workspace GitHub CLI sign-in.");
        if (!_credentials.IsAvailable)
            return NoeReviewActionResult.Fail("credential_unavailable", "The vault isn't available on this host.");
        var trimmed = token?.Trim() ?? string.Empty;
        if (!LooksLikeToken(trimmed))
            return NoeReviewActionResult.Fail("invalid_token", "Paste a GitHub personal access token (it starts with github_pat_ or ghp_).");

        bool saved = await _credentials.WriteAsync(viewer.WorkspaceId, projectId, trimmed, ct);
        Forget(viewer.WorkspaceId, projectId);
        Audit(viewer, "review.credential.saved", projectId, saved ? "ok" : "vault_refused");
        return saved
            ? NoeReviewActionResult.Success("GitHub token saved for this project.")
            : NoeReviewActionResult.Fail("vault_refused", "The vault refused to store the token.");
    }

    public async Task<NoeReviewActionResult> RemoveCredentialAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        if (!NoeReviewPolicy.CanManageCredential(viewer))
            return NoeReviewActionResult.Fail("forbidden", "Only workspace owners can disconnect GitHub for a project.");
        if (!ProjectInWorkspace(viewer, projectId))
            return NoeReviewActionResult.Fail("unknown_project", "That project isn't in this workspace.");
        bool removed = await _credentials.DeleteAsync(viewer.WorkspaceId, projectId, ct);
        Forget(viewer.WorkspaceId, projectId);
        Audit(viewer, "review.credential.removed", projectId, removed ? "ok" : "not_removed");
        return removed
            ? NoeReviewActionResult.Success("GitHub token removed from this project.")
            : NoeReviewActionResult.Fail("not_removed", "No token was removed. Remove it from Settings › Vault instead.");
    }

    internal static bool LooksLikeToken(string token) =>
        token.Length is >= 20 and <= 512 && token.All(static c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-') &&
        (token.StartsWith("github_pat_", StringComparison.Ordinal) || token.StartsWith("ghp_", StringComparison.Ordinal) ||
         token.StartsWith("gho_", StringComparison.Ordinal) || token.StartsWith("ghu_", StringComparison.Ordinal));

    private void Forget(WorkspaceId workspace, ProjectId project)
    {
        var prefix = workspace.Value + "|" + project.Value + "|";
        foreach (var key in _cache.Keys)
            if (key.StartsWith(prefix, StringComparison.Ordinal))
                _cache.TryRemove(key, out _);
    }

    private void Audit(ViewerContext viewer, string action, ProjectId project, string outcome) =>
        _store.Write(db =>
        {
            db.Audit(viewer, action, project.Value, _store.Now, outcome);
            return 0;
        });

    // ------------------------------------------------------------------ workspace scoping

    private bool ProjectInWorkspace(ViewerContext viewer, ProjectId project)
    {
        using var db = _store.Open();
        return db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1", viewer.WorkspaceId.Value, project.Value)
            is not null;
    }

    private List<ProjectRepoSummary> Attached(ViewerContext viewer, ProjectId project) =>
        _repos.Find(viewer.WorkspaceId, project).Where(static r => r.Alias != "drive").ToList();

    // ------------------------------------------------------------------ HTTP (GET only)

    private async Task<JsonDocument> GetJsonAsync(string token, string relative, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(_apiBase + relative, UriKind.Absolute));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/vnd.github+json"));
        request.Headers.TryAddWithoutValidation("X-GitHub-Api-Version", ApiVersion);
        request.Headers.TryAddWithoutValidation("User-Agent", "noe-review");
        using var response = await _http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
        int status = (int)response.StatusCode;
        if (status is >= 200 and < 300)
        {
            if (response.Content.Headers.ContentLength is { } declared && declared > _options.MaxResponseBytes)
                throw new IOException("GitHub response too large.");
            await using var stream = await response.Content.ReadAsStreamAsync(ct);
            using var buffer = new MemoryStream();
            var chunk = new byte[16 * 1024];
            int read;
            while ((read = await stream.ReadAsync(chunk, ct)) > 0)
            {
                if (buffer.Length + read > _options.MaxResponseBytes) throw new IOException("GitHub response too large.");
                buffer.Write(chunk, 0, read);
            }
            return JsonDocument.Parse(buffer.ToArray());
        }

        bool limited = status == 429 || (status == 403 && Header(response, "x-ratelimit-remaining") == "0");
        DateTimeOffset? retryAt = null;
        if (long.TryParse(Header(response, "x-ratelimit-reset"), NumberStyles.Integer, CultureInfo.InvariantCulture, out var reset))
            retryAt = DateTimeOffset.FromUnixTimeSeconds(reset);
        else if (response.Headers.RetryAfter?.Delta is { } delta)
            retryAt = _time.GetUtcNow() + delta;
        // A secondary rate limit is a 403 with Retry-After.
        limited |= status == 403 && response.Headers.RetryAfter is not null;
        throw new ReviewHttpException(response.StatusCode, limited, retryAt);
    }

    private static string? Header(HttpResponseMessage response, string name) =>
        response.Headers.TryGetValues(name, out var values) ? values.FirstOrDefault() : null;

    private sealed class ReviewHttpException(HttpStatusCode status, bool rateLimited, DateTimeOffset? retryAt) : Exception
    {
        public HttpStatusCode Status { get; } = status;
        public bool RateLimited { get; } = rateLimited;
        public DateTimeOffset? RetryAt { get; } = retryAt;
    }

    private sealed record CacheEntry(DateTimeOffset At, object Value);

    // ------------------------------------------------------------------ JSON mapping

    private NoeReviewPullRequest PullRequest(JsonElement pr, NoeReviewRepository scope)
    {
        var number = Int(pr, "number");
        bool merged = Str(pr, "merged_at") is not null;
        return new NoeReviewPullRequest(
            number,
            Str(pr, "title") ?? "(untitled)",
            WebUrl(Str(pr, "html_url")) ?? $"https://{_options.WebHost}/{scope.Owner}/{scope.Name}/pull/{number}",
            Login(pr),
            merged ? "merged" : Str(pr, "state") ?? "open",
            Bool(pr, "draft") == true,
            Str(Obj(pr, "head"), "ref") ?? "",
            Str(Obj(pr, "base"), "ref") ?? "",
            Str(Obj(pr, "head"), "sha") ?? "",
            Labels(pr),
            Arr(pr, "requested_reviewers").Select(Login).OfType<string>()
                .Concat(Arr(pr, "requested_teams").Select(t => Str(t, "slug")).OfType<string>().Select(static s => "@" + s)).ToArray(),
            Date(pr, "created_at") ?? DateTimeOffset.MinValue,
            Date(pr, "updated_at") ?? DateTimeOffset.MinValue);
    }

    /// <summary>Pull request, issue and review links must point at the configured GitHub web host.</summary>
    private string? WebUrl(string? url) =>
        ExternalUrl(url) is { } safe && string.Equals(new Uri(safe).Host, _options.WebHost, StringComparison.OrdinalIgnoreCase) ? safe : null;

    /// <summary>Check details may live on a CI provider's host; only absolute HTTPS links without credentials are kept.</summary>
    private static string? ExternalUrl(string? url) =>
        url is not null && Uri.TryCreate(url, UriKind.Absolute, out var uri) && uri.Scheme == Uri.UriSchemeHttps && uri.UserInfo.Length == 0
            ? uri.AbsoluteUri
            : null;

    private static string RepoPath(NoeReviewRepository scope) =>
        $"repos/{Uri.EscapeDataString(scope.Owner!)}/{Uri.EscapeDataString(scope.Name!)}";

    private static string StateQuery(NoeReviewStateFilter state) => state switch
    {
        NoeReviewStateFilter.Closed => "closed",
        NoeReviewStateFilter.All => "all",
        _ => "open",
    };

    private static bool IsSha(string value) => value.Length is 40 or 64 && value.All(char.IsAsciiHexDigit);

    private static string Fingerprint(string token) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(token)))[..16];

    private static IEnumerable<JsonElement> Items(JsonElement root) =>
        root.ValueKind == JsonValueKind.Array ? root.EnumerateArray() : [];

    private static IReadOnlyList<string> Labels(JsonElement e) =>
        Arr(e, "labels").Select(l => l.ValueKind == JsonValueKind.String ? l.GetString() : Str(l, "name")).OfType<string>().ToArray();

    private static string? Login(JsonElement e) => e.ValueKind == JsonValueKind.Object && Obj(e, "user") is { ValueKind: JsonValueKind.Object } user
        ? Str(user, "login")
        : Str(e, "login");

    private static string? Trim(string? text, int max) => text is null ? null : text.Length > max ? text[..max] + "…" : text;

    private static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static int Int(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i)
            ? i : 0;

    private static bool? Bool(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v)
            ? v.ValueKind switch { JsonValueKind.True => true, JsonValueKind.False => false, _ => null }
            : null;

    private static DateTimeOffset? Date(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String &&
        v.TryGetDateTimeOffset(out var d) ? d : null;

    private static JsonElement Obj(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Object ? v : default;

    private static IEnumerable<JsonElement> Arr(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array ? v.EnumerateArray() : [];
}
