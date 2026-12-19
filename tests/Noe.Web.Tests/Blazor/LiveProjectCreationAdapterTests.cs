using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using NSubstitute;

namespace Noe.Web.Tests.Blazor;

public sealed class LiveProjectCreationAdapterTests : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-project-create-");
    private readonly ViewerContext _ownerA = new(new("usr-ada"), "Ada Lovelace", "ada", new("ws-alpha"), WorkspaceRole.Owner);
    private readonly ViewerContext _ownerB = new(new("usr-grace"), "Grace Hopper", "grace", new("ws-beta"), WorkspaceRole.Owner);
    private readonly ServiceProvider _provider;
    private readonly INoeRealtimeBroker _brokerMock = Substitute.For<INoeRealtimeBroker>();

    private string DatabasePath => Path.Combine(_dir.FullName, "live.db");
    private SqliteLiveWorkspaceStore Store => _provider.GetRequiredService<SqliteLiveWorkspaceStore>();
    private INoeWorkboardService Workboard => _provider.GetRequiredService<INoeWorkboardService>();
    private SqliteNoeProjectionReader Reader => _provider.GetRequiredService<SqliteNoeProjectionReader>();

    public LiveProjectCreationAdapterTests()
    {
        var services = new ServiceCollection();
        ConfigureServices(services);
        _provider = services.BuildServiceProvider();
        _ = Store;
    }

    private void ConfigureServices(IServiceCollection services)
    {
        services.AddLogging();
        services.AddNoeLiveProjections(DatabasePath);
        services.AddSingleton(_brokerMock);
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<WorkboardOrchestrationService>();
        services.AddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());
        services.AddScoped<INoeProjectCreationService, LiveProjectCreationAdapter>();
    }

    private LiveProjectCreationAdapter CreateAdapter(
        INoeWorkboardService? workboard = null,
        INoeRealtimeBroker? broker = null,
        bool omitBroker = false) =>
        new(Store, workboard ?? Workboard, omitBroker ? null : (broker ?? _brokerMock));

    private long CountRows(string sql, params (string Name, object Value)[] parameters)
    {
        using var conn = new SqliteConnection($"Data Source={DatabasePath};Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (name, value) in parameters)
            cmd.Parameters.AddWithValue(name, value);
        return Convert.ToInt64(cmd.ExecuteScalar());
    }

    private string? ScalarText(string sql, params (string Name, object Value)[] parameters)
    {
        using var conn = new SqliteConnection($"Data Source={DatabasePath};Pooling=False");
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (name, value) in parameters)
            cmd.Parameters.AddWithValue(name, value);
        return cmd.ExecuteScalar() as string;
    }

    public void Dispose()
    {
        _provider.Dispose();
        if (_dir.Exists)
            _dir.Delete(recursive: true);
    }

    [Fact]
    public async Task CreateProjectAsync_ZeroRepos_CreatesProjectWithSingleBotThreadAndPublishesEvent()
    {
        var adapter = CreateAdapter();
        var request = new NoeCreateProjectRequest("Zero Repo", "zero-repo", null, []);

        var created = await adapter.CreateProjectAsync(_ownerA, request);

        Assert.NotNull(created);
        Assert.Equal("zero-repo", created.Slug);
        Assert.Equal("Zero Repo", created.Name);
        Assert.Equal(LiveProjectCreationAdapter.DefaultAccentHex, created.AccentColor);
        Assert.Equal(ThreadStatus.Idle, created.Status);
        Assert.StartsWith("prj-", created.ProjectId.Value, StringComparison.Ordinal);
        Assert.StartsWith("thr-", created.BotThreadId.Value, StringComparison.Ordinal);
        Assert.True(created.Revision > 0);

        Assert.Equal(1L, CountRows("SELECT count(*) FROM app_projects WHERE project_id=$id", ("$id", created.ProjectId.Value)));
        Assert.Null(ScalarText("SELECT repo_path FROM app_projects WHERE project_id=$id", ("$id", created.ProjectId.Value)));
        Assert.Equal(1L, CountRows("SELECT count(*) FROM app_threads WHERE project_id=$id AND kind='Bot'", ("$id", created.ProjectId.Value)));
        Assert.Equal("Zero Repo · Bot", ScalarText("SELECT title FROM app_threads WHERE thread_id=$id", ("$id", created.BotThreadId.Value)));

        var workboard = await Workboard.GetWorkboardAsync(_ownerA, created.ProjectId);
        Assert.NotNull(workboard);
        Assert.Equal(created.BotThreadId, workboard.BotThreadId);
        Assert.Empty(workboard.Repositories);

        var sidebar = await Reader.GetSidebarAsync(_ownerA.WorkspaceId);
        var projected = Assert.Single(sidebar.Projects);
        Assert.Equal(created.ProjectId, projected.ProjectId);
        Assert.Equal(created.BotThreadId, projected.BotThreadId);
        Assert.Equal("zero-repo", projected.Slug);

        await _brokerMock.Received(1).PublishLocalAsync(
            Arg.Is<NoeRealtimeEvent>(e =>
                e.EventName == "project.created"
                && e.WorkspaceId == _ownerA.WorkspaceId
                && e.ProjectId == created.ProjectId
                && e.ThreadId == created.BotThreadId),
            Arg.Any<CancellationToken>());

        var published = _brokerMock.ReceivedCalls()
            .Single(c => c.GetMethodInfo().Name == nameof(INoeRealtimeBroker.PublishLocalAsync))
            .GetArguments()[0] as NoeRealtimeEvent;
        Assert.NotNull(published);
        using var payload = JsonDocument.Parse(published.PayloadJson);
        Assert.Equal(created.ProjectId.Value, payload.RootElement.GetProperty("projectId").GetString());
        Assert.Equal("zero-repo", payload.RootElement.GetProperty("projectSlug").GetString());
        Assert.Equal(created.BotThreadId.Value, payload.RootElement.GetProperty("botThreadId").GetString());
        Assert.Equal(0, payload.RootElement.GetProperty("repositoryCount").GetInt32());
        Assert.Equal("/p/zero-repo", payload.RootElement.GetProperty("redirectUrl").GetString());
    }

    [Fact]
    public async Task AppStateCreateProjectAsync_AttachesRepoOnceAndMaintainsSingleBotThread()
    {
        await using var scope = _provider.CreateAsyncScope();
        await using var state = new NoeAppState(scope.ServiceProvider);
        state.UseViewer(_ownerA);
        var request = new NoeCreateProjectRequest(
            "Single Repo App",
            "single-repo",
            "mint",
            [new NoeRepoDraft("Api", "/srv/git/api", "trunk")]);

        var created = await state.CreateProjectAsync(request);

        Assert.NotNull(created);
        Assert.Equal("#2ee59d", created.AccentColor);
        Assert.Equal(1L, CountRows("SELECT count(*) FROM app_threads WHERE project_id=$id AND kind='Bot'", ("$id", created.ProjectId.Value)));
        Assert.Equal("/srv/git/api", ScalarText("SELECT repo_path FROM app_projects WHERE project_id=$id", ("$id", created.ProjectId.Value)));

        var snapshot = await Workboard.GetWorkboardAsync(_ownerA, created.ProjectId);
        Assert.NotNull(snapshot);
        var repo = Assert.Single(snapshot.Repositories);
        Assert.Equal("api", repo.Alias);
        Assert.Equal("/srv/git/api", repo.LocalPath);
        Assert.Equal("trunk", repo.DefaultBranch);
        Assert.True(repo.IsPrimary);

        await _brokerMock.Received(1).PublishLocalAsync(
            Arg.Is<NoeRealtimeEvent>(e =>
                e.EventName == "project.created"
                && e.ProjectId == created.ProjectId
                && e.PayloadJson.Contains("\"repositoryCount\":1", StringComparison.Ordinal)),
            Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task CreateProjectAsync_ThreeRepos_MarksOnlyFirstPrimaryAndKeepsExactlyOneBotThread()
    {
        var adapter = CreateAdapter();
        var request = new NoeCreateProjectRequest(
            "Edge Platform",
            "edge-platform",
            "#22D3EE",
            [
                new NoeRepoDraft("api", "/srv/git/edge-api", "main"),
                new NoeRepoDraft("web", "/srv/git/edge-web", "develop"),
                new NoeRepoDraft("infra", "/srv/git/edge-infra", "")
            ]);

        var created = await adapter.CreateProjectAsync(_ownerA, request);

        Assert.NotNull(created);
        Assert.Equal("#22d3ee", created.AccentColor);
        Assert.Equal(1L, CountRows("SELECT count(*) FROM app_threads WHERE project_id=$id", ("$id", created.ProjectId.Value)));
        Assert.Equal(1L, CountRows("SELECT count(*) FROM app_threads WHERE project_id=$id AND kind='Bot'", ("$id", created.ProjectId.Value)));
        Assert.Equal("/srv/git/edge-api", ScalarText("SELECT repo_path FROM app_projects WHERE project_id=$id", ("$id", created.ProjectId.Value)));

        var snapshot = await Workboard.GetWorkboardAsync(_ownerA, created.ProjectId);
        Assert.NotNull(snapshot);
        Assert.Equal(3, snapshot.Repositories.Count);

        var primary = Assert.Single(snapshot.Repositories, r => r.IsPrimary);
        Assert.Equal("api", primary.Alias);
        Assert.Equal("/srv/git/edge-api", primary.LocalPath);
        Assert.Equal("main", primary.DefaultBranch);

        var web = Assert.Single(snapshot.Repositories, r => r.Alias == "web");
        Assert.False(web.IsPrimary);
        Assert.Equal("/srv/git/edge-web", web.LocalPath);
        Assert.Equal("develop", web.DefaultBranch);

        var infra = Assert.Single(snapshot.Repositories, r => r.Alias == "infra");
        Assert.False(infra.IsPrimary);
        Assert.Equal("/srv/git/edge-infra", infra.LocalPath);
        Assert.Equal("main", infra.DefaultBranch);

        await _brokerMock.Received(1).PublishLocalAsync(
            Arg.Is<NoeRealtimeEvent>(e =>
                e.EventName == "project.created"
                && e.ProjectId == created.ProjectId
                && e.PayloadJson.Contains("\"repositoryCount\":3", StringComparison.Ordinal)),
            Arg.Any<CancellationToken>());

        // Verify persistence survives a fresh container/store restart.
        var restartedServices = new ServiceCollection();
        ConfigureServices(restartedServices);
        using var restarted = restartedServices.BuildServiceProvider();
        var reopenedSnapshot = await restarted.GetRequiredService<INoeWorkboardService>()
            .GetWorkboardAsync(_ownerA, created.ProjectId);
        Assert.NotNull(reopenedSnapshot);
        Assert.Equal(created.BotThreadId, reopenedSnapshot.BotThreadId);
        Assert.Equal(3, reopenedSnapshot.Repositories.Count);
        Assert.Equal("api", Assert.Single(reopenedSnapshot.Repositories, r => r.IsPrimary).Alias);
    }

    [Fact]
    public async Task CreateProjectAsync_EnforcesWorkspaceIsolationAcrossStorageProjectionAndRealtimeBroker()
    {
        await using var realBroker = new NoeRealtimeBroker();
        var adapter = CreateAdapter(broker: realBroker);

        await using var subA = await realBroker.SubscribeAsync(new NoeRealtimeSubscriptionFilter(_ownerA.WorkspaceId, _ownerA.UserId));
        await using var subB = await realBroker.SubscribeAsync(new NoeRealtimeSubscriptionFilter(_ownerB.WorkspaceId, _ownerB.UserId));

        var projA = await adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
            "Shared Name A",
            "shared-slug",
            "cyan",
            [new NoeRepoDraft("api", "/srv/alpha/api")]));

        var projB = await adapter.CreateProjectAsync(_ownerB, new NoeCreateProjectRequest(
            "Shared Name B",
            "shared-slug",
            "orange",
            [new NoeRepoDraft("api", "/srv/beta/api"), new NoeRepoDraft("ui", "/srv/beta/ui")]));

        Assert.NotNull(projA);
        Assert.NotNull(projB);
        Assert.NotEqual(projA.ProjectId, projB.ProjectId);
        Assert.NotEqual(projA.BotThreadId, projB.BotThreadId);
        Assert.Equal("shared-slug", projA.Slug);
        Assert.Equal("shared-slug", projB.Slug);

        var sidebarA = await Reader.GetSidebarAsync(_ownerA.WorkspaceId);
        var sidebarB = await Reader.GetSidebarAsync(_ownerB.WorkspaceId);
        Assert.Equal(projA.ProjectId, Assert.Single(sidebarA.Projects).ProjectId);
        Assert.Equal(projB.ProjectId, Assert.Single(sidebarB.Projects).ProjectId);

        Assert.Null(await Workboard.GetWorkboardAsync(_ownerB, projA.ProjectId));
        Assert.Null(await Workboard.GetWorkboardAsync(_ownerA, projB.ProjectId));
        Assert.Single((await Workboard.GetWorkboardAsync(_ownerA, projA.ProjectId))!.Repositories);
        Assert.Equal(2, (await Workboard.GetWorkboardAsync(_ownerB, projB.ProjectId))!.Repositories.Count);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await using var enumA = subA.ReadAllAsync(cts.Token).GetAsyncEnumerator(cts.Token);
        await using var enumB = subB.ReadAllAsync(cts.Token).GetAsyncEnumerator(cts.Token);

        Assert.True(await enumA.MoveNextAsync());
        Assert.True(await enumB.MoveNextAsync());
        Assert.Equal("project.created", enumA.Current.EventName);
        Assert.Equal(_ownerA.WorkspaceId, enumA.Current.WorkspaceId);
        Assert.Equal(projA.ProjectId, enumA.Current.ProjectId);

        Assert.Equal("project.created", enumB.Current.EventName);
        Assert.Equal(_ownerB.WorkspaceId, enumB.Current.WorkspaceId);
        Assert.Equal(projB.ProjectId, enumB.Current.ProjectId);
    }

    [Fact]
    public async Task CreateProjectAsync_NormalizesAndDeduplicatesSlugsWithinWorkspace()
    {
        var adapter = CreateAdapter();

        var derived = await adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
            "  Edge   Platform 2.0!!  ",
            "   ",
            null,
            []));
        Assert.NotNull(derived);
        Assert.Equal("edge-platform-2-0", derived.Slug);

        var trimmed = await adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
            "Core API",
            "  Core-API  ",
            null,
            []));
        Assert.NotNull(trimmed);
        Assert.Equal("core-api", trimmed.Slug);

        // Exact duplicate and case-insensitive duplicate within the same workspace are rejected.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("Duplicate", "core-api", null, [])));

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("Duplicate Upper", "CORE-API", null, [])));

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("Edge Platform 2.0", "", null, [])));

        Assert.Equal(2L, CountRows("SELECT count(*) FROM app_projects WHERE workspace_id=$ws", ("$ws", _ownerA.WorkspaceId.Value)));
        Assert.Equal(2L, CountRows("SELECT count(*) FROM app_threads WHERE workspace_id=$ws AND kind='Bot'", ("$ws", _ownerA.WorkspaceId.Value)));
        await _brokerMock.Received(2).PublishLocalAsync(Arg.Any<NoeRealtimeEvent>(), Arg.Any<CancellationToken>());
    }

    [Theory]
    [InlineData("Valid Name", "-leading")]
    [InlineData("Valid Name", "trailing-")]
    [InlineData("Valid Name", "---")]
    [InlineData("Valid Name", "bad/slug")]
    [InlineData("Valid Name", "../escape")]
    [InlineData("Valid Name", "has space")]
    [InlineData("Valid Name", "bad_underscore")]
    [InlineData("Valid Name", "bad!bang")]
    [InlineData("Valid Name", "bad\0null")]
    [InlineData("!!!", "")]
    [InlineData("", "valid-slug")]
    [InlineData("   ", "valid-slug")]
    [InlineData("Bad\nName", "valid-slug")]
    public async Task CreateProjectAsync_RejectsInvalidNameOrSlugWithoutWritingRows(string name, string slug)
    {
        var adapter = CreateAdapter();

        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(name, slug, null, [])));

        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects"));
        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_threads"));
        await _brokerMock.DidNotReceive().PublishLocalAsync(Arg.Any<NoeRealtimeEvent>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task CreateProjectAsync_RejectsOverlongNameOrSlug()
    {
        var adapter = CreateAdapter();

        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(new string('a', 121), "ok", null, [])));

        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("Valid", new string('a', 81), null, [])));

        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects"));
    }

    [Theory]
    [InlineData("#7c5cff")]
    [InlineData("#5e3be0")]
    [InlineData("#8b5cf6")]
    [InlineData("#a855f7")]
    [InlineData("#9333ea")]
    [InlineData("#e879f9")]
    [InlineData("violet")]
    [InlineData("VIOLET")]
    [InlineData("--noe-accent-violet")]
    [InlineData("purple")]
    [InlineData("lavender")]
    [InlineData("#fff")]
    [InlineData("#zzzzzz")]
    [InlineData("red;background:url(x)")]
    public async Task CreateProjectAsync_RejectsVioletAndInvalidAccentsCleanly(string accent)
    {
        var adapter = CreateAdapter();

        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("Accent Check", "accent-check", accent, [])));

        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects"));
        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_threads"));
        await _brokerMock.DidNotReceive().PublishLocalAsync(Arg.Any<NoeRealtimeEvent>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task CreateProjectAsync_AcceptsAllApprovedNonVioletSwatches()
    {
        var adapter = CreateAdapter();

        for (var i = 0; i < OnboardingCatalog.AccentSwatches.Count; i++)
        {
            var swatch = OnboardingCatalog.AccentSwatches[i];
            var created = await adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
                $"Swatch {swatch.Label}",
                $"swatch-{swatch.Key}",
                swatch.Key,
                []));

            Assert.NotNull(created);
            Assert.Equal(swatch.Hex.ToLowerInvariant(), created.AccentColor);
            Assert.False(NoeUiFormat.IsBannedViolet(created.AccentColor.AsSpan(1)));
        }

        Assert.Equal(OnboardingCatalog.AccentSwatches.Count, CountRows("SELECT count(*) FROM app_projects"));
    }

    [Fact]
    public async Task CreateProjectAsync_RejectsInvalidOrDuplicateRepoDraftsBeforeWritingProject()
    {
        var adapter = CreateAdapter();

        // Duplicate repo aliases (case-insensitive)
        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
                "Dup Repos",
                "dup-repos",
                null,
                [new NoeRepoDraft("api", "/srv/a"), new NoeRepoDraft("API", "/srv/b")])));

        // Invalid alias
        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
                "Bad Alias",
                "bad-alias",
                null,
                [new NoeRepoDraft("-bad", "/srv/a")])));

        // Path traversal
        await Assert.ThrowsAsync<ArgumentException>(() =>
            adapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
                "Bad Path",
                "bad-path",
                null,
                [new NoeRepoDraft("api", "/srv/../etc")])));

        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects"));
        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_threads"));
    }

    [Fact]
    public async Task CreateProjectAsync_EnforcesRoleAndRollsBackOnAttachmentFailure()
    {
        var adapter = CreateAdapter();
        var viewer = _ownerA with { Role = WorkspaceRole.Viewer };
        var collaborator = _ownerA with { Role = WorkspaceRole.Collaborator };

        // Viewers cannot create projects at all.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            adapter.CreateProjectAsync(viewer, new NoeCreateProjectRequest("Blocked", "blocked", null, [])));
        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects"));

        // Collaborator can create a 0-repo project.
        var collabProject = await adapter.CreateProjectAsync(collaborator, new NoeCreateProjectRequest("Collab", "collab", null, []));
        Assert.NotNull(collabProject);

        // Collaborator attempting local repo attachment fails in LiveProjectRepoStore and rolls back the project cleanly.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            adapter.CreateProjectAsync(collaborator, new NoeCreateProjectRequest(
                "Collab Repo",
                "collab-repo",
                null,
                [new NoeRepoDraft("api", "/srv/api")])));

        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects WHERE slug='collab-repo'"));
        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_threads WHERE title='Collab Repo · Bot'"));

        // Mid-batch attach failure rolls back the project, bot thread, and already-attached repo.
        var flakyWorkboard = Substitute.For<INoeWorkboardService>();
        var callCount = 0;
        flakyWorkboard.AttachRepositoryAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<AttachProjectRepoRequest>(), Arg.Any<CancellationToken>())
            .Returns(ci =>
            {
                callCount++;
                var pid = ci.Arg<ProjectId>();
                var req = ci.Arg<AttachProjectRepoRequest>();
                if (callCount == 2)
                    throw new InvalidOperationException("Disk offline");
                return Task.FromResult(new ProjectRepoSummary("repo-1", pid, req.Alias, req.LocalPath, req.RemoteUrl, req.DefaultBranch, req.IsPrimary, DateTimeOffset.UtcNow));
            });

        var flakyAdapter = CreateAdapter(workboard: flakyWorkboard);
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            flakyAdapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest(
                "Partial Fail",
                "partial-fail",
                null,
                [new NoeRepoDraft("first", "/srv/first"), new NoeRepoDraft("second", "/srv/second")])));

        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_projects WHERE slug='partial-fail'"));
        Assert.Equal(0L, CountRows("SELECT count(*) FROM app_threads WHERE title='Partial Fail · Bot'"));
        await flakyWorkboard.Received(1).RemoveRepositoryAsync(_ownerA, Arg.Any<ProjectId>(), "repo-1", Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task CreateProjectAsync_WorksWithoutRealtimeBrokerAndSurvivesBrokerErrors()
    {
        var noBrokerAdapter = CreateAdapter(omitBroker: true);
        var created = await noBrokerAdapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("No Broker", "no-broker", null, []));
        Assert.NotNull(created);
        Assert.Equal("no-broker", created.Slug);

        var failingBroker = Substitute.For<INoeRealtimeBroker>();
        failingBroker.PublishLocalAsync(Arg.Any<NoeRealtimeEvent>(), Arg.Any<CancellationToken>())
            .Returns<ValueTask>(_ => ValueTask.FromException(new InvalidOperationException("Hub transient failure")));

        var resilientAdapter = CreateAdapter(broker: failingBroker);
        var resilient = await resilientAdapter.CreateProjectAsync(_ownerA, new NoeCreateProjectRequest("Resilient", "resilient", null, []));
        Assert.NotNull(resilient);
        Assert.Equal("resilient", resilient.Slug);
        Assert.Equal(1L, CountRows("SELECT count(*) FROM app_projects WHERE slug='resilient'"));
    }
}
