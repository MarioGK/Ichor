using System.Net;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Filtering;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

public sealed partial class GitHubAppClient
{
    private const int MaxCommentChars = 65_536;

    private static readonly HashSet<string> CheckStatuses = new(StringComparer.Ordinal) { "queued", "in_progress", "completed" };

    private static readonly HashSet<string> CheckConclusions = new(StringComparer.Ordinal)
    {
        "action_required", "cancelled", "failure", "neutral", "success", "skipped", "stale", "timed_out",
    };

    private static string RepoPath(string owner, string repo) => $"repos/{GitHubSlugs.Segment(owner)}/{GitHubSlugs.Segment(repo)}";

    // ------------------------------------------------------------------ pull requests

    public async Task<GitHubPullRequestState?> GetPullRequestAsync(string repository, int prNumber, CancellationToken ct = default) =>
        (await GetPullRequestDetailAsync(repository, prNumber, ct).ConfigureAwait(false))?.State;

    /// <summary>
    /// The authoritative PR. <see cref="GitHubPullRequestState.State"/> is <c>merged</c> for a merged PR, and
    /// <see cref="GitHubPullRequestState.MergeCommitSha"/> is set only then (GitHub's value on an open PR is a test merge).
    /// </summary>
    public async Task<GitHubPullRequestDetail?> GetPullRequestDetailAsync(string repository, int prNumber, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateNumber(prNumber, nameof(prNumber));
        using var response = await SendAsync(HttpMethod.Get, $"{RepoPath(owner, repo)}/pulls/{prNumber}",
            Auth.Repository(owner, repo), null, ct).ConfigureAwait(false);
        if (response.Status == HttpStatusCode.NotFound)
            return null;
        EnsureSuccess(response, "Get pull request");
        var pr = response.Json().RootElement;
        var head = Obj(pr, "head");
        var @base = Obj(pr, "base");
        bool merged = Bool(pr, "merged") == true;
        var state = new GitHubPullRequestState(
            Repository: $"{owner}/{repo}",
            PrNumber: prNumber,
            HeadSha: Str(head, "sha") ?? string.Empty,
            BaseSha: Str(@base, "sha") ?? string.Empty,
            BaseRef: Str(@base, "ref") ?? string.Empty,
            State: merged ? "merged" : Str(pr, "state") ?? "unknown",
            IsDraft: Bool(pr, "draft") == true,
            Mergeable: Bool(pr, "mergeable"),
            MergeStateStatus: Str(pr, "mergeable_state"),
            MergeCommitSha: merged ? Str(pr, "merge_commit_sha") : null);
        return new GitHubPullRequestDetail(
            state,
            Str(pr, "node_id") ?? string.Empty,
            Str(head, "ref") ?? string.Empty,
            Str(Obj(head, "repo"), "full_name"),
            merged,
            Str(Obj(pr, "user"), "login"),
            Bool(pr, "maintainer_can_modify") == true,
            Str(pr, "html_url"));
    }

    /// <summary><c>PUT /repos/{o}/{r}/pulls/{n}/merge</c> pinned to <c>sha = ExpectedHeadSha</c>. An empty head SHA is refused.</summary>
    public async Task<GitHubMergeResult> MergePullRequestAsync(GitHubMergeRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (string.IsNullOrWhiteSpace(request.ExpectedHeadSha))
            throw new ArgumentException("Merging requires the verified head SHA; an unpinned merge is refused.", nameof(request));
        var sha = GitHubSlugs.ValidateSha(request.ExpectedHeadSha, nameof(request));
        var (owner, repo) = GitHubSlugs.ParseRepository(request.Repository);
        GitHubSlugs.ValidateNumber(request.PrNumber, nameof(request));
        string? message = request.CommitMessage;
        if (request.EffectId is { } effect)
            message = (string.IsNullOrEmpty(message) ? string.Empty : message.TrimEnd() + "\n\n") + NoeEffectMarker.FormatCommitTrailer(effect.Value);
        var body = Json(w =>
        {
            w.WriteStartObject();
            w.WriteString("sha", sha);
            w.WriteString("merge_method", request.Method switch
            {
                GitHubMergeMethod.Squash => "squash",
                GitHubMergeMethod.Rebase => "rebase",
                _ => "merge",
            });
            if (!string.IsNullOrEmpty(request.CommitTitle))
                w.WriteString("commit_title", request.CommitTitle);
            if (!string.IsNullOrEmpty(message))
                w.WriteString("commit_message", message);
            w.WriteEndObject();
        });

        using var response = await SendAsync(HttpMethod.Put, $"{RepoPath(owner, repo)}/pulls/{request.PrNumber}/merge",
            Auth.Repository(owner, repo), body, ct).ConfigureAwait(false);
        var error = Redact(response.ErrorMessage());
        switch ((int)response.Status)
        {
            case 200:
            {
                var root = response.Json().RootElement;
                bool merged = Bool(root, "merged") == true;
                return new GitHubMergeResult(merged, merged ? Str(root, "sha") : null, merged ? null : Redact(Str(root, "message")));
            }
            case 409:
                return new GitHubMergeResult(false, null, error, ShaMismatch: true);
            case 405:
                return new GitHubMergeResult(false, null, error,
                    Conflict: error.Contains("conflict", StringComparison.OrdinalIgnoreCase));
            case 403 or 404 or 422:
                return new GitHubMergeResult(false, null, error);
            default:
                // 5xx and anything unexpected: the merge may or may not have happened. The ledger reconciles.
                throw Failure(response, "Merge pull request");
        }
    }

    /// <summary><c>PUT /pulls/{n}/update-branch</c> with <c>expected_head_sha</c>, so a concurrent push is not overwritten.</summary>
    public async Task<GitHubUpdateBranchResult> UpdatePullRequestBranchAsync(
        string repository, int prNumber, string expectedHeadSha, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateNumber(prNumber, nameof(prNumber));
        var sha = GitHubSlugs.ValidateSha(expectedHeadSha, nameof(expectedHeadSha));
        var body = Json(w =>
        {
            w.WriteStartObject();
            w.WriteString("expected_head_sha", sha);
            w.WriteEndObject();
        });
        using var response = await SendAsync(HttpMethod.Put, $"{RepoPath(owner, repo)}/pulls/{prNumber}/update-branch",
            Auth.Repository(owner, repo), body, ct).ConfigureAwait(false);
        return (int)response.Status switch
        {
            202 or 200 => new GitHubUpdateBranchResult(true, false, null),
            422 => new GitHubUpdateBranchResult(false, true, Redact(response.ErrorMessage())),
            403 or 404 => new GitHubUpdateBranchResult(false, false, Redact(response.ErrorMessage())),
            _ => throw Failure(response, "Update pull request branch"),
        };
    }

    /// <summary>Adds the PR to the repository merge queue (GraphQL <c>enqueuePullRequest</c>) pinned to the expected head.</summary>
    public async Task<GitHubMergeQueueResult> EnqueueInMergeQueueAsync(
        string repository, int prNumber, string expectedHeadSha, CancellationToken ct = default)
    {
        var sha = GitHubSlugs.ValidateSha(expectedHeadSha, nameof(expectedHeadSha));
        var pr = await GetPullRequestDetailAsync(repository, prNumber, ct).ConfigureAwait(false);
        if (pr is null)
            return new GitHubMergeQueueResult(false, null, null, null, "Pull request not found.");
        if (!string.Equals(pr.State.HeadSha, sha, StringComparison.OrdinalIgnoreCase))
            return new GitHubMergeQueueResult(false, null, null, null, "The pull request head moved.");
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        var body = Json(w =>
        {
            w.WriteStartObject();
            w.WriteString("query", """
                mutation($id: ID!, $head: GitObjectID!) {
                  enqueuePullRequest(input: { pullRequestId: $id, expectedHeadOid: $head }) {
                    mergeQueueEntry { id position state }
                  }
                }
                """);
            w.WriteStartObject("variables");
            w.WriteString("id", pr.NodeId);
            w.WriteString("head", sha);
            w.WriteEndObject();
            w.WriteEndObject();
        });
        using var response = await SendAbsoluteAsync(HttpMethod.Post, _options.ResolveGraphQlEndpoint(), Auth.Repository(owner, repo),
            body, _options.MaxResponseBytes, ct).ConfigureAwait(false);
        EnsureSuccess(response, "Enqueue in merge queue");
        var root = response.Json().RootElement;
        var errors = Arr(root, "errors").Select(static e => Str(e, "message")).Where(static m => m is not null).ToList();
        if (errors.Count > 0)
            return new GitHubMergeQueueResult(false, null, null, null, Redact(string.Join("; ", errors)));
        var entry = Obj(Obj(Obj(root, "data"), "enqueuePullRequest"), "mergeQueueEntry");
        if (entry.ValueKind != JsonValueKind.Object)
            return new GitHubMergeQueueResult(false, null, null, null, "GitHub returned no merge queue entry.");
        return new GitHubMergeQueueResult(true, Str(entry, "id"), (int?)Int64(entry, "position"), Str(entry, "state"), null);
    }

    /// <summary>Deletes <c>refs/heads/{branch}</c>. False when it was already gone or the deletion was refused.</summary>
    public async Task<bool> DeleteBranchRefAsync(string repository, string branch, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateBranch(branch);
        var encoded = string.Join('/', branch.Split('/').Select(GitHubSlugs.Segment));
        using var response = await SendAsync(HttpMethod.Delete, $"{RepoPath(owner, repo)}/git/refs/heads/{encoded}",
            Auth.Repository(owner, repo), null, ct).ConfigureAwait(false);
        return (int)response.Status switch
        {
            204 or 200 => true,
            404 or 422 => false,
            _ => throw Failure(response, "Delete branch ref"),
        };
    }

    // ------------------------------------------------------------------ checks and statuses

    public async Task<IReadOnlyList<GitHubCheckRun>> ListCheckRunsAsync(string repository, string refSha, CancellationToken ct = default) =>
        (await ListCheckRunSourcesAsync(repository, refSha, null, ct).ConfigureAwait(false)).Select(static s => s.Run).ToList();

    /// <summary>Check runs for a commit with the App that produced each, for (name, source) check identity.</summary>
    public async Task<IReadOnlyList<GitHubCheckRunSource>> ListCheckRunSourcesAsync(
        string repository, string refSha, string? checkName = null, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        var sha = GitHubSlugs.ValidateSha(refSha, nameof(refSha));
        var query = "per_page=100&filter=all" + (checkName is null ? string.Empty : "&check_name=" + Uri.EscapeDataString(ValidateCheckName(checkName)));
        var result = new List<GitHubCheckRunSource>();
        await foreach (var page in PagesAsync($"{RepoPath(owner, repo)}/commits/{sha}/check-runs?{query}", Auth.Repository(owner, repo), "List check runs", ct)
            .ConfigureAwait(false))
        {
            foreach (var run in Arr(page, "check_runs"))
            {
                var app = Obj(run, "app");
                result.Add(new GitHubCheckRunSource(
                    new GitHubCheckRun(Int64(run, "id") ?? 0, Str(run, "name") ?? string.Empty, Str(run, "head_sha") ?? sha,
                        Str(run, "status") ?? "unknown", Str(run, "conclusion"), Str(run, "external_id"), Str(run, "details_url")),
                    Int64(app, "id"), Str(app, "slug")));
            }
        }

        return result;
    }

    /// <summary>
    /// Creates or updates the check run identified by <see cref="GitHubCheckRunUpsert.ExternalId"/> (the effect ID), so a
    /// retried effect updates its own run instead of creating a second one.
    /// </summary>
    public async Task<GitHubCheckRun> UpsertCheckRunAsync(GitHubCheckRunUpsert request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var (owner, repo) = GitHubSlugs.ParseRepository(request.Repository);
        var sha = GitHubSlugs.ValidateSha(request.HeadSha, nameof(request));
        var name = ValidateCheckName(request.Name);
        if (string.IsNullOrWhiteSpace(request.ExternalId) || request.ExternalId.Length > 200 || !EffectId.TryParse(request.ExternalId, out _))
            throw new ArgumentException("ExternalId must be the effect ID.", nameof(request));
        if (!CheckStatuses.Contains(request.Status))
            throw new ArgumentException("Status must be queued, in_progress or completed.", nameof(request));
        if (request.Status == "completed" ? request.Conclusion is null || !CheckConclusions.Contains(request.Conclusion) : request.Conclusion is not null)
            throw new ArgumentException("A conclusion is required exactly when the check run is completed.", nameof(request));

        long? appId = long.TryParse(_options.AppId, out var numericApp) ? numericApp : null;
        var existing = (await ListCheckRunSourcesAsync(request.Repository, sha, name, ct).ConfigureAwait(false))
            .FirstOrDefault(s => s.Run.ExternalId == request.ExternalId && (appId is null || s.AppId == appId));
        var body = Json(w =>
        {
            w.WriteStartObject();
            w.WriteString("name", name);
            if (existing is null)
                w.WriteString("head_sha", sha);
            w.WriteString("external_id", request.ExternalId);
            w.WriteString("status", request.Status);
            if (request.Conclusion is not null)
                w.WriteString("conclusion", request.Conclusion);
            if (request.Title is not null && request.Summary is not null)
            {
                w.WriteStartObject("output");
                w.WriteString("title", Truncate(request.Title, 255));
                w.WriteString("summary", Truncate(request.Summary, MaxCommentChars));
                w.WriteEndObject();
            }

            w.WriteEndObject();
        });

        using var response = existing is null
            ? await SendAsync(HttpMethod.Post, $"{RepoPath(owner, repo)}/check-runs", Auth.Repository(owner, repo), body, ct).ConfigureAwait(false)
            : await SendAsync(HttpMethod.Patch, $"{RepoPath(owner, repo)}/check-runs/{existing.Run.Id}", Auth.Repository(owner, repo), body, ct)
                .ConfigureAwait(false);
        EnsureSuccess(response, existing is null ? "Create check run" : "Update check run");
        var run = response.Json().RootElement;
        return new GitHubCheckRun(Int64(run, "id") ?? 0, Str(run, "name") ?? name, Str(run, "head_sha") ?? sha,
            Str(run, "status") ?? request.Status, Str(run, "conclusion"), Str(run, "external_id") ?? request.ExternalId, Str(run, "details_url"));
    }

    public async Task<IReadOnlyList<GitHubCheckSuite>> ListCheckSuitesAsync(string repository, string refSha, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        var sha = GitHubSlugs.ValidateSha(refSha, nameof(refSha));
        var result = new List<GitHubCheckSuite>();
        await foreach (var page in PagesAsync($"{RepoPath(owner, repo)}/commits/{sha}/check-suites?per_page=100", Auth.Repository(owner, repo),
            "List check suites", ct).ConfigureAwait(false))
        {
            foreach (var suite in Arr(page, "check_suites"))
            {
                var app = Obj(suite, "app");
                result.Add(new GitHubCheckSuite(Int64(suite, "id") ?? 0, Str(suite, "head_sha") ?? sha, Str(suite, "status"),
                    Str(suite, "conclusion"), Int64(app, "id"), Str(app, "slug")));
            }
        }

        return result;
    }

    /// <summary>The combined commit status (legacy status API contexts).</summary>
    public async Task<GitHubCombinedStatus> GetCombinedStatusAsync(string repository, string refSha, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        var sha = GitHubSlugs.ValidateSha(refSha, nameof(refSha));
        var statuses = new List<GitHubCommitStatus>();
        string state = "pending";
        bool first = true;
        await foreach (var page in PagesAsync($"{RepoPath(owner, repo)}/commits/{sha}/status?per_page=100", Auth.Repository(owner, repo),
            "Get combined status", ct).ConfigureAwait(false))
        {
            if (first)
            {
                state = Str(page, "state") ?? state;
                first = false;
            }

            foreach (var status in Arr(page, "statuses"))
            {
                var creator = Obj(status, "creator");
                statuses.Add(new GitHubCommitStatus(Str(status, "context") ?? string.Empty, Str(status, "state") ?? "pending",
                    Str(status, "target_url"), Int64(creator, "id"), Str(creator, "login")));
            }
        }

        return new GitHubCombinedStatus(state, statuses);
    }

    // ------------------------------------------------------------------ comments and reviews

    /// <summary>Posts an issue/PR comment stamped with <c>&lt;!-- noe:effect:{id} --&gt;</c>; any other Noe markers in the text are neutralized.</summary>
    public async Task<string> PostCommentAsync(string repository, int issueNumber, string body, EffectId effectId, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateNumber(issueNumber, nameof(issueNumber));
        var stamped = StampEffectMarker(body, effectId);
        var payload = Json(w =>
        {
            w.WriteStartObject();
            w.WriteString("body", stamped);
            w.WriteEndObject();
        });
        using var response = await SendAsync(HttpMethod.Post, $"{RepoPath(owner, repo)}/issues/{issueNumber}/comments",
            Auth.Repository(owner, repo), payload, ct).ConfigureAwait(false);
        EnsureSuccess(response, "Create comment");
        return (Int64(response.Json().RootElement, "id") ?? 0).ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    /// <summary>Creates a PR review stamped with the effect marker, optionally pinned to a commit.</summary>
    public async Task<long> CreatePullRequestReviewAsync(
        string repository, int prNumber, string body, GitHubReviewEvent reviewEvent, EffectId effectId, string? commitSha = null,
        CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateNumber(prNumber, nameof(prNumber));
        var commit = commitSha is null ? null : GitHubSlugs.ValidateSha(commitSha, nameof(commitSha));
        var stamped = StampEffectMarker(body, effectId);
        var payload = Json(w =>
        {
            w.WriteStartObject();
            w.WriteString("body", stamped);
            w.WriteString("event", reviewEvent switch
            {
                GitHubReviewEvent.Approve => "APPROVE",
                GitHubReviewEvent.RequestChanges => "REQUEST_CHANGES",
                _ => "COMMENT",
            });
            if (commit is not null)
                w.WriteString("commit_id", commit);
            w.WriteEndObject();
        });
        using var response = await SendAsync(HttpMethod.Post, $"{RepoPath(owner, repo)}/pulls/{prNumber}/reviews",
            Auth.Repository(owner, repo), payload, ct).ConfigureAwait(false);
        EnsureSuccess(response, "Create review");
        return Int64(response.Json().RootElement, "id") ?? 0;
    }

    /// <summary>Finds the comment carrying an effect's marker (comment effect reconciliation, §6.1).</summary>
    public async Task<long?> FindCommentByEffectAsync(string repository, int issueNumber, EffectId effectId, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateNumber(issueNumber, nameof(issueNumber));
        var marker = NoeEffectMarker.FormatCommentMarker(effectId.Value);
        await foreach (var page in PagesAsync($"{RepoPath(owner, repo)}/issues/{issueNumber}/comments?per_page=100",
            Auth.Repository(owner, repo), "List comments", ct).ConfigureAwait(false))
        {
            foreach (var comment in page.EnumerateArray())
            {
                if (Str(comment, "body")?.Contains(marker, StringComparison.Ordinal) == true
                    && string.Equals(Str(Obj(comment, "user"), "type"), "Bot", StringComparison.Ordinal))
                    return Int64(comment, "id");
            }
        }

        return null;
    }

    /// <summary>Neutralizes every Noe marker already in <paramref name="body"/>, then appends this effect's marker once.</summary>
    public static string StampEffectMarker(string body, EffectId effectId)
    {
        ArgumentNullException.ThrowIfNull(body);
        var marker = NoeEffectMarker.FormatCommentMarker(effectId.Value);
        var clean = WebhookPayloadHygiene.NeutralizeSpoofedMarkers(body, isTrustedBotAuthor: false).TrimEnd();
        int room = MaxCommentChars - marker.Length - 2;
        if (clean.Length > room)
            clean = Truncate(clean, room);
        return clean.Length == 0 ? marker : clean + "\n\n" + marker;
    }

    // ------------------------------------------------------------------ collaborators

    public async Task<GitHubCollaboratorPermission> GetCollaboratorPermissionAsync(string repository, string username, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateLogin(username);
        using var response = await SendAsync(HttpMethod.Get, $"{RepoPath(owner, repo)}/collaborators/{GitHubSlugs.Segment(username)}/permission",
            Auth.Repository(owner, repo), null, ct).ConfigureAwait(false);
        if (response.Status == HttpStatusCode.NotFound)
            return GitHubCollaboratorPermission.None;
        EnsureSuccess(response, "Get collaborator permission");
        var root = response.Json().RootElement;
        return (Str(root, "role_name") ?? Str(root, "permission")) switch
        {
            "admin" => GitHubCollaboratorPermission.Admin,
            "maintain" => GitHubCollaboratorPermission.Maintain,
            "write" or "push" => GitHubCollaboratorPermission.Write,
            "triage" => GitHubCollaboratorPermission.Triage,
            "read" or "pull" => GitHubCollaboratorPermission.Read,
            _ => GitHubCollaboratorPermission.None,
        };
    }

    // ------------------------------------------------------------------ branch protection and rulesets

    public async Task<GitHubBranchProtection> GetBranchProtectionAsync(string repository, string branch, CancellationToken ct = default) =>
        (await InspectBranchProtectionAsync(repository, branch, ct).ConfigureAwait(false)).Protection;

    /// <summary>
    /// Combines classic branch protection with the rulesets active on the branch, and checks whether this App can
    /// bypass them (<c>current_user_can_bypass</c> or an Integration bypass actor). Auto-merge requires
    /// <see cref="GitHubBranchProtectionReport.SafeForAutoMerge"/>.
    /// </summary>
    public async Task<GitHubBranchProtectionReport> InspectBranchProtectionAsync(string repository, string branch, CancellationToken ct = default)
    {
        var (owner, repo) = GitHubSlugs.ParseRepository(repository);
        GitHubSlugs.ValidateBranch(branch);
        var auth = Auth.Repository(owner, repo);
        var encodedBranch = GitHubSlugs.Segment(branch);
        var warnings = new List<string>();
        var required = new SortedSet<string>(StringComparer.Ordinal);
        bool isProtected = false, strict = false, mergeQueue = false, bypassReviews = false, bypass = false, bypassUnknown = false;
        int reviews = 0;
        long? appId = long.TryParse(_options.AppId, out var numericApp) ? numericApp : null;

        using (var classic = await SendAsync(HttpMethod.Get, $"{RepoPath(owner, repo)}/branches/{encodedBranch}/protection", auth, null, ct)
            .ConfigureAwait(false))
        {
            if (classic.Status == HttpStatusCode.OK)
            {
                isProtected = true;
                var root = classic.Json().RootElement;
                var checks = Obj(root, "required_status_checks");
                strict |= Bool(checks, "strict") == true;
                foreach (var context in Arr(checks, "contexts"))
                {
                    if (context.ValueKind == JsonValueKind.String)
                        required.Add(context.GetString()!);
                }

                foreach (var check in Arr(checks, "checks"))
                {
                    if (Str(check, "context") is { } name)
                        required.Add(name);
                }

                var prReviews = Obj(root, "required_pull_request_reviews");
                reviews = Math.Max(reviews, (int)(Int64(prReviews, "required_approving_review_count") ?? 0));
                foreach (var app in Arr(Obj(prReviews, "bypass_pull_request_allowances"), "apps"))
                    bypassReviews |= appId is not null && Int64(app, "id") == appId;
            }
            else if (classic.Status == HttpStatusCode.Forbidden)
            {
                warnings.Add("Classic branch protection is not readable (the App needs Administration: read).");
            }
            else if (classic.Status != HttpStatusCode.NotFound)
            {
                throw Failure(classic, "Get branch protection");
            }
        }

        var rulesetIds = new SortedSet<long>();
        await foreach (var page in PagesAsync($"{RepoPath(owner, repo)}/rules/branches/{encodedBranch}?per_page=100", auth, "Get branch rules", ct)
            .ConfigureAwait(false))
        {
            foreach (var rule in page.EnumerateArray())
            {
                isProtected = true;
                if (Int64(rule, "ruleset_id") is { } rulesetId)
                    rulesetIds.Add(rulesetId);
                var parameters = Obj(rule, "parameters");
                switch (Str(rule, "type"))
                {
                    case "required_status_checks":
                        strict |= Bool(parameters, "strict_required_status_checks_policy") == true;
                        foreach (var check in Arr(parameters, "required_status_checks"))
                        {
                            if (Str(check, "context") is { } name)
                                required.Add(name);
                        }

                        break;
                    case "merge_queue":
                        mergeQueue = true;
                        break;
                    case "pull_request":
                        reviews = Math.Max(reviews, (int)(Int64(parameters, "required_approving_review_count") ?? 0));
                        break;
                }
            }
        }

        foreach (var rulesetId in rulesetIds.Take(50))
        {
            using var ruleset = await SendAsync(HttpMethod.Get, $"{RepoPath(owner, repo)}/rulesets/{rulesetId}", auth, null, ct).ConfigureAwait(false);
            if (ruleset.Status != HttpStatusCode.OK)
            {
                bypassUnknown = true;
                warnings.Add($"Ruleset {rulesetId} is not readable (HTTP {(int)ruleset.Status}); bypass cannot be ruled out.");
                continue;
            }

            var root = ruleset.Json().RootElement;
            if (Str(root, "enforcement") is { } enforcement && enforcement != "active")
                continue;
            var canBypass = Str(root, "current_user_can_bypass");
            if (canBypass is "always" or "pull_requests_only")
                bypass = true;
            foreach (var actor in Arr(root, "bypass_actors"))
            {
                if (Str(actor, "actor_type") == "Integration" && appId is not null && Int64(actor, "actor_id") == appId)
                    bypass = true;
            }
        }

        if (rulesetIds.Count > 50)
        {
            bypassUnknown = true;
            warnings.Add("More than 50 rulesets apply; bypass was not fully checked.");
        }

        var protection = new GitHubBranchProtection($"{owner}/{repo}", branch, isProtected, strict, mergeQueue, [.. required], reviews);
        return new GitHubBranchProtectionReport(protection, bypass, bypassReviews, bypassUnknown, [.. rulesetIds], warnings);
    }

    // ------------------------------------------------------------------ helpers

    /// <summary>Follows <c>rel="next"</c> links under the API base, at most <see cref="GitHubAppClientOptions.MaxPages"/> pages.</summary>
    private async IAsyncEnumerable<JsonElement> PagesAsync(
        string relative, Auth auth, string operation, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
    {
        string? next = relative;
        for (int page = 0; next is not null && page < _options.MaxPages; page++)
        {
            using var response = await SendAsync(HttpMethod.Get, next, auth, null, ct).ConfigureAwait(false);
            if (response.Status == HttpStatusCode.NotFound && page == 0)
                yield break;
            EnsureSuccess(response, operation);
            next = response.NextRelative;
            yield return response.Json().RootElement.Clone();
        }
    }

    private static string ValidateCheckName(string name)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > 255 || name.Any(char.IsControl))
            throw new ArgumentException("Check name must be 1-255 printable characters.", nameof(name));
        return name;
    }

    private static string Truncate(string value, int max)
    {
        if (value.Length <= max)
            return value;
        int end = char.IsHighSurrogate(value[max - 1]) ? max - 1 : max;
        return value[..end];
    }
}
