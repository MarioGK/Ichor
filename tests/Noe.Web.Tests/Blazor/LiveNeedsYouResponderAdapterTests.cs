using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Blazor;

public sealed class LiveNeedsYouResponderAdapterTests : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("needs-you-adapter-");
    private readonly WorkspaceId _workspace = new("ws-alpha");
    private readonly WorkspaceId _otherWorkspace = new("ws-beta");
    private readonly ProjectId _project = new("prj-solar");
    private readonly ThreadId _botThread = new("thr-solar-bot");
    private readonly ViewerContext _owner;
    private readonly ViewerContext _collaborator;
    private readonly ViewerContext _viewer;
    private readonly ViewerContext _otherWorkspaceOwner;
    private readonly ServiceProvider _provider;
    private readonly INoeLiveChatDispatcher _dispatcher = Substitute.For<INoeLiveChatDispatcher>();
    private readonly INoeRealtimeBroker _broker = Substitute.For<INoeRealtimeBroker>();
    private readonly List<NoeRealtimeEvent> _publishedEvents = [];

    private string DatabasePath => Path.Combine(_dir.FullName, "live.db");
    private SqliteLiveWorkspaceStore Store => _provider.GetRequiredService<SqliteLiveWorkspaceStore>();
    private LiveWorkspaceMutator Mutator => _provider.GetRequiredService<LiveWorkspaceMutator>();
    private WorkboardOrchestrationService Workboard => _provider.GetRequiredService<WorkboardOrchestrationService>();
    private LiveNeedsYouResponderAdapter Adapter => _provider.GetRequiredService<LiveNeedsYouResponderAdapter>();

    public LiveNeedsYouResponderAdapterTests()
    {
        _owner = new(new("usr-owner"), "Ada Owner", "ada", _workspace, WorkspaceRole.Owner);
        _collaborator = new(new("usr-collab"), "Grace Collab", "grace", _workspace, WorkspaceRole.Collaborator);
        _viewer = new(new("usr-viewer"), "Linus Viewer", "linus", _workspace, WorkspaceRole.Viewer);
        _otherWorkspaceOwner = new(new("usr-other"), "Mallory Other", "mallory", _otherWorkspace, WorkspaceRole.Owner);

        _dispatcher.IsConfigured.Returns(true);
        _dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));

        _broker.PublishLocalAsync(Arg.Any<NoeRealtimeEvent>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                _publishedEvents.Add(call.Arg<NoeRealtimeEvent>());
                return ValueTask.CompletedTask;
            });

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(DatabasePath);
        services.AddSingleton(_dispatcher);
        services.AddSingleton(_broker);
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<WorkboardOrchestrationService>();
        services.AddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());
        services.AddSingleton<LiveNeedsYouResponderAdapter>();
        _provider = services.BuildServiceProvider();

        _ = Store;
        Sql("""
            INSERT INTO app_projects VALUES('ws-alpha','prj-solar','solar','Solar','/solar','#3d9cff','active',1,1),
                                           ('ws-beta','prj-other','other','Other',NULL,'#3d9cff','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('thr-solar-bot','ws-alpha','prj-solar','thr-solar-bot','Solar Bot','Bot','Idle',1,1),
                  ('thr-other-bot','ws-beta','prj-other','thr-other-bot','Other Bot','Bot','Idle',1,1);
            """);
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection($"Data Source={DatabasePath};Pooling=False");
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
    public async Task Approval_UnblocksGatedWorkItem_SpawnsWorker_AndPublishesNeedsYouUpdate()
    {
        var item = await Workboard.CreateWorkItemAsync(_owner, _project, new("Ship release", "Deploy to production", RequiresApproval: true));
        Assert.Equal(WorkItemStatus.NeedsYou, item.Status);
        Assert.Null(item.WorkerThreadId);
        var requestId = new RequestId("req-" + item.WorkItemId);
        _publishedEvents.Clear();

        var ok = await Adapter.AnswerAsync(_owner, requestId, "approve");

        Assert.True(ok);
        Assert.Equal("Answered", Sql($"SELECT status FROM app_needs_you WHERE id='{requestId.Value}'"));
        Assert.Equal("Approved.", Sql($"SELECT resolution FROM app_needs_you WHERE id='{requestId.Value}'"));
        Assert.Equal("needs_you.approve", Sql($"""
            SELECT action FROM app_audit_log WHERE workspace_id='ws-alpha' AND target='{requestId.Value}' ORDER BY id DESC LIMIT 1
            """));

        var snapshot = await Workboard.GetWorkboardAsync(_owner, _project);
        var unblocked = Assert.Single(snapshot!.Items, i => i.WorkItemId == item.WorkItemId);
        Assert.Equal(WorkItemStatus.Running, unblocked.Status);
        Assert.NotNull(unblocked.WorkerThreadId);
        await _dispatcher.Received(1).DispatchUserMessageAsync(
            Arg.Is<LiveChatTurnRequest>(r => r.ThreadId == unblocked.WorkerThreadId.Value.Value),
            Arg.Any<CancellationToken>());

        var needsYouEvt = Assert.Single(_publishedEvents, e => e.EventName == NoeStreamKinds.NeedsYou);
        Assert.Equal(_workspace, needsYouEvt.WorkspaceId);
        Assert.Equal(_project, needsYouEvt.ProjectId);
        Assert.Equal(_botThread, needsYouEvt.ThreadId);
        using var doc = JsonDocument.Parse(needsYouEvt.PayloadJson);
        Assert.Equal(requestId.Value, doc.RootElement.GetProperty("requestId").GetString());
        Assert.Equal("answered", doc.RootElement.GetProperty("state").GetString());
        Assert.Equal("approve", doc.RootElement.GetProperty("action").GetString());
        Assert.Equal(0, doc.RootElement.GetProperty("count").GetInt32());
    }

    [Fact]
    public async Task CollaboratorApproval_IsAuthorized_AndUnblocksWorkItem()
    {
        var item = await Workboard.CreateWorkItemAsync(_owner, _project, new("Rotate keys", "Rotate vault secret", RequiresApproval: true));
        Assert.Equal(WorkItemStatus.NeedsYou, item.Status);
        var requestId = new RequestId("req-" + item.WorkItemId);
        _publishedEvents.Clear();

        var ok = await Adapter.AnswerAsync(_collaborator, requestId, "Approved.");

        Assert.True(ok);
        var snapshot = await Workboard.GetWorkboardAsync(_collaborator, _project);
        var unblocked = Assert.Single(snapshot!.Items, i => i.WorkItemId == item.WorkItemId);
        Assert.Equal(WorkItemStatus.Running, unblocked.Status);
        Assert.NotNull(unblocked.WorkerThreadId);
        Assert.Contains(_publishedEvents, e => e.EventName == NoeStreamKinds.NeedsYou && e.WorkspaceId == _workspace);
    }

    [Theory]
    [InlineData("deny")]
    [InlineData("reject")]
    [InlineData("dismiss")]
    [InlineData("cancel")]
    [InlineData("no")]
    public async Task RejectionOrDismissal_KeepsGatedWorkItemStopped_AndPublishesDismissedEvent(string answer)
    {
        var item = await Workboard.CreateWorkItemAsync(_owner, _project, new("Drop table", "Delete legacy table", RequiresApproval: true));
        Assert.Equal(WorkItemStatus.NeedsYou, item.Status);
        var requestId = new RequestId("req-" + item.WorkItemId);
        _publishedEvents.Clear();

        var ok = await Adapter.AnswerAsync(_owner, requestId, answer);

        Assert.True(ok);
        Assert.Equal("Dismissed", Sql($"SELECT status FROM app_needs_you WHERE id='{requestId.Value}'"));
        Assert.Equal("needs_you.dismiss", Sql($"""
            SELECT action FROM app_audit_log WHERE workspace_id='ws-alpha' AND target='{requestId.Value}' ORDER BY id DESC LIMIT 1
            """));

        var snapshot = await Workboard.GetWorkboardAsync(_owner, _project);
        var stillStopped = Assert.Single(snapshot!.Items, i => i.WorkItemId == item.WorkItemId);
        Assert.Equal(WorkItemStatus.NeedsYou, stillStopped.Status);
        Assert.Null(stillStopped.WorkerThreadId);
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_threads WHERE kind='Subagent'"));
        await _dispatcher.DidNotReceive().DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());

        var blocked = await Record.ExceptionAsync(() => Workboard.SpawnWorkerForWorkItemAsync(_owner, item.WorkItemId));
        Assert.Equal("approval_required", blocked?.Message);

        var needsYouEvt = Assert.Single(_publishedEvents, e => e.EventName == NoeStreamKinds.NeedsYou);
        using var doc = JsonDocument.Parse(needsYouEvt.PayloadJson);
        Assert.Equal("dismissed", doc.RootElement.GetProperty("state").GetString());
        Assert.Equal("dismiss", doc.RootElement.GetProperty("action").GetString());
        Assert.Equal(0, doc.RootElement.GetProperty("count").GetInt32());
    }

    [Fact]
    public async Task CrossWorkspaceApproval_IsRejected_WithoutMutatingRequestOrWorkItem()
    {
        var item = await Workboard.CreateWorkItemAsync(_owner, _project, new("Prod push", "Push hotfix to prod", RequiresApproval: true));
        var requestId = new RequestId("req-" + item.WorkItemId);
        _publishedEvents.Clear();

        var ok = await Adapter.AnswerAsync(_otherWorkspaceOwner, requestId, "approve");

        Assert.False(ok);
        Assert.Equal("Open", Sql($"SELECT status FROM app_needs_you WHERE id='{requestId.Value}'"));
        Assert.Equal(1L, Sql($"SELECT revision FROM app_needs_you WHERE id='{requestId.Value}'"));

        var snapshot = await Workboard.GetWorkboardAsync(_owner, _project);
        var gated = Assert.Single(snapshot!.Items, i => i.WorkItemId == item.WorkItemId);
        Assert.Equal(WorkItemStatus.NeedsYou, gated.Status);
        Assert.Null(gated.WorkerThreadId);
        Assert.DoesNotContain(_publishedEvents, e => e.EventName == NoeStreamKinds.NeedsYou);
    }

    [Theory]
    [InlineData("approve")]
    [InlineData("deny")]
    [InlineData("Looks good")]
    public async Task ViewerRole_IsDenied_WithoutMutatingRequestOrWorkItem(string answer)
    {
        var item = await Workboard.CreateWorkItemAsync(_owner, _project, new("Merge PR", "Merge release branch", RequiresApproval: true));
        var requestId = new RequestId("req-" + item.WorkItemId);
        _publishedEvents.Clear();

        var ok = await Adapter.AnswerAsync(_viewer, requestId, answer);

        Assert.False(ok);
        Assert.Equal("Open", Sql($"SELECT status FROM app_needs_you WHERE id='{requestId.Value}'"));
        Assert.Equal(1L, Sql($"SELECT revision FROM app_needs_you WHERE id='{requestId.Value}'"));

        var snapshot = await Workboard.GetWorkboardAsync(_owner, _project);
        var gated = Assert.Single(snapshot!.Items, i => i.WorkItemId == item.WorkItemId);
        Assert.Equal(WorkItemStatus.NeedsYou, gated.Status);
        Assert.Null(gated.WorkerThreadId);
        Assert.DoesNotContain(_publishedEvents, e => e.EventName == NoeStreamKinds.NeedsYou);
    }

    [Fact]
    public async Task Approval_WithPendingDependency_TransitionsToQueuedAndWakesWhenDependencyCompletes()
    {
        var prereq = await Workboard.CreateWorkItemAsync(_owner, _project, new("Run tests", "Verify unit suite", AutoSpawn: false));
        var gated = await Workboard.CreateWorkItemAsync(_owner, _project,
            new("Deploy build", "Deploy to production", DependsOnWorkItemIds: [prereq.WorkItemId], RequiresApproval: true));
        Assert.Equal(WorkItemStatus.NeedsYou, gated.Status);
        var requestId = new RequestId("req-" + gated.WorkItemId);
        _publishedEvents.Clear();

        var ok = await Adapter.AnswerAsync(_owner, requestId, "yes");

        Assert.True(ok);
        var afterApprove = (await Workboard.GetWorkboardAsync(_owner, _project))!.Items.Single(i => i.WorkItemId == gated.WorkItemId);
        Assert.Equal(WorkItemStatus.Queued, afterApprove.Status);
        Assert.Null(afterApprove.WorkerThreadId);
        Assert.Contains(_publishedEvents, e => e.EventName == NoeStreamKinds.NeedsYou);

        await Workboard.UpdateWorkItemAsync(_owner, prereq.WorkItemId, new(WorkItemStatus.Done));
        var woken = (await Workboard.GetWorkboardAsync(_owner, _project))!.Items.Single(i => i.WorkItemId == gated.WorkItemId);
        Assert.Equal(WorkItemStatus.Running, woken.Status);
        Assert.NotNull(woken.WorkerThreadId);
    }

    [Fact]
    public async Task Approval_InvokesWorkboardUpdateToQueuedThenSpawnWorkerInOrder()
    {
        var item = await Workboard.CreateWorkItemAsync(_owner, _project, new("Release", "Release build", RequiresApproval: true));
        var requestId = new RequestId("req-" + item.WorkItemId);

        var calls = new List<string>();
        var mockWorkboard = Substitute.For<INoeWorkboardService>();
        mockWorkboard.GetWorkboardAsync(_owner, _project, Arg.Any<CancellationToken>())
            .Returns(new WorkboardSnapshot(_project, "solar", _botThread, [], [item], 1, null));
        mockWorkboard.UpdateWorkItemAsync(_owner, item.WorkItemId, Arg.Any<UpdateWorkItemRequest>(), Arg.Any<CancellationToken>())
            .Returns(call =>
            {
                var req = call.Arg<UpdateWorkItemRequest>();
                calls.Add($"update:{req.Status}:{req.ExpectedRevision}");
                return item with { Status = WorkItemStatus.Queued, Revision = item.Revision + 1 };
            });
        mockWorkboard.SpawnWorkerForWorkItemAsync(_owner, item.WorkItemId, Arg.Any<CancellationToken>())
            .Returns(_ =>
            {
                calls.Add("spawn");
                return item with { Status = WorkItemStatus.Running, WorkerThreadId = new ThreadId("thr-w-1") };
            });

        var adapter = new LiveNeedsYouResponderAdapter(Store, Mutator, mockWorkboard, _broker);

        var ok = await adapter.AnswerAsync(_owner, requestId, "approve");

        Assert.True(ok);
        Assert.Equal([$"update:{WorkItemStatus.Queued}:{item.Revision}", "spawn"], calls);
    }

    [Fact]
    public async Task DecisionRequest_AnswersWithoutBrokerOrWorkboard_AndRejectsDuplicateAnswer()
    {
        Sql("""
            INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,revision,created_at_ms,updated_at_ms)
            VALUES('req-decision-1','ws-alpha','prj-solar','thr-solar-bot','Decision','Cache backend','Pick Redis or SQLite',0,'Open',1,10,10);
            """);
        var adapter = new LiveNeedsYouResponderAdapter(Store, Mutator);
        var requestId = new RequestId("req-decision-1");

        var first = await adapter.AnswerAsync(_owner, requestId, "Use SQLite WAL");
        var second = await adapter.AnswerAsync(_owner, requestId, "Actually Redis");

        Assert.True(first);
        Assert.False(second);
        Assert.Equal("Answered", Sql("SELECT status FROM app_needs_you WHERE id='req-decision-1'"));
        Assert.Equal("Use SQLite WAL", Sql("SELECT resolution FROM app_needs_you WHERE id='req-decision-1'"));
    }

    [Fact]
    public async Task ClaimedByOtherUser_AndSecretPlaintextAnswer_AreRejected()
    {
        Sql("""
            INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,claimed_by,claimed_by_name,revision,created_at_ms,updated_at_ms)
            VALUES('req-claimed-1','ws-alpha','prj-solar','thr-solar-bot','Approval','Deploy','Deploy now',0,'Claimed','usr-collab','Grace Collab',2,10,10),
                  ('req-secret-1','ws-alpha','prj-solar','thr-solar-bot','Secret','API key','Provide key',1,'Open',NULL,NULL,1,10,10);
            """);

        Assert.False(await Adapter.AnswerAsync(_owner, new RequestId("req-claimed-1"), "approve"));
        Assert.Equal("Claimed", Sql("SELECT status FROM app_needs_you WHERE id='req-claimed-1'"));

        Assert.False(await Adapter.AnswerAsync(_owner, new RequestId("req-secret-1"), "sk-live-secret"));
        Assert.Equal("Open", Sql("SELECT status FROM app_needs_you WHERE id='req-secret-1'"));

        Assert.True(await Adapter.AnswerAsync(_owner, new RequestId("req-secret-1"), "dismiss"));
        Assert.Equal("Dismissed", Sql("SELECT status FROM app_needs_you WHERE id='req-secret-1'"));
    }
}
