using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

/// <summary>A bot waits for its workers without polling, and reads every result exactly once.</summary>
public sealed class BotWaitTests : IDisposable
{
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(20);
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("bot-wait-");
    private readonly ViewerContext _ada = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Collaborator);
    private readonly IReadOnlyWorkerResumeDispatcher _dispatcher = Substitute.For<IReadOnlyWorkerResumeDispatcher>();
    private readonly List<LiveChatTurnRequest> _turns = [];
    private readonly ServiceProvider _provider;
    private string DbPath => Path.Combine(_dir.FullName, "live.db");
    private INoeLiveTranscriptRecorder Recorder => _provider.GetRequiredService<INoeLiveTranscriptRecorder>();
    private LiveChatTurnRequest[] BotTurns => [.. _turns.Where(t => t.ThreadId == "bot")];

    public BotWaitTests()
    {
        _dispatcher.IsConfigured.Returns(true);
        _dispatcher.DispatchUserMessageAsync(Arg.Do<LiveChatTurnRequest>(_turns.Add), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));
        var identity = new InMemoryIdentityStore();
        identity.ExecuteAsync(tx =>
        {
            var now = DateTimeOffset.UtcNow;
            tx.PutUser(new(new(_ada.UserId, "Ada", "ada", "#abc123", now), null));
            tx.PutWorkspace(new(_ada.WorkspaceId, "Team", _ada.UserId, "#112233", now));
            tx.PutMember(new(_ada.WorkspaceId, _ada.UserId, _ada.Role, null, now, null));
            return 0;
        }, default).AsTask().GetAwaiter().GetResult();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<IIdentityStore>(identity);
        services.AddNoeLiveProjections(DbPath);
        services.AddSingleton<INoeLiveChatDispatcher>(_dispatcher);
        _provider = services.BuildServiceProvider();
        _provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        Sql("""
            INSERT INTO app_projects VALUES('ws','project','web','Web',NULL,'#123456','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('bot','ws','project','bot','Web Bot','Bot','Working',1,1);
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES('origin','bot','ws','user','user','Ada','Review everything','send','complete',1,1);
            """);
    }

    [Fact]
    public async Task TheBotConversationShowsResultsAndErrorsButNoToolRows()
    {
        var context = await OpenAsync();
        var docs = await DelegateAsync(context, "Docs");
        for (var i = 0; i < 120; i++) await Recorder.RecordToolAsync("bot", "search", "Completed");
        await Recorder.RecordToolAsync(docs.Worker, "search", "Completed");
        await Recorder.RecordTurnErrorAsync(docs.Worker, "run-docs", "Provider quota reached.");
        await Recorder.RecordTurnErrorAsync("bot", "origin", "The connection was lost.");

        using var scope = _provider.CreateScope();
        var reader = scope.ServiceProvider.GetRequiredService<Noe.Abstractions.Ui.INoeProjectionReader>();
        var bot = (await reader.GetChatPageAsync(new("project"), new("bot"), limit: 100))!.Blocks;
        Assert.Contains(bot, b => b.ContentMarkdown == "Review everything");
        Assert.Contains(bot, b => b.AuthorRole == "system" && b.ContentMarkdown.Contains("Provider quota reached."));
        Assert.Contains(bot, b => b.AuthorRole == "error" && b.ContentMarkdown == "The connection was lost.");
        Assert.DoesNotContain(bot, b => b.AuthorRole == "tool" || b.AuthorLabel == "search");
        var worker = (await reader.GetChatPageAsync(new("project"), new(docs.Worker), limit: 100))!.Blocks;
        Assert.Contains(worker, b => b.AuthorRole == "tool" && b.AuthorLabel == "search");
    }

    [Fact]
    public async Task ATurnThatContinuesAfterARestartKeepsItsWorkersAndStartsNewOnes()
    {
        var docs = await DelegateAsync(await OpenAsync(), "Docs");

        var continued = await OpenAsync(); // Same message, new process.
        var tests = await DelegateAsync(continued, "Tests");
        Assert.NotEqual(docs.Worker, tests.Worker);

        var wait = RunAsync(continued, "task_wait", new { });
        await Recorder.CompleteAssistantMessageAsync(tests.Worker, "run-tests", "Tests pass.");
        await Task.Delay(100);
        Assert.False(wait.IsCompleted);
        await Recorder.CompleteAssistantMessageAsync(docs.Worker, "run-docs", "Docs are fine.");
        Assert.Equal(2, (await wait.WaitAsync(Limit)).GetProperty("tasks").GetArrayLength());
    }

    [Fact]
    public async Task OneWaitReturnsEveryResultAndNoneOfThemStartsAnotherTurn()
    {
        var context = await OpenAsync();
        var docs = await DelegateAsync(context, "Docs");
        var tests = await DelegateAsync(context, "Tests");

        var wait = RunAsync(context, "task_wait", new { });
        await Recorder.CompleteAssistantMessageAsync(docs.Worker, "run-docs", "Docs are fine.");
        await Task.Delay(100);
        Assert.False(wait.IsCompleted); // The second worker still runs.
        await Recorder.RecordTurnErrorAsync(tests.Worker, "run-tests", "Provider quota reached.");

        var result = await wait.WaitAsync(Limit);
        Assert.Equal("settled", result.GetProperty("outcome").GetString());
        Assert.Equal(["Done", "Failed"], result.GetProperty("tasks").EnumerateArray().Select(t => t.GetProperty("status").GetString()));
        Assert.Contains("Docs are fine.", result.GetRawText());
        Assert.Contains("Provider quota reached.", result.GetRawText());
        Assert.DoesNotContain("assignment for Docs", result.GetRawText()); // The bot wrote it. Do not pay for it again.

        await Recorder.CompleteAssistantMessageAsync("bot", "origin", "Both handled.");
        await DrainAsync();
        Assert.Empty(BotTurns);
    }

    [Fact]
    public async Task WaitForAnyReturnsTheFirstResultAndKeepsTheOtherWorkerPending()
    {
        var context = await OpenAsync();
        var docs = await DelegateAsync(context, "Docs");
        var tests = await DelegateAsync(context, "Tests");

        var wait = RunAsync(context, "task_wait", new { any = true });
        await Recorder.CompleteAssistantMessageAsync(tests.Worker, "run-tests", "Tests pass.");
        var tasks = (await wait.WaitAsync(Limit)).GetProperty("tasks").EnumerateArray().ToArray();
        Assert.Equal(["Running", "Done"], tasks.Select(t => t.GetProperty("status").GetString()));

        // The turn ends without the slow worker. Only its result wakes the bot.
        await Recorder.CompleteAssistantMessageAsync("bot", "origin", "Tests pass. Docs are still running.");
        await DrainAsync();
        Assert.Empty(BotTurns);
        await Recorder.CompleteAssistantMessageAsync(docs.Worker, "run-docs", "Docs are fine.");
        await DrainAsync();
        var turn = Assert.Single(BotTurns);
        Assert.Contains("Docs are fine.", turn.Text);
        Assert.DoesNotContain("run-tests", turn.Text);
    }

    [Fact]
    public async Task WorkersOfOneRequestWakeAnIdleBotOnceIncludingFailures()
    {
        var context = await OpenAsync();
        var docs = await DelegateAsync(context, "Docs");
        var tests = await DelegateAsync(context, "Tests");
        await Recorder.CompleteAssistantMessageAsync("bot", "origin", "Two workers are on it.");

        await Recorder.CompleteAssistantMessageAsync(docs.Worker, "run-docs", "Docs are fine.");
        await DrainAsync();
        Assert.Empty(BotTurns);
        await Recorder.RecordTurnErrorAsync(tests.Worker, "run-tests", "Provider quota reached.");
        await DrainAsync();
        await DrainAsync();

        var turn = Assert.Single(BotTurns);
        Assert.Equal("plan", turn.InteractionMode);
        Assert.Contains("Docs are fine.", turn.Text);
        Assert.Contains("Provider quota reached.", turn.Text);
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_worker_resumes WHERE claimed<2"));
    }

    [Fact]
    public async Task ATurnCanStartTenWorkersAndOneWakeUpCarriesEveryReport()
    {
        var context = await OpenAsync();
        List<string> workers = [];
        for (int i = 1; i <= LiveBotDelegation.MaxTasks; i++) workers.Add((await DelegateAsync(context, $"Part {i}")).Worker);
        var refused = await RunAsync(context, "delegate_task", new { title = "Extra", task = "More" });
        Assert.False(refused.GetProperty("started").GetBoolean());
        Assert.Contains("already started 10 workers", refused.GetProperty("reason").GetString());

        await Recorder.CompleteAssistantMessageAsync("bot", "origin", "Ten workers are on it.");
        // The two-digit slot finishes first and must still wait for the others.
        for (int i = workers.Count - 1; i >= 0; i--)
        {
            Assert.Empty(BotTurns);
            await Recorder.CompleteAssistantMessageAsync(workers[i], $"run-{i}", $"Finding number {i + 1}.");
            await DrainAsync();
        }
        var turn = Assert.Single(BotTurns);
        for (int i = 1; i <= workers.Count; i++) Assert.Contains($"Finding number {i}.", turn.Text);
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_worker_resumes WHERE claimed<2"));
    }

    [Fact]
    public async Task ANewUserMessageOrASteerEndsTheWaitWhileWorkersKeepRunning()
    {
        var context = await OpenAsync();
        await DelegateAsync(context, "Docs");

        bool steering = false;
        context.Delegation!.AttachSteering(() => steering);
        var steered = RunAsync(context, "task_wait", new { });
        await Task.Delay(100);
        Assert.False(steered.IsCompleted);
        steering = true;
        context.Delegation.Wake();
        Assert.Equal("user_message", (await steered.WaitAsync(Limit)).GetProperty("outcome").GetString());
        steering = false;

        var wait = RunAsync(context, "task_wait", new { });
        await Task.Delay(100);
        Assert.False(wait.IsCompleted);
        Sql("""
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES('next','bot','ws','user','user','Ada','Also check the logo','send','complete',2,2);
            INSERT INTO app_pending_dispatches VALUES('next');
            """);
        await _provider.GetRequiredService<LiveDispatch>().SubmitAsync("bot", "next", default);
        var result = await wait.WaitAsync(Limit);
        Assert.Equal("user_message", result.GetProperty("outcome").GetString());
        Assert.Contains("Finish this turn now", result.GetProperty("next").GetString());
        Assert.Equal("Running", result.GetProperty("tasks")[0].GetProperty("status").GetString());
    }

    [Fact]
    public async Task WaitStopsWithTheTurnAndRefusesForeignTasks()
    {
        var context = await OpenAsync();
        Assert.Equal("nothing_to_wait_for", (await RunAsync(context, "task_wait", new { })).GetProperty("outcome").GetString());
        Assert.Equal("unknown_task",
            (await RunAsync(context, "task_wait", new { taskIds = new[] { "delegation-other-1" } })).GetProperty("outcome").GetString());

        await DelegateAsync(context, "Docs");
        using var stop = new CancellationTokenSource();
        var wait = RunAsync(context, "task_wait", new { }, stop.Token);
        await stop.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => wait.WaitAsync(Limit));
    }

    private async Task<NoeToolContext> OpenAsync()
    {
        var delegation = await _provider.GetRequiredService<WorkboardOrchestrationService>()
            .OpenBotDelegationAsync(_ada.WorkspaceId, new("bot"), new("origin"), default);
        return new(_ada.WorkspaceId, new("project"), new("bot"), true, _ => Task.FromResult<ViewerContext?>(_ada),
            _ => Task.CompletedTask, Assert.IsType<LiveBotDelegation>(delegation), new("origin"));
    }

    private async Task<(string Task, string Worker)> DelegateAsync(NoeToolContext context, string title)
    {
        var id = (await RunAsync(context, "delegate_task", new { title, task = "assignment for " + title })).GetProperty("taskId").GetString()!;
        return (id, Assert.IsType<string>(Sql($"SELECT worker_thread_id FROM app_work_items WHERE work_item_id='{id}'")));
    }

    private async Task<JsonElement> RunAsync(NoeToolContext context, string name, object arguments, CancellationToken ct = default) =>
        JsonDocument.Parse(await _provider.GetRequiredService<NoeToolCatalog>().InvokeAsync(context, "execute_tool",
            JsonSerializer.SerializeToElement(new { name, arguments }), ct)).RootElement.GetProperty("result");

    /// <summary>One pass of the resume service, which this provider does not host.</summary>
    private async Task DrainAsync()
    {
        var reports = _provider.GetRequiredService<SqliteLiveWorkspaceStore>().Read(db => db.Query("""
            SELECT r.report_id FROM app_worker_resumes r JOIN app_messages m ON m.message_id=r.report_id WHERE r.claimed<2 ORDER BY m.seq
            """, r => r.GetString(0)));
        foreach (var report in reports)
            await _provider.GetRequiredService<LiveDispatch>().ResumeWorkerAsync("bot", report, default);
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
}
