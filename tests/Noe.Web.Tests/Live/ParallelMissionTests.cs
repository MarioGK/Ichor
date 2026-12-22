using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class ParallelMissionTests : IDisposable
{
    private static readonly WorkspaceId Workspace = new("ws");
    private static readonly ProjectId Project = new("web");
    private static readonly ThreadId Bot = new("web-bot");
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("parallel-");
    private readonly ViewerContext _ada = new(new("user"), "Ada", "ada", Workspace, WorkspaceRole.Collaborator);
    private readonly InMemoryIdentityStore _identity = new();
    private readonly IReadOnlyWorkerResumeDispatcher _dispatcher = Substitute.For<IReadOnlyWorkerResumeDispatcher>();
    private readonly INoeRealtimeBroker _broker = Substitute.For<INoeRealtimeBroker>();
    private readonly System.Collections.Concurrent.ConcurrentQueue<string> _started = [];
    private readonly ServiceProvider _provider;
    private string DbPath => Path.Combine(_dir.FullName, "live.db");
    private WorkboardOrchestrationService Board => _provider.GetRequiredService<WorkboardOrchestrationService>();
    private INoeLiveTranscriptRecorder Recorder => _provider.GetRequiredService<INoeLiveTranscriptRecorder>();

    public ParallelMissionTests()
    {
        _dispatcher.IsConfigured.Returns(true);
        _dispatcher.DispatchUserMessageAsync(Arg.Do<LiveChatTurnRequest>(turn => _started.Enqueue(turn.ThreadId)), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));
        _identity.ExecuteAsync(tx =>
        {
            var now = DateTimeOffset.UtcNow;
            tx.PutUser(new(new(_ada.UserId, "Ada", "ada", "#abc123", now), null));
            tx.PutWorkspace(new(Workspace, "Team", _ada.UserId, "#112233", now));
            tx.PutMember(new(Workspace, _ada.UserId, _ada.Role, null, now, null));
            return 0;
        }, default).AsTask().GetAwaiter().GetResult();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<IIdentityStore>(_identity);
        services.AddNoeLiveProjections(DbPath);
        services.AddSingleton<INoeLiveChatDispatcher>(_dispatcher);
        services.AddSingleton(_broker);
        _provider = services.BuildServiceProvider();
        _provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        Sql("""
            INSERT INTO app_projects VALUES('ws','web','web','Web',NULL,'#123456','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('web-bot','ws','web','web-bot','Web Bot','Bot','Working',1,1);
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES('origin','web-bot','ws','user','user','Ada','Improve the app','send','complete',1,1);
            """);
    }

    private object? Sql(string sql)
    {
        using var db = new SqliteConnection($"Data Source={DbPath};Pooling=False");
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

    private async Task<JsonElement> CallAsync(LiveBotDelegation? delegation, string tool, string arguments)
    {
        var context = new NoeToolContext(Workspace, Project, Bot, true, _ => Task.FromResult<ViewerContext?>(_ada),
            _ => Task.CompletedTask, delegation, new CommandId("origin"));
        using var input = JsonDocument.Parse($$"""{"name":"{{tool}}","arguments":{{arguments}}}""");
        var json = await _provider.GetRequiredService<NoeToolCatalog>().InvokeAsync(context, "execute_tool", input.RootElement, default);
        return JsonDocument.Parse(json).RootElement.Clone();
    }

    private async Task<LiveBotDelegation> DelegationAsync() =>
        (await Board.OpenBotDelegationAsync(Workspace, Bot, new("origin"), default))!;

    private async Task<WorkItemSummary[]> StepsAsync() =>
        (await Board.GetWorkboardAsync(_ada, Project))!.Items.OrderBy(i => i.StepOrder).ToArray();

    private Task FinishAsync(WorkItemSummary step) =>
        Recorder.CompleteAssistantMessageAsync(step.WorkerThreadId!.Value.Value, "answer-" + step.StepOrder, step.Title + " finished.");

    /// <summary>The bot's own turn ends, then one pass of the resume service, which this provider does not host.</summary>
    private async Task WakeAsync()
    {
        Sql("UPDATE app_threads SET status='Idle' WHERE thread_id='web-bot'");
        var reports = _provider.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Query("""
            SELECT r.report_id FROM app_worker_resumes r JOIN app_messages m ON m.message_id=r.report_id WHERE r.claimed<2 ORDER BY m.seq
            """, r => r.GetString(0)));
        foreach (var report in reports)
            await _provider.GetRequiredService<LiveDispatch>().ResumeWorkerAsync(Bot.Value, report, default);
    }

    private const string Plan = """
        {"title":"Improve the app","steps":[
          {"title":"Paste images"},{"title":"Local dates","goal":"Show local dates everywhere"},{"title":"Fix sign-in"},
          {"title":"Run the tests","after":[1,2,3]},{"title":"Tell the user","owner":"bot","after":[4]}]}
        """;

    [Fact]
    public async Task PlannedStepsStartTogetherAndDependentsFollowWithoutAnotherBotTurn()
    {
        var plan = await CallAsync(await DelegationAsync(), "mission.plan", Plan);
        Assert.Equal(5, plan.GetProperty("result").GetArrayLength());

        var steps = await StepsAsync();
        Assert.All(steps, step => Assert.Equal("Improve the app", step.MissionTitle));
        Assert.Equal([WorkItemStatus.Running, WorkItemStatus.Running, WorkItemStatus.Running, WorkItemStatus.Queued, WorkItemStatus.Inbox],
            steps.Select(step => step.Status));
        Assert.Equal(steps.Take(3).Select(step => step.WorkerThreadId!.Value.Value).Order(), _started.Order());

        // A repeated call returns the same mission and starts nothing twice.
        await CallAsync(await DelegationAsync(), "mission.plan", Plan);
        Assert.Equal(3, _started.Count);

        await FinishAsync(steps[0]);
        await FinishAsync(steps[1]);
        await WakeAsync();
        Assert.Equal(3, _started.Count);
        await FinishAsync(steps[2]);
        await WakeAsync();

        steps = await StepsAsync();
        Assert.Equal(WorkItemStatus.Running, steps[3].Status);
        Assert.Equal(4, _started.Count);
        await FinishAsync(steps[3]);
        await WakeAsync();
        Assert.Equal(5, _started.Count);
        Assert.Equal(Bot.Value, _started.Last());
    }

    [Fact]
    public async Task AFailedStepWakesTheBotAndAWaitForTheStepsBehindItEnds()
    {
        await CallAsync(await DelegationAsync(), "mission.plan", """
            {"title":"Release","steps":[{"title":"Build"},{"title":"Deploy","after":[1]}]}
            """);
        var steps = await StepsAsync();
        var wait = CallAsync(await DelegationAsync(), "task_wait", $$"""{"taskIds":["{{steps[1].WorkItemId}}"]}""");
        await Task.Delay(100);
        Assert.False(wait.IsCompleted);

        await Recorder.RecordTurnErrorAsync(steps[0].WorkerThreadId!.Value.Value, "answer-1", "The build broke.");
        var result = (await wait.WaitAsync(TimeSpan.FromSeconds(20))).GetProperty("result");
        Assert.Equal("blocked", result.GetProperty("outcome").GetString());
        Assert.Equal([WorkItemStatus.Failed, WorkItemStatus.Queued], (await StepsAsync()).Select(step => step.Status));
        Assert.Single(_started);
        // The step behind it can never settle by itself, so the failure alone wakes the bot.
        await WakeAsync();
        Assert.Equal(Bot.Value, _started.Last());
    }

    [Fact]
    public async Task OneTurnStartsManyWorkersAndLateDelegationsJoinTheMission()
    {
        var delegation = await DelegationAsync();
        var steps = string.Join(',', Enumerable.Range(1, 39).Select(n => $$"""{"title":"Part {{n}}"}"""));
        await CallAsync(delegation, "mission.plan", $$"""{"title":"Big change","steps":[{{steps}}]}""");
        Assert.Equal(39, _started.Count);

        var last = await CallAsync(delegation, "delegate_task", """{"title":"One more","task":"Do the last part"}""");
        Assert.Equal("One more", last.GetProperty("result").GetProperty("title").GetString());
        var added = (await StepsAsync()).Last();
        Assert.Equal(("One more", "Big change", 40), (added.Title, added.MissionTitle, added.StepOrder));
        Assert.Equal(40, _started.Count);

        // Two-digit slots must still lead back to the turn that delegated them.
        foreach (var step in await StepsAsync()) await FinishAsync(step);
        Assert.Equal(40L, Sql("SELECT count(*) FROM app_worker_resumes WHERE source_id='origin'"));
    }

    [Theory]
    [InlineData("""{"title":"Loop","steps":[{"title":"A","after":[1]}]}""")]
    [InlineData("""{"title":"Forward","steps":[{"title":"A","after":[2]},{"title":"B"}]}""")]
    [InlineData("""{"steps":[{"title":"A"}]}""")]
    [InlineData("""{"title":"Owner","steps":[{"title":"A","owner":"nobody"}]}""")]
    public async Task InvalidPlansStartNothing(string plan)
    {
        Assert.True((await CallAsync(await DelegationAsync(), "mission.plan", plan)).TryGetProperty("error", out _));
        Assert.Empty(await StepsAsync());
        Assert.Empty(_started);
    }

    [Fact]
    public async Task PlansWithWorkersNeedDelegationAuthority() =>
        Assert.True((await CallAsync(null, "mission.plan", Plan)).TryGetProperty("error", out _));

    [Fact]
    public async Task TextPlanUsesItsHeadingAsTheTitleInsteadOfTheFirstStep()
    {
        await CallAsync(null, "mission.plan", """{"plan":"Fix sign-in and verify\nInspect the flow\nAdd a test"}""");
        var steps = await StepsAsync();
        Assert.Equal(["Inspect the flow", "Add a test"], steps.Select(step => step.Title));
        Assert.All(steps, step => Assert.Equal("Fix sign-in and verify", step.MissionTitle));
    }

    [Fact]
    public async Task ToolActivityReplacesTheStartingLineAndReachesTheBrowser()
    {
        await CallAsync(await DelegationAsync(), "mission.plan", """{"title":"One","steps":[{"title":"A"}]}""");
        var step = Assert.Single(await StepsAsync());
        Assert.Equal("Starting worker", step.LiveStatusLine);
        var worker = step.WorkerThreadId!.Value.Value;

        await Recorder.RecordToolAsync(worker, "edit_file", "Started");
        var active = Assert.Single(await StepsAsync());
        Assert.Equal("Editing files", active.LiveStatusLine);
        await _broker.Received(1).PublishLocalAsync(Arg.Is<NoeRealtimeEvent>(e => e.PayloadJson.Contains("Editing files")), Arg.Any<CancellationToken>());

        // Neither the end of the tool nor an immediate repeat writes the item again.
        await Recorder.RecordToolAsync(worker, "edit_file", "Completed");
        await Recorder.RecordToolAsync(worker, "edit_file", "Started");
        Assert.Equal(active.Revision, Assert.Single(await StepsAsync()).Revision);
    }
}
