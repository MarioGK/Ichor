using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class WorkboardAndMultiRepoTests : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("workboard-");
    private readonly ViewerContext _viewer = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Owner);
    private readonly ProjectId _project = new("project");
    private readonly ThreadId _bot = new("bot");
    private readonly ServiceProvider _provider;
    private readonly INoeLiveChatDispatcher _dispatcher = Substitute.For<INoeLiveChatDispatcher>();
    private readonly INoeRealtimeBroker _broker = Substitute.For<INoeRealtimeBroker>();
    private string PathName => Path.Combine(_dir.FullName, "live.db");
    private WorkboardOrchestrationService Service => _provider.GetRequiredService<WorkboardOrchestrationService>();

    public WorkboardAndMultiRepoTests()
    {
        _dispatcher.IsConfigured.Returns(true);
        _dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));
        var services = new ServiceCollection();
        Configure(services);
        _provider = services.BuildServiceProvider();
        _provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        Sql("""
            INSERT INTO app_projects VALUES('ws','project','solar','Solar','/solar','#123456','active',1,1),
                                           ('ws','other','other','Other',NULL,'#123456','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('bot','ws','project','bot','Solar Bot','Bot','Idle',1,1),
                  ('other-bot','ws','other','other-bot','Other Bot','Bot','Idle',1,1);
            """);
    }

    private void Configure(IServiceCollection services)
    {
        services.AddLogging();
        services.AddNoeLiveProjections(PathName);
        services.AddSingleton(_dispatcher);
        services.AddSingleton(_broker);
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<WorkboardOrchestrationService>();
        services.AddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection($"Data Source={PathName};Pooling=False");
        db.Open();
        using var command = db.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    public void Dispose()
    {
        _provider.Dispose();
        _dir.Delete(true);
    }

    [Fact]
    public async Task BackfillPromotionAndLastDetachSurviveRestart()
    {
        var repo = Assert.Single((await Service.GetWorkboardAsync(_viewer, _project))!.Repositories);
        Assert.Equal("primary", repo.Alias);
        Assert.True(repo.IsPrimary);
        var api = await Service.AttachRepositoryAsync(_viewer, _project, new("api", "/api", "origin", "trunk", true));
        Assert.True(api.IsPrimary);
        Assert.Equal("/api", Sql("SELECT repo_path FROM app_projects WHERE project_id='project'"));
        Assert.False(await Service.RemoveRepositoryAsync(_viewer, new("other"), api.RepoId));
        Assert.True(await Service.RemoveRepositoryAsync(_viewer, _project, api.RepoId));
        Assert.True(Assert.Single((await Service.GetWorkboardAsync(_viewer, _project))!.Repositories).IsPrimary);
        Assert.True(await Service.RemoveRepositoryAsync(_viewer, _project, repo.RepoId));
        var services = new ServiceCollection();
        Configure(services);
        using var restarted = services.BuildServiceProvider();
        var snapshot = await restarted.GetRequiredService<INoeWorkboardService>().GetWorkboardAsync(_viewer, _project);
        Assert.Empty(snapshot!.Repositories);
        Assert.True((await Service.AttachRepositoryAsync(_viewer, _project, new("api", "/api"))).IsPrimary);
    }

    [Theory]
    [InlineData("API", "/api")]
    [InlineData("-bad", "/api")]
    [InlineData("primary", "/dup")]
    [InlineData("api", "/bad/../path")]
    [InlineData("api", "/bad\0path")]
    public async Task InvalidOrDuplicateRepositoryCannotDisplacePrimary(string alias, string path)
    {
        var error = await Record.ExceptionAsync(() => Service.AttachRepositoryAsync(_viewer, _project, new(alias, path, IsPrimary: true)));
        Assert.Contains(error?.Message, new[] { "invalid_alias", "alias_taken", "invalid_local_path" });
        Assert.True(Assert.Single((await Service.GetWorkboardAsync(_viewer, _project))!.Repositories).IsPrimary);
    }

    [Fact]
    public async Task MissionSpawnsScopedChildrenAndKeepsUncheckedStepsInDigest()
    {
        await Service.AttachRepositoryAsync(_viewer, _project, new("api.v2", "/api"));
        var steps = await Service.TriageBrainDumpAsync(_viewer, _project,
            "Improve search:\n1. Research primary and API.v2\n- Test api.v2; 3) Deploy to production");
        Assert.Equal([1, 2, 3], steps.Select(i => i.StepOrder));
        Assert.NotNull(Assert.Single(steps.Select(i => i.MissionId).Distinct()));
        Assert.Equal(["primary", "api.v2"], steps[0].TargetRepoAliases);
        Assert.NotNull(steps[0].TaskFolderId);
        Assert.Null(steps[1].TaskFolderId);
        Assert.Equal(WorkItemStatus.Running, steps[0].Status);
        Assert.NotEqual(steps[0].WorkerThreadId, steps[1].WorkerThreadId);
        Assert.Equal(1L, Sql("SELECT count(*) FROM app_threads WHERE project_id='project' AND kind='Bot'"));
        Assert.Equal(2L, Sql("SELECT count(*) FROM app_work_items WHERE bot_thread_id='bot' AND worker_thread_id IS NOT NULL"));
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_pending_dispatches"));
        await _dispatcher.Received(2).DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());
        await _dispatcher.Received().DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(r =>
            r.Text.Contains("/api") && r.Text.Contains("/solar") && r.Text.Contains(steps[0].TaskFolderId!)), Arg.Any<CancellationToken>());
        await _broker.Received(3).PublishLocalAsync(Arg.Is<NoeRealtimeEvent>(e => e.EventName == "work_item.updated" &&
            e.WorkspaceId == _viewer.WorkspaceId && e.ProjectId == _project), Arg.Any<CancellationToken>());
        Assert.Equal(WorkItemStatus.NeedsYou, steps[2].Status);
        Assert.Null(steps[2].WorkerThreadId);
        Assert.Equal(1L, Sql("SELECT count(*) FROM app_needs_you WHERE thread_id='bot' AND kind='Approval' AND status='Open'"));
        await Service.UpdateWorkItemAsync(_viewer, steps[0].WorkItemId, new(WorkItemStatus.Done, ProofSummary: "Reviewed"));
        await Service.UpdateHeartbeatAsync(_viewer, steps[1].WorkItemId, "Running checks");
        var error = await Record.ExceptionAsync(() => Service.UpdateWorkItemAsync(_viewer, steps[2].WorkItemId, new(WorkItemStatus.Archived)));
        Assert.Equal("required_mission_step", error?.Message);
        var digest = await Service.BuildBotDigestAsync(_viewer, _project);
        Assert.Equal((2, 2, 1, 1), (digest!.RepositoryCount, digest.ActiveWorkItemCount, digest.RunningWorkerCount, digest.NeedsYouCount));
        Assert.Contains("Improve search (1/3)", digest.DigestMarkdown);
        Assert.Contains("Running checks", digest.DigestMarkdown);
        Assert.Contains("Deploy to production", digest.DigestMarkdown);
        Assert.Contains("Needs You", digest.DigestMarkdown);
    }

    [Fact]
    public async Task ApprovalIsRequiredOnCreateEditAndExplicitSpawn()
    {
        string[] actions = ["merge", "push", "deploy", "delete", "drop", "secret", "vault", "rotate", "prod", "production", "release"];
        foreach (var action in actions)
        {
            var item = await Service.CreateWorkItemAsync(_viewer, _project, new("Review", $"Then {action}"));
            Assert.True(item.RequiresApproval);
            Assert.Equal(WorkItemStatus.NeedsYou, item.Status);
            Assert.Contains(action, item.ApprovalReason);
        }
        var draft = await Service.CreateWorkItemAsync(_viewer, _project, new("Draft", "Research", AutoSpawn: false));
        var edit = await Service.UpdateWorkItemAsync(_viewer, draft.WorkItemId, new(Goal: "Push changes"));
        Assert.True(edit!.RequiresApproval);
        var blocked = await Record.ExceptionAsync(() => Service.SpawnWorkerForWorkItemAsync(_viewer, draft.WorkItemId));
        Assert.Equal("approval_required", blocked?.Message);
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_threads WHERE kind='Subagent'"));
        Sql($"""
            UPDATE app_needs_you SET status='Answered',resolution='Approved.' WHERE id='req-{draft.WorkItemId}';
            INSERT INTO app_audit_log(workspace_id,actor_name,action,target,detail,created_at_ms)
            VALUES('ws','Ada','needs_you.approve','req-{draft.WorkItemId}','ok',2);
            """);
        Assert.NotNull((await Service.SpawnWorkerForWorkItemAsync(_viewer, draft.WorkItemId))!.WorkerThreadId);
    }

    [Fact]
    public async Task DependenciesWakeOnlyAfterDoneAndSpawnIsIdempotent()
    {
        var step = Assert.Single(await Service.TriageBrainDumpAsync(_viewer, _project, "Review tests"));
        Assert.Null(step.MissionId);
        var next = await Service.CreateWorkItemAsync(_viewer, _project, new("Fix", "Fix tests", DependsOnWorkItemIds: [step.WorkItemId]));
        Assert.Equal(WorkItemStatus.Queued, next.Status);
        var blocked = await Record.ExceptionAsync(() => Service.SpawnWorkerForWorkItemAsync(_viewer, next.WorkItemId));
        Assert.Equal("dependencies_pending", blocked?.Message);
        await Service.UpdateWorkItemAsync(_viewer, step.WorkItemId, new(WorkItemStatus.Done));
        var started = (await Service.GetWorkboardAsync(_viewer, _project))!.Items.Single(i => i.WorkItemId == next.WorkItemId);
        Assert.NotNull(started.WorkerThreadId);
        Assert.Equal(started.WorkerThreadId, (await Service.SpawnWorkerForWorkItemAsync(_viewer, next.WorkItemId))!.WorkerThreadId);
        await _dispatcher.Received(2).DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task RiskAndRepositoryInHeadingApplyToEveryStep()
    {
        var items = await Service.TriageBrainDumpAsync(_viewer, _project, "Deploy primary:\n- Prepare package\n- Promote build");
        Assert.Equal(2, items.Count);
        Assert.All(items, item =>
        {
            Assert.Equal(WorkItemStatus.NeedsYou, item.Status);
            Assert.Equal("primary", Assert.Single(item.TargetRepoAliases));
            Assert.Null(item.WorkerThreadId);
        });
    }

    [Fact]
    public async Task OfflineWorkerCanResumeItsOriginalPendingTurn()
    {
        _dispatcher.IsConfigured.Returns(false);
        var item = await Service.CreateWorkItemAsync(_viewer, _project, new("Research", "Review design"));
        Assert.Equal(1L, Sql("SELECT count(*) FROM app_pending_dispatches"));
        _dispatcher.IsConfigured.Returns(true);
        var retry = await Service.SpawnWorkerForWorkItemAsync(_viewer, item.WorkItemId);
        Assert.Equal(item.WorkerThreadId, retry!.WorkerThreadId);
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_pending_dispatches"));
        await _dispatcher.Received(1).DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task ConcurrentSpawnAndEditsHaveOneWinner()
    {
        var item = await Service.CreateWorkItemAsync(_viewer, _project, new("Plan", "Read docs", AutoSpawn: false));
        var workers = await Task.WhenAll(Enumerable.Range(0, 4).Select(_ => Task.Run(() =>
            Service.SpawnWorkerForWorkItemAsync(_viewer, item.WorkItemId))));
        Assert.NotNull(Assert.Single(workers.Select(w => w!.WorkerThreadId).Distinct()));
        await _dispatcher.Received(1).DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());
        var revision = workers[0]!.Revision;
        var results = await Task.WhenAll(Enumerable.Range(0, 2).Select(index => Task.Run(() =>
            Record.ExceptionAsync(() => Service.UpdateWorkItemAsync(_viewer, item.WorkItemId,
                new(Title: $"Plan {index}", ExpectedRevision: revision))))));
        Assert.Single(results, error => error is null);
        Assert.Equal("revision_conflict", Assert.IsType<InvalidOperationException>(Assert.Single(results, e => e is not null)).Message);
    }

    [Fact]
    public async Task WorkspacesAndProjectDependenciesAreIsolated()
    {
        var item = await Service.CreateWorkItemAsync(_viewer, _project, new("Read", "Read the docs"));
        var other = _viewer with { WorkspaceId = new("different") };
        Assert.Null(await Service.GetWorkboardAsync(other, _project));
        Assert.Null(await Service.BuildBotDigestAsync(other, _project));
        Assert.Null(await Service.UpdateWorkItemAsync(other, item.WorkItemId, new(WorkItemStatus.Done)));
        Assert.Null(await Service.UpdateHeartbeatAsync(other, item.WorkItemId, "Bad"));
        Assert.Null(await Service.SpawnWorkerForWorkItemAsync(other, item.WorkItemId));
        await Assert.ThrowsAsync<KeyNotFoundException>(() => Service.AttachRepositoryAsync(other, _project, new("test", "/test")));
        var error = await Record.ExceptionAsync(() => Service.CreateWorkItemAsync(_viewer, new("other"),
            new("Read", "Read docs", DependsOnWorkItemIds: [item.WorkItemId])));
        Assert.Equal("unknown_dependency", error?.Message);
    }

    [Fact]
    public async Task CompactionRechecksTheHighestCountReceivedWhileBusy()
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var rechecked = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var services = new ServiceCollection();
        Configure(services);
        services.AddSingleton<WorkboardCompactionHook>(async (_, _, count, _, ct) =>
        {
            if (started.TrySetResult()) await release.Task.WaitAsync(ct);
            else rechecked.TrySetResult(count);
        });
        using var provider = services.BuildServiceProvider();
        var service = provider.GetRequiredService<WorkboardOrchestrationService>();
        await service.TriggerBackgroundCompactionIfNeededAsync(_project, _bot, 1);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await service.TriggerBackgroundCompactionIfNeededAsync(_project, _bot, 24);
        await service.TriggerBackgroundCompactionIfNeededAsync(_project, _bot, 22);
        Assert.False(rechecked.Task.IsCompleted);
        release.SetResult();
        Assert.Equal(24, await rechecked.Task.WaitAsync(TimeSpan.FromSeconds(5)));
    }

    [Fact]
    public async Task CompactionDoesNotBlockAndRefreshesDigestOnlyAfterAdoption()
    {
        TaskCompletionSource started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        TaskCompletionSource adopted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        TaskCompletionSource<ProjectBotDigest> digest = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var services = new ServiceCollection();
        Configure(services);
        services.AddSingleton<WorkboardCompactionHook>(async (_, _, _, refresh, ct) =>
        {
            started.SetResult();
            await adopted.Task.WaitAsync(ct);
            digest.SetResult(refresh());
        });
        using var provider = services.BuildServiceProvider();
        var service = provider.GetRequiredService<WorkboardOrchestrationService>();
        await service.TriggerBackgroundCompactionIfNeededAsync(_project, _bot, 200).WaitAsync(TimeSpan.FromSeconds(5));
        await started.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Null((await service.GetWorkboardAsync(_viewer, _project))!.LastCompactedAt);
        await service.TriageBrainDumpAsync(_viewer, _project, "Review new issue; Deploy fix");
        adopted.SetResult();
        var result = await digest.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Contains("Review new issue", result.DigestMarkdown);
        Assert.Contains("Deploy fix", result.DigestMarkdown);
        Assert.NotNull((await service.GetWorkboardAsync(_viewer, _project))!.LastCompactedAt);
    }

    [Fact]
    public async Task RoutesEnforceViewerAndRevisionConflictIncludingHeartbeats()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore();
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();
        Configure(builder.Services);
        await using var app = builder.Build();
        var key = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null)!;
        app.Use((ctx, next) =>
        {
            if (ctx.Request.Headers.TryGetValue("X-Test-Role", out var role))
                ctx.Items[key] = new Principal(PrincipalKind.User, _viewer.UserId, Enum.Parse<WorkspaceRole>(role.ToString()),
                    new SessionId("session"), WorkspaceId: _viewer.WorkspaceId);
            return next(ctx);
        });
        app.MapNoeWorkboardEndpoints();
        await app.StartAsync();
        using var client = app.GetTestClient();
        const string project = "/api/projects/project";
        const string create = project + "/work-items";
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync(project + "/workboard")).StatusCode);
        client.DefaultRequestHeaders.Add("X-Test-Role", "Viewer");
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(create, new { })).StatusCode);
        client.DefaultRequestHeaders.Remove("X-Test-Role");
        client.DefaultRequestHeaders.Add("X-Test-Role", "Owner");
        var json = NoeJsonConventions.Options;
        var snapshot = await client.GetFromJsonAsync<WorkboardSnapshot>(project + "/workboard", json);
        Assert.Equal(_bot, snapshot!.BotThreadId);
        var response = await client.PostAsJsonAsync(project + "/repos", new { alias = "web", localPath = "/web" });
        var repo = await response.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<ProjectRepoSummary>(json);
        (await client.DeleteAsync(project + "/repos/" + repo!.RepoId)).EnsureSuccessStatusCode();
        (await client.PostAsJsonAsync(create + "/triage", new { promptText = "Review tests" })).EnsureSuccessStatusCode();
        var draft = await client.PostAsJsonAsync(create, new { title = "Read", goal = "Read docs", autoSpawn = false });
        var item = await draft.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<WorkItemSummary>(json);
        string path = "/api/work-items/" + item!.WorkItemId;
        var spawn = await client.PostAsync(path + "/spawn", null);
        var running = await spawn.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<WorkItemSummary>(json);
        var pulse = await client.PostAsJsonAsync(path + "/heartbeat", new { statusLine = "Reading" });
        var latest = await pulse.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<WorkItemSummary>(json);
        Assert.Equal("Reading", latest!.LiveStatusLine);
        Assert.NotNull(latest.LastHeartbeatAt);
        var patch = await client.PatchAsJsonAsync(path, new { expectedRevision = running!.Revision, status = "done" });
        Assert.Equal(HttpStatusCode.Conflict, patch.StatusCode);
        (await client.PatchAsJsonAsync(path, new { expectedRevision = latest.Revision, status = "done" })).EnsureSuccessStatusCode();
    }
}
