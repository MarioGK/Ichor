using Noe.Web.Tests.Blazor;
using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.State;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed partial class ProjectThreadTreeTests : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-ttree-");
    private readonly ViewerContext _ownerA = new(new("usr-a"), "Mario", "mario", new("ws-a"), WorkspaceRole.Owner);
    private readonly ViewerContext _viewerA = new(new("usr-v"), "Viewer", "viewer", new("ws-a"), WorkspaceRole.Viewer);
    private readonly ViewerContext _ownerB = new(new("usr-b"), "Alex", "alex", new("ws-b"), WorkspaceRole.Owner);
    private readonly ProjectId _projectA = new("proj-a");
    private readonly ProjectId _projectB = new("proj-b");
    private readonly ThreadId _botA = new("thr-bot-a");
    private readonly ThreadId _botB = new("thr-bot-b");
    private readonly INoeRealtimeBroker _broker = Substitute.For<INoeRealtimeBroker>();
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly LiveProjectThreadTreeService _service;

    private string DbPath => Path.Combine(_dir.FullName, "live.db");

    public ProjectThreadTreeTests()
    {
        _store = new SqliteLiveWorkspaceStore(DbPath);
        _service = new LiveProjectThreadTreeService(_store, _broker);
        SeedBaseWorkspace();
    }

    private void SeedBaseWorkspace()
    {
        Sql("""
            INSERT INTO app_projects VALUES
              ('ws-a','proj-a','noe','Noe','/srv/noe','#3d9cff','active',1000,1000),
              ('ws-b','proj-b','other','Other','/srv/other','#22d3ee','active',1000,1000);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
            VALUES
              ('thr-bot-a','ws-a','proj-a','thr-bot-a','Noe Bot','Bot','Working',1000,1000,NULL),
              ('thr-bot-b','ws-b','proj-b','thr-bot-b','Other Bot','Bot','Idle',1000,1000,NULL);
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES
              ('blk-bot-1','thr-bot-a','ws-a','user','usr-a','Mario','Ship Bot -> Agents -> Child Threads','send','complete',1001,1001),
              ('blk-bot-2','thr-bot-a','ws-a','assistant',NULL,'Noe Bot','Spawning specialist agents now.','send','complete',1002,1002);
            """);
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection($"Data Source={DbPath};Pooling=False");
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteScalar();
    }

    public void Dispose()
    {
        _store.Dispose();
        try
        {
            _dir.Delete(true);
        }
        catch (IOException)
        {
            // A background read (file list, project icon) can still hold a SQLite side file for a moment.
        }
    }

    [Fact]
    public async Task ThreeLevelTree_PersistsInSqliteWithAccurateCountsWorkItemLinksAndCycleGuard()
    {
        // Minimal DB (no app_work_items table yet) works cleanly.
        var initial = await _service.GetTreeAsync(_ownerA, _projectA);
        Assert.NotNull(initial);
        Assert.Equal(_botA, initial.BotThreadId);
        Assert.Equal("noe", initial.ProjectSlug);
        Assert.Equal(0, initial.AgentCount);
        Assert.Equal(0, initial.ActiveAgentCount);
        Assert.Equal(0, initial.TotalThreadCount);
        var botRootInitial = Assert.Single(initial.Roots);
        Assert.Equal(2, botRootInitial.MessageCount);

        // Spawn depth-1 Agent 1 (working via initial prompt; Bot kind coerced to Subagent).
        var agent1 = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("Backend API Agent", ParentThreadId: null, Kind: ThreadKind.Bot, InitialPrompt: "Implement thread tree SQLite service."));
        Assert.NotNull(agent1);
        Assert.Equal(_botA, agent1.ParentThreadId);
        Assert.Equal(ThreadKind.Subagent, agent1.Kind);
        Assert.Equal(ThreadStatus.Working, agent1.Status);
        Assert.Equal(1, agent1.Depth);
        Assert.Equal(1, agent1.MessageCount);
        Assert.Equal(1L, Sql("""
            SELECT COUNT(*) FROM app_pending_dispatches
            JOIN app_messages USING(message_id)
            WHERE workspace_id='ws-a' AND thread_id IN (SELECT thread_id FROM app_threads WHERE parent_thread_id='thr-bot-a')
              AND markdown LIKE 'Recent conversation from parent thread thr-bot-a.%Implement thread tree SQLite service.'
            """));

        // Spawn depth-1 Agent 2 (idle, no prompt).
        var agent2 = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("UI Explorer Agent", ParentThreadId: null, Kind: ThreadKind.Specialist));
        Assert.NotNull(agent2);
        Assert.Equal(ThreadStatus.Idle, agent2.Status);
        Assert.Equal(0, agent2.MessageCount);

        // Legacy non-Bot thread with parent_thread_id IS NULL attaches at depth 1 under Bot.
        Sql("""
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
            VALUES('thr-legacy-agent','ws-a','proj-a','thr-legacy-agent','Legacy Waiting Worker','Subagent','Waiting',1010,1010,NULL);
            """);

        // Spawn depth-2 Child Threads under Agent 1 and Agent 2.
        var child1A = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("SQLite Schema & Query Audit", agent1.ThreadId, ThreadKind.Subagent, "Check workspace_id scoping and indexes."));
        var child1B = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("Endpoint CSRF Tests", agent1.ThreadId, ThreadKind.Side, "Verify X-Noe-Csrf on spawn."));
        var child2A = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("Mobile 390px CSS Pass", agent2.ThreadId, ThreadKind.Fork));
        Assert.NotNull(child1A);
        Assert.NotNull(child1B);
        Assert.NotNull(child2A);
        Assert.Equal(2, child1A.Depth);
        Assert.Equal(agent1.ThreadId, child1A.ParentThreadId);

        // Depth-3 grandchild under child1A.
        var grandchild = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("Index Cardinality Check", child1A.ThreadId, ThreadKind.Side, "Run EXPLAIN QUERY PLAN."));
        Assert.NotNull(grandchild);
        Assert.Equal(3, grandchild.Depth);

        // Add workboard table + work item link for Agent 1.
        _ = new LiveWorkboardStore(_store, new LiveProjectRepoStore(_store));
        Sql($"""
            INSERT INTO app_work_items(work_item_id,workspace_id,project_id,title,goal,status,target_repos_json,depends_on_json,worker_thread_id,requires_approval,step_order,live_status_line,revision,created_at_utc,updated_at_utc,bot_thread_id,auto_spawn)
            VALUES('wi-agent-1','ws-a','proj-a','Backend API Agent','Build tree service','Running','["api","web"]','[]','{agent1.ThreadId.Value}',0,1,'Running dotnet test (12/12)',1,1050,1050,'thr-bot-a',1);
            """);

        var tree = await _service.GetTreeAsync(_ownerA, _projectA);
        Assert.NotNull(tree);
        Assert.Equal(3, tree.AgentCount);         // agent1, agent2, thr-legacy-agent
        Assert.Equal(2, tree.ActiveAgentCount);   // agent1 (Working) + thr-legacy-agent (Waiting)
        Assert.Equal(7, tree.TotalThreadCount);   // 3 agents + 3 depth-2 children + 1 depth-3 grandchild

        var root = Assert.Single(tree.Roots);
        Assert.Equal(0, root.Depth);
        Assert.Equal(3, root.Children.Count);

        var loadedAgent1 = Assert.Single(root.Children, c => c.ThreadId == agent1.ThreadId);
        Assert.Equal(1, loadedAgent1.Depth);
        Assert.Equal("wi-agent-1", loadedAgent1.WorkItemId);
        Assert.Equal("Running dotnet test (12/12)", loadedAgent1.LiveStatusLine);
        Assert.Equal(["api", "web"], loadedAgent1.TargetRepoAliases);
        Assert.Equal(1, loadedAgent1.MessageCount);
        Assert.Equal(2, loadedAgent1.Children.Count);

        var loadedChild1A = Assert.Single(loadedAgent1.Children, c => c.ThreadId == child1A.ThreadId);
        Assert.Equal(2, loadedChild1A.Depth);
        Assert.Equal(1, loadedChild1A.MessageCount);
        var loadedGrandchild = Assert.Single(loadedChild1A.Children);
        Assert.Equal(grandchild.ThreadId, loadedGrandchild.ThreadId);
        Assert.Equal(3, loadedGrandchild.Depth);
        Assert.Equal(1, loadedGrandchild.MessageCount);

        var sidebar = _service.GetSidebarTree(_ownerA, _projectA);
        Assert.NotNull(sidebar);
        Assert.Equal(tree.TotalThreadCount, _service.GetWorkerCount(_ownerA, _projectA));
        var row = Assert.Single(Assert.Single(sidebar.Roots).Children, c => c.ThreadId == agent1.ThreadId);
        Assert.Equal(loadedAgent1.LiveStatusLine, row.LiveStatusLine);
        Assert.Equal(loadedAgent1.TargetRepoAliases, row.TargetRepoAliases);
        Assert.Equal(0, row.MessageCount);

        // Audit + realtime broker verification.
        Assert.Equal(6L, Sql("SELECT count(*) FROM app_audit_log WHERE workspace_id='ws-a' AND action='thread.spawned'"));
        await _broker.Received(6).PublishLocalAsync(
            Arg.Is<NoeRealtimeEvent>(e => e.EventName == "thread.tree.updated" && e.WorkspaceId == _ownerA.WorkspaceId && e.ProjectId == _projectA),
            Arg.Any<CancellationToken>());

        // Cycle resilience: cyclic threads attach safely under Bot without infinite recursion.
        Sql("""
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
            VALUES
              ('thr-cyc-1','ws-a','proj-a','thr-cyc-1','Cycle One','Subagent','Idle',1060,1060,'thr-cyc-2'),
              ('thr-cyc-2','ws-a','proj-a','thr-cyc-2','Cycle Two','Subagent','Idle',1061,1061,'thr-cyc-1');
            """);
        var cyclicTree = await _service.GetTreeAsync(_ownerA, _projectA);
        Assert.NotNull(cyclicTree);
        Assert.Equal(9, cyclicTree.TotalThreadCount);
        Assert.Equal(cyclicTree.TotalThreadCount, _service.GetWorkerCount(_ownerA, _projectA));
    }

    [Fact]
    public async Task AgentsOverview_ListsEveryAgentWithItsLastWords_AndNeverAnotherWorkspace()
    {
        var agent = await _service.SpawnChildThreadAsync(_ownerA, _projectA, new SpawnProjectThreadRequest("Login audit", InitialPrompt: "Check the login flow."));
        Assert.NotNull(agent);
        var child = await _service.SpawnChildThreadAsync(_ownerA, _projectA, new SpawnProjectThreadRequest("Passkeys", agent.ThreadId));
        Assert.NotNull(child);
        Sql($"""
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES ('blk-a1','{agent.ThreadId.Value}','ws-a','assistant',NULL,'Login audit','## Result

            Two **bugs** in `login.cs`','assistant','complete',2000,2000);
            UPDATE app_threads SET status='Idle' WHERE thread_id='{agent.ThreadId.Value}';
            """);
        var project = new ProjectBotSummary(_projectA, "noe", "Noe", "#3d9cff", _botA, ThreadStatus.Idle, 0, 0, 0, false, 1, DateTimeOffset.UnixEpoch);

        var rows = _service.GetAgents(_ownerA);

        Assert.Equal(2, rows.Count);
        var done = NoeAgent.From(Assert.Single(rows, r => r.ThreadId == agent.ThreadId), project, null);
        Assert.Equal(NoeAgentState.Finished, done.State);
        Assert.Equal("Result", done.Activity);
        var idle = NoeAgent.From(Assert.Single(rows, r => r.ThreadId == child.ThreadId), project, "Login audit");
        Assert.Equal(NoeAgentState.Ready, idle.State);
        Assert.Equal(agent.ThreadId, idle.ParentThreadId);
        Assert.Empty(_service.GetAgents(_ownerB));
    }

    [Theory]
    [InlineData(ThreadStatus.Working, "Done", true, NoeAgentState.Working)] // resumed after it finished once
    [InlineData(ThreadStatus.Waiting, null, true, NoeAgentState.NeedsYou)]
    [InlineData(ThreadStatus.Idle, "NeedsYou", true, NoeAgentState.NeedsYou)]
    [InlineData(ThreadStatus.Failed, "Running", false, NoeAgentState.Failed)]
    [InlineData(ThreadStatus.Idle, "Queued", false, NoeAgentState.Ready)]
    [InlineData(ThreadStatus.Idle, "Done", true, NoeAgentState.Finished)]
    [InlineData(ThreadStatus.Idle, null, false, NoeAgentState.Ready)]
    public void AgentState_FollowsTheThreadFirstThenItsTask(ThreadStatus thread, string? work, bool hasText, NoeAgentState expected) =>
        Assert.Equal(expected, NoeAgent.StateOf(thread, work, hasText));

    [Fact]
    public async Task AgentConversation_HidesTheParentChatAndFollowsLiveReplies()
    {
        var spawned = await _service.SpawnChildThreadAsync(_ownerA, _projectA, new SpawnProjectThreadRequest("Login audit", InitialPrompt: "Check the login flow.\nThen report."));
        Assert.NotNull(spawned);
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(DbPath);
        await using var provider = services.BuildServiceProvider();
        var project = new ProjectBotSummary(_projectA, "noe", "Noe", "#3d9cff", _botA, ThreadStatus.Idle, 0, 0, 0, false, 1, DateTimeOffset.UnixEpoch);
        var agent = NoeAgent.From(_service.GetAgents(_ownerA).Single(), project, null);
        await using var feed = new NoeThreadFeed(provider.GetRequiredService<INoeProjectionReader>(), null, _ownerA, agent, provider.GetRequiredService<ILogger<NoeThreadFeed>>());

        await feed.StartAsync();

        Assert.False(feed.IsLoading);
        Assert.Equal("Check the login flow.\nThen report.", Assert.Single(feed.Entries).ContentMarkdown);

        NoeRealtimeEvent Event(string name, string json, ThreadId? thread = null) =>
            new(1, name, _ownerA.WorkspaceId, _projectA, thread ?? agent.ThreadId, json, DateTimeOffset.UnixEpoch);
        Assert.True(feed.Apply(Event("token.delta", """{"blockId":"b1","delta":"Two "}""")));
        Assert.True(feed.Apply(Event("token.delta", """{"blockId":"b1","delta":"bugs"}""")));
        Assert.False(feed.Apply(Event("token.delta", """{"blockId":"b1","delta":"!"}""", _botA)));
        Assert.True(feed.Entries[^1] is { IsStreaming: true, ContentMarkdown: "Two bugs" });
        Assert.True(feed.Apply(Event("block.final", """{"blockId":"b1","contentMarkdown":"Two bugs found."}""")));
        Assert.True(feed.Entries[^1] is { IsStreaming: false, ContentMarkdown: "Two bugs found." });
        Assert.Equal(2, feed.Entries.Count);
    }

    [Fact]
    public async Task MessageToAnAgent_IsStoredInItsThreadAndDispatched_AndViewersCannotSend()
    {
        var spawned = await _service.SpawnChildThreadAsync(_ownerA, _projectA, new SpawnProjectThreadRequest("Login audit"));
        Assert.NotNull(spawned);
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.IsConfigured.Returns(true);
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>()).Returns(new LiveChatDispatchResult(true));
        foreach (var (viewer, allowed) in new[] { (_viewerA, false), (_ownerA, true) })
        {
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddNoeLiveProjections(DbPath);
            services.AddSingleton<INoeProjectThreadTreeService>(_service);
            services.AddSingleton(dispatcher);
            services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(viewer));
            services.AddNoeBlazorUi();
            await using var provider = services.BuildServiceProvider();
            var state = provider.GetRequiredService<NoeAppState>();
            await state.EnsureInitializedAsync();
            var agent = Assert.Single(state.Agents);

            var error = await state.SendToAgentAsync(agent, "Also check passkeys");

            Assert.Equal(allowed, error is null);
            Assert.Equal(allowed ? 1L : 0L, Sql($"SELECT count(*) FROM app_messages WHERE thread_id='{agent.ThreadId.Value}' AND role='user' AND markdown='Also check passkeys'"));
        }

        await dispatcher.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(r => r.ThreadId == spawned.ThreadId.Value && r.Text.Contains("Also check passkeys")), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task CrossWorkspaceAndRoleIsolation_EnforcedStrictly()
    {
        var agentA = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("Team A Secret Agent", InitialPrompt: "Private work"));
        Assert.NotNull(agentA);

        // Team B cannot read Team A's tree.
        Assert.Null(await _service.GetTreeAsync(_ownerB, _projectA));
        Assert.Null(_service.GetSidebarTree(_ownerB, _projectA));
        Assert.Equal(0, _service.GetWorkerCount(_ownerB, _projectA));

        // Team B cannot spawn into Team A's project.
        Assert.Null(await _service.SpawnChildThreadAsync(_ownerB, _projectA,
            new SpawnProjectThreadRequest("Cross-team hijack", ParentThreadId: agentA.ThreadId)));

        // Team B cannot spawn inside Team B's project using Team A's thread as parent.
        var parentErr = await Record.ExceptionAsync(() =>
            _service.SpawnChildThreadAsync(_ownerB, _projectB,
                new SpawnProjectThreadRequest("Foreign parent", ParentThreadId: agentA.ThreadId)));
        Assert.NotNull(parentErr);
        Assert.Equal("parent_thread_not_found", parentErr.Message);

        // Viewer role in Team A cannot spawn.
        var roleErr = await Record.ExceptionAsync(() =>
            _service.SpawnChildThreadAsync(_viewerA, _projectA,
                new SpawnProjectThreadRequest("Viewer attempt")));
        Assert.NotNull(roleErr);
        Assert.Equal("forbidden", roleErr.Message);

        // Empty title rejected with invalid_title.
        var titleErr = await Record.ExceptionAsync(() =>
            _service.SpawnChildThreadAsync(_ownerA, _projectA,
                new SpawnProjectThreadRequest("   ")));
        Assert.NotNull(titleErr);
        Assert.Equal("invalid_title", titleErr.Message);
    }

    [Fact]
    public async Task HttpEndpoints_TreeAndSpawnRoundTripWithAuthCsrfAndWorkspaceIsolation()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore();
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();
        builder.Services.AddNoeLiveProjections(DbPath);
        builder.Services.AddSingleton(_broker);
        builder.Services.AddSingleton<INoeProjectThreadTreeService, LiveProjectThreadTreeService>();
        var dispatcher = Substitute.For<INoeLiveChatDispatcher>();
        dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(Task.FromResult(new LiveChatDispatchResult(true)));
        builder.Services.AddSingleton(dispatcher);

        await using var app = builder.Build();
        var principalKey = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.Static | BindingFlags.NonPublic)!.GetValue(null)!;
        app.Use((ctx, next) =>
        {
            if (ctx.Request.Headers.TryGetValue("X-Test-Role", out var role))
            {
                var ws = ctx.Request.Headers.TryGetValue("X-Test-Ws", out var wsHeader) ? wsHeader.ToString() : "ws-a";
                ctx.Items[principalKey] = new Principal(
                    PrincipalKind.User,
                    new UserId("usr-" + ws),
                    Enum.Parse<WorkspaceRole>(role.ToString()),
                    new SessionId("sess-" + ws),
                    WorkspaceId: new WorkspaceId(ws));
            }
            return next(ctx);
        });
        app.MapNoeProjectThreadTreeEndpoints();
        await app.StartAsync();

        using var client = app.GetTestClient();
        var json = NoeJsonConventions.Options;

        // 1. Unauthenticated -> 401
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/projects/noe/threads/tree")).StatusCode);

        // 2. Viewer GET works, Viewer POST rejected with 403
        client.DefaultRequestHeaders.Add("X-Test-Role", "Viewer");
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        var initialTree = await client.GetFromJsonAsync<ProjectThreadTreeProjection>("/api/projects/noe/threads/tree", json);
        Assert.NotNull(initialTree);
        Assert.Equal(_botA, initialTree.BotThreadId);
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/projects/noe/threads/spawn",
            new SpawnProjectThreadRequest("Blocked"), json)).StatusCode);

        // 3. Owner POST without CSRF -> 403
        client.DefaultRequestHeaders.Remove("X-Test-Role");
        client.DefaultRequestHeaders.Add("X-Test-Role", "Owner");
        client.DefaultRequestHeaders.Remove("X-Noe-Csrf");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync("/api/projects/noe/threads/spawn",
            new SpawnProjectThreadRequest("No CSRF"), json)).StatusCode);

        // 4. Owner POST with CSRF spawns depth-1 agent (201 Created)
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        var unavailable = await client.PostAsJsonAsync("/api/projects/noe/threads/spawn",
            new SpawnProjectThreadRequest("No Provider", InitialPrompt: "Wait for setup"), json);
        Assert.Equal(HttpStatusCode.Conflict, unavailable.StatusCode);
        Assert.Equal(0L, Sql("SELECT COUNT(*) FROM app_threads WHERE title='No Provider'"));
        dispatcher.IsConfigured.Returns(true);
        var agentResp = await client.PostAsJsonAsync("/api/projects/noe/threads/spawn",
            new SpawnProjectThreadRequest("API Worker", InitialPrompt: "Check tree endpoint"), json);
        Assert.Equal(HttpStatusCode.Created, agentResp.StatusCode);
        var spawnedAgent = await agentResp.Content.ReadFromJsonAsync<ProjectThreadTreeNode>(json);
        Assert.NotNull(spawnedAgent);
        Assert.Equal(1, spawnedAgent.Depth);
        Assert.Equal(ThreadStatus.Working, spawnedAgent.Status);

        // 5. Owner POST spawns depth-2 child thread under the agent (201 Created)
        var childResp = await client.PostAsJsonAsync("/api/projects/noe/threads/spawn",
            new SpawnProjectThreadRequest("Schema Verification", spawnedAgent.ThreadId, ThreadKind.Side, "Verify indexes"), json);
        Assert.Equal(HttpStatusCode.Created, childResp.StatusCode);
        var spawnedChild = await childResp.Content.ReadFromJsonAsync<ProjectThreadTreeNode>(json);
        Assert.NotNull(spawnedChild);
        Assert.Equal(2, spawnedChild.Depth);
        Assert.Equal(spawnedAgent.ThreadId, spawnedChild.ParentThreadId);
        await dispatcher.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(request =>
            request.ThreadId == spawnedAgent.ThreadId.Value && request.WorkspaceId == "ws-a" &&
            request.Text.Contains("Check tree endpoint")), Arg.Any<CancellationToken>());
        await dispatcher.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(request =>
            request.ThreadId == spawnedChild.ThreadId.Value && request.WorkspaceId == "ws-a" &&
            request.Text.Contains("Verify indexes")), Arg.Any<CancellationToken>());
        Assert.Equal(0L, Sql("SELECT COUNT(*) FROM app_pending_dispatches"));

        // 6. GET tree reflects both levels
        var updatedTree = await client.GetFromJsonAsync<ProjectThreadTreeProjection>("/api/projects/noe/threads/tree", json);
        Assert.NotNull(updatedTree);
        Assert.Equal(1, updatedTree.AgentCount);
        Assert.Equal(1, updatedTree.ActiveAgentCount);
        Assert.Equal(2, updatedTree.TotalThreadCount);
        var treeAgent = Assert.Single(updatedTree.Roots[0].Children);
        Assert.Equal(spawnedAgent.ThreadId, treeAgent.ThreadId);
        Assert.Equal(spawnedChild.ThreadId, Assert.Single(treeAgent.Children).ThreadId);

        // 7. Unknown project slug & missing parent -> 404
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/projects/does-not-exist/threads/tree")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.PostAsJsonAsync("/api/projects/noe/threads/spawn",
            new SpawnProjectThreadRequest("Orphan", new ThreadId("thr-missing")), json)).StatusCode);

        // 8. Cross-workspace isolation via HTTP -> 404
        client.DefaultRequestHeaders.Add("X-Test-Ws", "ws-b");
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/projects/noe/threads/tree")).StatusCode);
    }

    [Fact]
    public async Task BlazorSidePaneAndProjectBot_RenderAgentsAndTheOpenConversation_ZeroDatastarZeroViolet()
    {
        var agent = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("Auth Refactor Agent", InitialPrompt: "Split passkey routes into dedicated handler."));
        Assert.NotNull(agent);
        var child = await _service.SpawnChildThreadAsync(_ownerA, _projectA,
            new SpawnProjectThreadRequest("CSRF Header Audit", agent.ThreadId, ThreadKind.Side, "Verify X-Noe-Csrf on every POST endpoint."));
        Assert.NotNull(child);

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(DbPath);
        services.AddSingleton<INoeProjectThreadTreeService>(_service);
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(_ownerA));
        services.AddSingleton<NavigationManager>(new TestNav($"/p/noe/t/{child.ThreadId.Value}"));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        await using var provider = services.BuildServiceProvider();
        var state = provider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));
        state.OpenSidePane(NoeSidePaneTab.Workers);

        var sidePaneHtml = await RenderAsync<SidePane>(provider, new Dictionary<string, object?>
        {
            ["InitialTab"] = NoeSidePaneTab.Workers,
            ["SelectedWorkerThreadId"] = child.ThreadId.Value,
            ["ForceOpen"] = true
        });
        var sideText = WebUtility.HtmlDecode(sidePaneHtml);

        Assert.DoesNotMatch(DatastarPattern(), sidePaneHtml);
        foreach (Match match in HexColorPattern().Matches(sidePaneHtml))
            Assert.False(NoeUiFormat.IsBannedViolet(match.Groups[1].Value), $"Violet color #{match.Groups[1].Value} is banned.");

        // Both agents are listed, the child says who it works under, and the open one shows its conversation.
        Assert.Contains("data-noe-agents=\"true\"", sidePaneHtml, StringComparison.Ordinal);
        Assert.Contains("Auth Refactor Agent", sideText, StringComparison.Ordinal);
        Assert.Contains("CSRF Header Audit", sideText, StringComparison.Ordinal);
        Assert.Contains("2 working", sideText, StringComparison.Ordinal);
        Assert.Contains($"class=\"noe-agent\" aria-label=\"Agent: CSRF Header Audit\" data-thread-id=\"{child.ThreadId.Value}\"", sidePaneHtml, StringComparison.Ordinal);
        Assert.Contains($"href=\"/p/noe/t/{agent.ThreadId.Value}\"", sidePaneHtml, StringComparison.Ordinal);
        Assert.Contains("Verify X-Noe-Csrf on every POST endpoint.", sideText, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Message CSRF Header Audit\"", sidePaneHtml, StringComparison.Ordinal);

        // ProjectBot header tool button uses "Agents" label + count badge, while keeping Bot stream primary
        var botPageHtml = await RenderAsync<ProjectBot>(provider, new Dictionary<string, object?>
        {
            ["Slug"] = "noe",
            ["WorkerThreadId"] = child.ThreadId.Value
        });
        var botText = WebUtility.HtmlDecode(botPageHtml);
        Assert.DoesNotMatch(DatastarPattern(), botPageHtml);
        Assert.Contains("Noe Bot</h1>", botPageHtml, StringComparison.Ordinal);
        Assert.Contains(">Agents</span>", botPageHtml, StringComparison.Ordinal);
        Assert.Contains("noe-botpage__toolbadge", botPageHtml, StringComparison.Ordinal);
        Assert.Contains("Verify X-Noe-Csrf on every POST endpoint.", botText, StringComparison.Ordinal);
    }

    private sealed class FixedViewer(ViewerContext viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult<ViewerContext?>(viewer);
    }

    private sealed class TestNav : NavigationManager
    {
        public TestNav(string relative) => Initialize("http://localhost/", "http://localhost/" + relative.TrimStart('/'));
        protected override void NavigateToCore(string uri, NavigationOptions options) => Uri = ToAbsoluteUri(uri).ToString();
    }

    private static async Task<string> RenderAsync<TComponent>(IServiceProvider services, IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var loggerFactory = services.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null ? ParameterView.Empty : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<TComponent>(view);
            return root.ToHtmlString();
        });
    }

    [GeneratedRegex(@"data-on[:-]|data-bind|data-signals|datastar|/sse/app", RegexOptions.IgnoreCase)]
    private static partial Regex DatastarPattern();

    [GeneratedRegex(@"#([0-9a-fA-F]{6})\b")]
    private static partial Regex HexColorPattern();
}
