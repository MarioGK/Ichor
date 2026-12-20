using System.Collections.Concurrent;
using System.Net;
using System.Text;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

/// <summary>Review backend against a real live store and a scripted GitHub; component states through HtmlRenderer.</summary>
public sealed class ProjectReviewTests : IDisposable
{
    private const string Token = "github_pat_11AAAAAAA0123456789_abcdefghijklmnopqrstuvwxyz";
    private const string Sha = "0123456789abcdef0123456789abcdef01234567";

    private static readonly ViewerContext Owner = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Owner);
    private static readonly ViewerContext Collaborator = Owner with { Role = WorkspaceRole.Collaborator };
    private static readonly ViewerContext Reader = Owner with { Role = WorkspaceRole.Viewer };
    private static readonly ViewerContext Stranger = new(new("eve"), "Eve", "eve", new("other"), WorkspaceRole.Owner);
    private static readonly ProjectId Project = new("project");

    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-review-");
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly MemoryCredentials _credentials = new();
    private readonly ScriptedGitHub _github = new();
    private readonly LiveProjectReviewService _reviews;
    private readonly string _connection;

    public ProjectReviewTests()
    {
        _store = new SqliteLiveWorkspaceStore(Path.Combine(_dir.FullName, "live.db"));
        _reviews = new LiveProjectReviewService(_store, new LiveProjectRepoStore(_store), _credentials, new NoeReviewOptions(),
            handler: _github);
        _connection = new SqliteConnectionStringBuilder { DataSource = _store.DatabasePath, Pooling = false }.ToString();
        Sql($"""
            INSERT INTO app_projects VALUES('ws','project','demo','Demo','','#123456','active',1,1);
            INSERT INTO app_projects VALUES('other','foreign','other','Other','','#123456','active',1,1);
            INSERT INTO app_project_repos VALUES
                ('a','ws','project','api','{_dir.FullName}','https://github.com/acme/api.git','main',1,1),
                ('b','ws','project','web','{_dir.FullName}','git@gitlab.com:acme/web.git','main',0,2),
                ('c','ws','project','gone','{Path.Combine(_dir.FullName, "missing")}',NULL,'main',0,3),
                ('f','other','foreign','api','{_dir.FullName}','https://github.com/acme/secret.git','main',1,1);
            """);
    }

    public void Dispose() => _dir.Delete(true);

    // ------------------------------------------------------------------ remote parsing

    [Theory]
    [InlineData("https://github.com/acme/api.git", "acme", "api")]
    [InlineData("https://x-access-token:ghp_secret@github.com/acme/api", "acme", "api")]
    [InlineData("git@github.com:acme/api.git", "acme", "api")]
    [InlineData("ssh://git@github.com/acme/my.repo.git", "acme", "my.repo")]
    [InlineData("HTTPS://GitHub.com/Acme/Api/", "Acme", "Api")]
    public void ParsesGitHubRemotes(string remote, string owner, string name)
    {
        Assert.True(NoeGitHubRemote.TryParse(remote, "github.com", out var o, out var n));
        Assert.Equal((owner, name), (o, n));
    }

    [Theory]
    [InlineData("git@gitlab.com:acme/api.git")]
    [InlineData("https://github.com.evil.example/acme/api")]
    [InlineData("https://github.com/acme/api/tree/main")]
    [InlineData("https://github.com/../api")]
    [InlineData("/srv/repos/api")]
    [InlineData("")]
    public void RejectsOtherRemotes(string remote) => Assert.False(NoeGitHubRemote.TryParse(remote, "github.com", out _, out _));

    // ------------------------------------------------------------------ scoping and unconfigured states

    [Fact]
    public async Task OverviewListsOnlyViewerWorkspaceRepositoriesAndTheirProblems()
    {
        var overview = await _reviews.GetOverviewAsync(Reader, Project);
        Assert.NotNull(overview);
        Assert.Equal(
            [("api", (string?)"acme/api", NoeReviewRepoProblem.None), ("web", (string?)null, NoeReviewRepoProblem.NotGitHub), ("gone", (string?)null, NoeReviewRepoProblem.NoRemote)],
            overview.Repositories.Select(static r => (r.Alias, r.FullName, r.Problem)));
        Assert.Equal("https://github.com/acme/api", overview.Repositories[0].WebUrl);
        Assert.False(overview.CredentialConfigured);
        Assert.False(overview.CanManageCredential);
        Assert.True((await _reviews.GetOverviewAsync(Owner, Project))!.CanManageCredential);

        // Another workspace's project is invisible, even to an owner of that other workspace using this project's id.
        Assert.Null(await _reviews.GetOverviewAsync(Owner, new ProjectId("foreign")));
        Assert.Null(await _reviews.GetOverviewAsync(Stranger, Project));
        var foreign = await _reviews.ListPullRequestsAsync(Stranger, Project, "api", NoeReviewStateFilter.Open);
        Assert.Equal("unknown_repo", foreign.Error?.Code);
        Assert.Empty(_github.Requests);
    }

    [Fact]
    public async Task WithoutTokenNothingIsSentAndTheErrorSaysWhatToDo()
    {
        var owner = await _reviews.ListPullRequestsAsync(Owner, Project, "api", NoeReviewStateFilter.Open);
        Assert.Equal("no_credential", owner.Error?.Code);
        Assert.Contains("below", owner.Error!.Hint);
        var reader = await _reviews.ListPullRequestsAsync(Reader, Project, "api", NoeReviewStateFilter.Open);
        Assert.Contains("owner", reader.Error!.Hint);

        var notGitHub = await _reviews.ListIssuesAsync(Owner, Project, "web", NoeReviewStateFilter.Open);
        Assert.Equal("not_github", notGitHub.Error?.Code);
        Assert.Equal("unknown_repo", (await _reviews.ListIssuesAsync(Owner, Project, "nope", NoeReviewStateFilter.Open)).Error?.Code);
        Assert.Empty(_github.Requests);
    }

    [Fact]
    public async Task UnavailableVaultIsReported()
    {
        _credentials.Available = false;
        var overview = await _reviews.GetOverviewAsync(Owner, Project);
        Assert.False(overview!.CredentialStoreAvailable);
        Assert.Equal("credential_unavailable", (await _reviews.ListPullRequestsAsync(Owner, Project, "api", NoeReviewStateFilter.Open)).Error?.Code);
        Assert.Equal("credential_unavailable", (await _reviews.SaveCredentialAsync(Owner, Project, Token)).Code);
    }

    // ------------------------------------------------------------------ credential management (local only)

    [Fact]
    public async Task OnlyOwnersStoreTheProjectTokenAndItIsAudited()
    {
        Assert.Equal("forbidden", (await _reviews.SaveCredentialAsync(Collaborator, Project, Token)).Code);
        Assert.Equal("forbidden", (await _reviews.SaveCredentialAsync(Reader, Project, Token)).Code);
        Assert.Equal("unknown_project", (await _reviews.SaveCredentialAsync(Owner, new ProjectId("foreign"), Token)).Code);
        Assert.Equal("invalid_token", (await _reviews.SaveCredentialAsync(Owner, Project, "hunter2")).Code);
        Assert.Empty(_credentials.Tokens);

        var saved = await _reviews.SaveCredentialAsync(Owner, Project, "  " + Token + "\n");
        Assert.True(saved.Ok, saved.Message);
        Assert.Equal(Token, _credentials.Tokens[("ws", "project")]);
        Assert.True((await _reviews.GetOverviewAsync(Reader, Project))!.CredentialConfigured);
        Assert.Equal(1L, Sql("SELECT count(*) FROM app_audit_log WHERE action='review.credential.saved' AND target='project' AND detail='ok'"));
        // The token never reaches the audit log.
        Assert.Equal(0L, Sql($"SELECT count(*) FROM app_audit_log WHERE detail LIKE '%{Token[..15]}%' OR target LIKE '%{Token[..15]}%'"));

        Assert.Equal("forbidden", (await _reviews.RemoveCredentialAsync(Collaborator, Project)).Code);
        Assert.True((await _reviews.RemoveCredentialAsync(Owner, Project)).Ok);
        Assert.Empty(_credentials.Tokens);
        Assert.Empty(_github.Requests);
    }

    [Fact]
    public async Task VaultStoreKeepsOneTokenPerProjectAndRefusesOtherWorkspaces()
    {
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        var vault = new VaultService(new VaultKeyRing(VaultKeyMaterial.Generate(), TimeProvider.System), policy: policy);
        var store = new VaultReviewCredentialStore(_store, vault);
        var ws = new WorkspaceId("ws");

        Assert.True(store.IsAvailable);
        Assert.False(await store.HasAsync(ws, Project));
        Assert.True(await store.WriteAsync(ws, Project, Token));
        Assert.True(await store.WriteAsync(ws, Project, Token + "2"));
        Assert.Equal(Token + "2", await store.ReadAsync(ws, Project));

        // The same project id asked for from another workspace, or another workspace's project, is never served.
        Assert.Null(await store.ReadAsync(new WorkspaceId("other"), Project));
        Assert.False(await store.WriteAsync(ws, new ProjectId("foreign"), Token));
        Assert.False(await store.WriteAsync(new WorkspaceId("other"), Project, Token));

        var listed = await vault.ListAsync(new Principal(PrincipalKind.System), SecretScope.Project, "project", CancellationToken.None);
        Assert.Equal([VaultReviewCredentialStore.SecretName], listed.Value.Select(static m => m.Name));

        Assert.True(await store.DeleteAsync(ws, Project));
        Assert.False(await store.HasAsync(ws, Project));
        Assert.Null(await store.ReadAsync(ws, Project));
        Assert.False(new VaultReviewCredentialStore(_store).IsAvailable);
    }

    // ------------------------------------------------------------------ reads

    [Fact]
    public async Task GitHubCliReadsOnlyAttachedRepositoriesWithTheWorkspaceSession()
    {
        var cli = Substitute.For<INoeReviewGitHubCli>();
        cli.IsAvailable.Returns(true);
        const string path = "repos/acme/api/pulls?state=open&sort=updated&direction=desc&per_page=50";
        cli.HasAsync(Owner.WorkspaceId, Arg.Any<CancellationToken>()).Returns(true);
        cli.GetAsync(Owner.WorkspaceId, "github.com", path, Arg.Any<CancellationToken>())
            .Returns(new NoeGitHubCliResponse(HttpStatusCode.OK, "[]"u8.ToArray()));
        var service = new LiveProjectReviewService(_store, new LiveProjectRepoStore(_store), _credentials,
            handler: _github, githubCli: cli);

        var overview = await service.GetOverviewAsync(Owner, Project);
        Assert.NotNull(overview);
        Assert.True(overview.GitHubCli);
        Assert.True(overview.CredentialConfigured);

        var result = await service.ListPullRequestsAsync(Reader, Project, "api", NoeReviewStateFilter.Open);
        Assert.True(result.Ok, result.Error?.Message);
        var foreign = await service.ListPullRequestsAsync(Stranger, Project, "api", NoeReviewStateFilter.Open);
        Assert.Equal("unknown_repo", foreign.Error?.Code);
        cli.HasAsync(Owner.WorkspaceId, Arg.Any<CancellationToken>()).Returns(false);
        _credentials.Tokens[("ws", "project")] = Token;
        var disconnected = await service.ListPullRequestsAsync(Reader, Project, "api", NoeReviewStateFilter.Open);
        Assert.Equal("no_credential", disconnected.Error?.Code);
        await cli.Received(1).GetAsync(Arg.Any<WorkspaceId>(), Arg.Any<string>(), Arg.Any<string>(), Arg.Any<CancellationToken>());
        Assert.Empty(_github.Requests);
    }

    [Fact]
    public async Task ListsPullRequestsWithTheProjectTokenUsingOnlyGets()
    {
        _credentials.Tokens[("ws", "project")] = Token;
        _github.On("/repos/acme/api/pulls", """
            [{"number":7,"title":"Add login","html_url":"https://github.com/acme/api/pull/7","state":"open","draft":true,
              "user":{"login":"ada"},"head":{"ref":"feat/login","sha":"0123456789abcdef0123456789abcdef01234567"},"base":{"ref":"main"},
              "labels":[{"name":"auth"}],"requested_reviewers":[{"login":"bob"}],"requested_teams":[{"slug":"core"}],
              "created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-18T00:00:00Z"},
             {"number":6,"title":"Old","html_url":"javascript:alert(1)","state":"closed","merged_at":"2026-12-02T00:00:00Z",
              "user":{"login":"bob"},"head":{"ref":"x","sha":""},"base":{"ref":"main"},"labels":[],
              "created_at":"2026-11-01T00:00:00Z","updated_at":"2026-12-02T00:00:00Z"}]
            """);

        var result = await _reviews.ListPullRequestsAsync(Reader, Project, "api", NoeReviewStateFilter.All);
        Assert.True(result.Ok, result.Error?.Message);
        var request = Assert.Single(_github.Requests);
        Assert.Equal(HttpMethod.Get, request.Method);
        Assert.Equal("Bearer " + Token, request.Authorization);
        Assert.Equal("https://api.github.com/repos/acme/api/pulls?state=all&sort=updated&direction=desc&per_page=50", request.Uri);

        var first = result.Value[0];
        Assert.Equal((7, "Add login", "open", true, "feat/login", "main", "ada"), (first.Number, first.Title, first.State, first.Draft, first.HeadRef, first.BaseRef, first.Author));
        Assert.Equal(["auth"], first.Labels);
        Assert.Equal(["bob", "@core"], first.RequestedReviewers);
        Assert.Equal("merged", result.Value[1].State);
        // An unsafe link from the API is replaced by the canonical GitHub URL.
        Assert.Equal("https://github.com/acme/api/pull/6", result.Value[1].Url);

        // Cached until refreshed.
        var again = await _reviews.ListPullRequestsAsync(Reader, Project, "api", NoeReviewStateFilter.All);
        Assert.True(again.FromCache);
        Assert.Single(_github.Requests);
        await _reviews.ListPullRequestsAsync(Reader, Project, "api", NoeReviewStateFilter.All, refresh: true);
        Assert.Equal(2, _github.Requests.Count);
        Assert.All(_github.Requests, static r => Assert.Equal(HttpMethod.Get, r.Method));
    }

    [Fact]
    public async Task PullRequestDetailCombinesChecksStatusesReviewsAndFiles()
    {
        _credentials.Tokens[("ws", "project")] = Token;
        _github.On("/repos/acme/api/pulls/7", $$"""
            {"number":7,"title":"Add login","html_url":"https://github.com/acme/api/pull/7","state":"open","draft":false,
             "user":{"login":"ada"},"head":{"ref":"feat/login","sha":"{{Sha}}"},"base":{"ref":"main"},"labels":[],
             "body":"Adds login.","mergeable":true,"mergeable_state":"unstable","additions":10,"deletions":2,"changed_files":3,"commits":2,
             "created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-18T00:00:00Z"}
            """);
        _github.On("/repos/acme/api/pulls/7/reviews", """
            [{"user":{"login":"bob"},"state":"CHANGES_REQUESTED","submitted_at":"2026-12-10T00:00:00Z","html_url":"https://github.com/acme/api/pull/7#r1"},
             {"user":{"login":"bob"},"state":"COMMENTED","submitted_at":"2026-12-11T00:00:00Z"},
             {"user":{"login":"bob"},"state":"APPROVED","submitted_at":"2026-12-12T00:00:00Z"},
             {"user":{"login":"cy"},"state":"COMMENTED","submitted_at":"2026-12-09T00:00:00Z"}]
            """);
        _github.On("/repos/acme/api/pulls/7/files", """
            [{"filename":"src/Login.cs","status":"added","additions":8,"deletions":0},
             {"filename":"src/New.cs","previous_filename":"src/Old.cs","status":"renamed","additions":2,"deletions":2}]
            """);
        _github.On($"/repos/acme/api/commits/{Sha}/check-runs", """
            {"check_runs":[{"name":"build","status":"completed","conclusion":"success","details_url":"https://ci.example.com/run/1"},
                           {"name":"test","status":"completed","conclusion":"failure","html_url":"https://github.com/acme/api/runs/2"},
                           {"name":"lint","status":"in_progress","conclusion":null,"details_url":"http://insecure.example/x"}]}
            """);
        _github.On($"/repos/acme/api/commits/{Sha}/status", """
            {"state":"pending","statuses":[{"context":"deploy/preview","state":"pending","target_url":"https://preview.example.com"}]}
            """);

        var result = await _reviews.GetPullRequestAsync(Reader, Project, "api", 7);
        Assert.True(result.Ok, result.Error?.Message);
        var d = result.Value;
        Assert.Equal((10, 2, 3, 2, true, "unstable"), (d.Additions, d.Deletions, d.ChangedFiles, d.Commits, d.Mergeable, d.MergeableState));
        Assert.Equal(NoeReviewCheckOutcome.Failed, d.Rollup);
        Assert.Equal("test", d.Checks[0].Name);
        Assert.Equal(
            [("test", NoeReviewCheckOutcome.Failed), ("deploy/preview", NoeReviewCheckOutcome.Pending), ("lint", NoeReviewCheckOutcome.Pending), ("build", NoeReviewCheckOutcome.Passed)],
            d.Checks.Select(static c => (c.Name, c.Outcome)));
        Assert.Equal("https://ci.example.com/run/1", d.Checks.Single(static c => c.Name == "build").Url);
        Assert.Null(d.Checks.Single(static c => c.Name == "lint").Url);
        Assert.False(d.ChecksUnavailable);
        // Latest decisive review per reviewer; a reviewer with only comments keeps the comment.
        Assert.Equal([("bob", "APPROVED"), ("cy", "COMMENTED")], d.Reviews.Select(static r => (r.Author, r.State)));
        Assert.Equal(["src/Login.cs", "src/New.cs"], d.Files.Select(static f => f.Path));
        Assert.Equal("src/Old.cs", d.Files[1].PreviousPath);
        Assert.True(d.FilesTruncated);
        Assert.All(_github.Requests, static r => Assert.Equal(HttpMethod.Get, r.Method));
    }

    [Fact]
    public async Task ChecksTheTokenCannotReadAreMarkedUnavailable()
    {
        _credentials.Tokens[("ws", "project")] = Token;
        _github.On("/repos/acme/api/pulls/7", $$"""{"number":7,"title":"t","state":"open","head":{"ref":"a","sha":"{{Sha}}"},"base":{"ref":"main"},"changed_files":0}""");
        _github.On("/repos/acme/api/pulls/7/reviews", "[]");
        _github.On("/repos/acme/api/pulls/7/files", "[]");
        _github.On($"/repos/acme/api/commits/{Sha}/check-runs", """{"message":"Resource not accessible by personal access token"}""", HttpStatusCode.Forbidden);
        _github.On($"/repos/acme/api/commits/{Sha}/status", """{"statuses":[]}""");

        var result = await _reviews.GetPullRequestAsync(Owner, Project, "api", 7);
        Assert.True(result.Ok, result.Error?.Message);
        Assert.True(result.Value.ChecksUnavailable);
        Assert.Equal(NoeReviewCheckOutcome.None, result.Value.Rollup);
        Assert.Equal("invalid", (await _reviews.GetPullRequestAsync(Owner, Project, "api", 0)).Error?.Code);
    }

    [Fact]
    public async Task IssuesExcludePullRequests()
    {
        _credentials.Tokens[("ws", "project")] = Token;
        _github.On("/repos/acme/api/issues", """
            [{"number":3,"title":"Crash on start","html_url":"https://github.com/acme/api/issues/3","state":"open","user":{"login":"cy"},
              "labels":[{"name":"bug"}],"assignees":[{"login":"ada"}],"comments":4,"created_at":"2026-12-01T00:00:00Z","updated_at":"2026-12-03T00:00:00Z"},
             {"number":7,"title":"Add login","html_url":"https://github.com/acme/api/pull/7","state":"open","pull_request":{"url":"x"}}]
            """);
        var result = await _reviews.ListIssuesAsync(Reader, Project, "api", NoeReviewStateFilter.Open);
        var issue = Assert.Single(result.Value!);
        Assert.Equal((3, "Crash on start", "cy", 4), (issue.Number, issue.Title, issue.Author, issue.Comments));
        Assert.Equal(["bug"], issue.Labels);
        Assert.Equal(["ada"], issue.Assignees);
        Assert.Contains("state=open", _github.Requests[0].Uri);
    }

    [Theory]
    [InlineData(HttpStatusCode.Unauthorized, false, "bad_credential")]
    [InlineData(HttpStatusCode.Forbidden, false, "no_access")]
    [InlineData(HttpStatusCode.Forbidden, true, "rate_limited")]
    [InlineData(HttpStatusCode.TooManyRequests, false, "rate_limited")]
    [InlineData(HttpStatusCode.NotFound, false, "not_found")]
    [InlineData(HttpStatusCode.InternalServerError, false, "github_unavailable")]
    [InlineData(HttpStatusCode.Found, false, "github_unavailable")]
    public async Task GitHubFailuresMapToActionableErrors(HttpStatusCode status, bool exhausted, string code)
    {
        _credentials.Tokens[("ws", "project")] = Token;
        _github.On("/repos/acme/api/pulls", """{"message":"nope"}""", status, exhausted);
        var result = await _reviews.ListPullRequestsAsync(Owner, Project, "api", NoeReviewStateFilter.Open);
        Assert.Equal(code, result.Error?.Code);
        Assert.False(string.IsNullOrWhiteSpace(result.Error!.Hint));
        // A redirect is never followed, so the token is never replayed elsewhere.
        Assert.Single(_github.Requests);
        if (exhausted) Assert.NotNull(result.Error.RetryAt);
    }

    [Fact]
    public async Task ChangingTheTokenDropsCachedAnswers()
    {
        _credentials.Tokens[("ws", "project")] = Token;
        _github.On("/repos/acme/api/issues", "[]");
        await _reviews.ListIssuesAsync(Owner, Project, "api", NoeReviewStateFilter.Open);
        Assert.True((await _reviews.SaveCredentialAsync(Owner, Project, "ghp_" + new string('b', 36))).Ok);
        await _reviews.ListIssuesAsync(Owner, Project, "api", NoeReviewStateFilter.Open);
        Assert.Equal(2, _github.Requests.Count);
        Assert.Equal("Bearer ghp_" + new string('b', 36), _github.Requests[1].Authorization);
    }

    // ------------------------------------------------------------------ component

    [Fact]
    public async Task ComponentExplainsSignedOutAndUnavailableStates()
    {
        var signedOut = await RenderAsync(viewer: null, review: Substitute.For<INoeProjectReviewService>());
        Assert.Contains("data-noe-review-state=\"signed-out\"", signedOut);

        var unavailable = await RenderAsync(viewer: SeededOwner, review: null);
        Assert.Contains("data-noe-review-state=\"unavailable\"", unavailable);
    }

    [Fact]
    public async Task ComponentExplainsWhenWorkspaceGitHubCliIsUnavailable()
    {
        var review = Overview(configured: false, canManage: true);
        var html = await RenderAsync(SeededOwner, review);
        Assert.Contains("data-noe-review-project", html);
        Assert.Contains("GitHub CLI", html);
        Assert.DoesNotContain("data-noe-review-token", html);
        Assert.DoesNotContain("personal-access-tokens", html);
        Assert.Contains("acme/api", html);
        Assert.DoesNotContain("data-noe-review-pulls", html);
    }

    [Fact]
    public async Task ComponentShowsRepositoryProblemsAndEmptyLists()
    {
        var none = Substitute.For<INoeProjectReviewService>();
        none.GetOverviewAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ci => new NoeReviewOverview(ci.ArgAt<ProjectId>(1), [], false, true, true, "github.com"));
        Assert.Contains("data-noe-review-state=\"no-repos\"", await RenderAsync(SeededOwner, none));

        var gitlab = Substitute.For<INoeProjectReviewService>();
        gitlab.GetOverviewAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ci => new NoeReviewOverview(ci.ArgAt<ProjectId>(1),
                [new NoeReviewRepository("web", true, null, null, null, NoeReviewRepoProblem.NotGitHub)], false, true, true, "github.com"));
        Assert.Contains("data-noe-review-state=\"not-github\"", await RenderAsync(SeededOwner, gitlab));

        var empty = Overview(configured: true, canManage: true);
        empty.ListPullRequestsAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), "api", NoeReviewStateFilter.Open, Arg.Any<bool>(), Arg.Any<CancellationToken>())
            .Returns(NoeReviewResult<IReadOnlyList<NoeReviewPullRequest>>.Success([], DateTimeOffset.UtcNow));
        var html = await RenderAsync(SeededOwner, empty);
        Assert.Contains("data-noe-review-state=\"connected\"", html);
        Assert.Contains("data-noe-review-empty=\"pulls\"", html);
        Assert.Contains("https://github.com/acme/api/pulls", html);
    }

    [Fact]
    public async Task ComponentListsPullRequestsWithLinksAndErrorsWithHints()
    {
        var review = Overview(configured: true, canManage: true);
        review.ListPullRequestsAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), "api", NoeReviewStateFilter.Open, Arg.Any<bool>(), Arg.Any<CancellationToken>())
            .Returns(NoeReviewResult<IReadOnlyList<NoeReviewPullRequest>>.Success(
                [new NoeReviewPullRequest(7, "Add login", "https://github.com/acme/api/pull/7", "ada", "open", true, "feat/login", "main", Sha,
                    ["auth"], [], DateTimeOffset.UtcNow.AddHours(-2), DateTimeOffset.UtcNow.AddHours(-1))], DateTimeOffset.UtcNow));
        var html = await RenderAsync(SeededOwner, review);
        Assert.Contains("data-noe-review-pr=\"7\"", html);
        Assert.Contains("Add login", html);
        Assert.Contains("href=\"https://github.com/acme/api/pull/7\"", html);
        Assert.Contains("rel=\"noopener noreferrer\"", html);
        Assert.Contains("feat/login → main", html);
        // Draft pull requests lead with the draft icon; the row ends with a disclosure chevron.
        Assert.Matches(@"data-state=""draft""[^>]*>\s*<svg[^>]*data-icon=""git-pull-request-draft""", html);
        Assert.Matches(@"aria-expanded=""false""[\s\S]*?data-icon=""chevron-right""", html);

        var failing = Overview(configured: true, canManage: true);
        failing.ListPullRequestsAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), "api", NoeReviewStateFilter.Open, Arg.Any<bool>(), Arg.Any<CancellationToken>())
            .Returns(NoeReviewResult<IReadOnlyList<NoeReviewPullRequest>>.Fail(new("bad_credential", "GitHub rejected this project's token.", "Replace the token below.")));
        var error = await RenderAsync(SeededOwner, failing);
        Assert.Contains("data-noe-review-error=\"bad_credential\"", error);
        Assert.Contains("Replace the token below.", error);
        Assert.Matches(@"data-noe-review-error=""bad_credential""[\s\S]*?data-icon=""circle-alert""", error);
    }

    [Theory]
    [InlineData(NoeReviewCheckOutcome.Passed, "circle-check")]
    [InlineData(NoeReviewCheckOutcome.Failed, "circle-x")]
    [InlineData(NoeReviewCheckOutcome.Pending, "loader-circle")]
    [InlineData(NoeReviewCheckOutcome.None, "circle-dashed")]
    public void CheckOutcomes_MapToStatusIcons(NoeReviewCheckOutcome outcome, string icon)
    {
        Assert.Equal(icon, DevtoolsIcons.ForOutcome(outcome));
        Assert.Equal(outcome == NoeReviewCheckOutcome.Pending, DevtoolsIcons.Spins(outcome));
    }

    [Theory]
    [InlineData("open", false, "git-pull-request")]
    [InlineData("open", true, "git-pull-request-draft")]
    [InlineData("merged", false, "git-merge")]
    [InlineData("closed", false, "git-pull-request-closed")]
    public void PullStates_MapToPullRequestIcons(string state, bool draft, string icon) =>
        Assert.Equal(icon, DevtoolsIcons.ForPull(state, draft));

    // ------------------------------------------------------------------ helpers

    private static readonly ViewerContext SeededOwner = new(SeededIds.UserMario, "Mario", "mario", SeededIds.Workspace, WorkspaceRole.Owner);

    private static INoeProjectReviewService Overview(bool configured, bool canManage)
    {
        var review = Substitute.For<INoeProjectReviewService>();
        review.GetOverviewAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ci => new NoeReviewOverview(ci.ArgAt<ProjectId>(1),
                [new NoeReviewRepository("api", true, "acme", "api", "https://github.com/acme/api", NoeReviewRepoProblem.None)],
                configured, true, canManage, "github.com"));
        return review;
    }

    private static async Task<string> RenderAsync(ViewerContext? viewer, INoeProjectReviewService? review)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(viewer));
        services.AddSingleton<NavigationManager>(new TestNavigationManager("/settings/reviews"));
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        if (review is not null) services.AddSingleton(review);
        await using var provider = services.BuildServiceProvider();
        await using var renderer = new HtmlRenderer(provider, provider.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
            (await renderer.RenderComponentAsync<ProjectReview>(ParameterView.Empty)).ToHtmlString());
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection(_connection);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    private sealed class FixedViewer(ViewerContext? viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult(viewer);
    }

    private sealed class TestNavigationManager : NavigationManager
    {
        public TestNavigationManager(string relative) => Initialize("http://localhost/", "http://localhost/" + relative.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options) => Uri = ToAbsoluteUri(uri).ToString();
    }

    private sealed class MemoryCredentials : INoeReviewCredentialStore
    {
        public ConcurrentDictionary<(string, string), string> Tokens { get; } = new();

        public bool Available { get; set; } = true;

        public bool IsAvailable => Available;

        public Task<bool> HasAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default) =>
            Task.FromResult(Tokens.ContainsKey((workspace.Value, project.Value)));

        public Task<string?> ReadAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default) =>
            Task.FromResult(Tokens.TryGetValue((workspace.Value, project.Value), out var token) ? token : null);

        public Task<bool> WriteAsync(WorkspaceId workspace, ProjectId project, string token, CancellationToken ct = default)
        {
            Tokens[(workspace.Value, project.Value)] = token;
            return Task.FromResult(true);
        }

        public Task<bool> DeleteAsync(WorkspaceId workspace, ProjectId project, CancellationToken ct = default) =>
            Task.FromResult(Tokens.TryRemove((workspace.Value, project.Value), out _));
    }

    private sealed record Seen(HttpMethod Method, string Uri, string? Authorization);

    /// <summary>Answers by request path; anything unscripted is a 404.</summary>
    private sealed class ScriptedGitHub : HttpMessageHandler
    {
        private readonly Dictionary<string, (string Body, HttpStatusCode Status, bool Exhausted)> _routes = new(StringComparer.Ordinal);

        public List<Seen> Requests { get; } = [];

        public void On(string path, string body, HttpStatusCode status = HttpStatusCode.OK, bool exhausted = false) =>
            _routes[path] = (body, status, exhausted);

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            lock (Requests)
                Requests.Add(new Seen(request.Method, request.RequestUri!.AbsoluteUri, request.Headers.Authorization?.ToString()));
            var (body, status, exhausted) = _routes.TryGetValue(request.RequestUri!.AbsolutePath, out var route)
                ? route
                : ("""{"message":"Not Found"}""", HttpStatusCode.NotFound, false);
            var response = new HttpResponseMessage(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };
            if (exhausted)
            {
                response.Headers.TryAddWithoutValidation("x-ratelimit-remaining", "0");
                response.Headers.TryAddWithoutValidation("x-ratelimit-reset", "1893456000");
            }
            if (status == HttpStatusCode.Found)
                response.Headers.Location = new Uri("https://evil.example/steal");
            return Task.FromResult(response);
        }
    }
}
