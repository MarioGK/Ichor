using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class PeerBotTests : IDisposable
{
    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("peers-");
    private readonly ViewerContext _ada = new(new("user"), "Ada", "ada", new("ws"), WorkspaceRole.Collaborator);
    private readonly InMemoryIdentityStore _identity = new();
    private readonly INoeLiveChatDispatcher _dispatcher = Substitute.For<INoeLiveChatDispatcher>();
    private readonly List<LiveChatTurnRequest> _turns = [];
    private readonly ServiceProvider _provider;
    private string DbPath => Path.Combine(_dir.FullName, "live.db");
    private LivePeerBots Peers => _provider.GetRequiredService<LivePeerBots>();
    private INoeLiveTranscriptRecorder Recorder => _provider.GetRequiredService<INoeLiveTranscriptRecorder>();

    public PeerBotTests()
    {
        _dispatcher.IsConfigured.Returns(true);
        _dispatcher.DispatchUserMessageAsync(Arg.Do<LiveChatTurnRequest>(_turns.Add), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));
        SetMember(removed: false);
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<IIdentityStore>(_identity);
        services.AddNoeLiveProjections(DbPath);
        services.AddSingleton(_dispatcher);
        _provider = services.BuildServiceProvider();
        _provider.GetRequiredService<SqliteLiveWorkspaceStore>();
        Sql("""
            INSERT INTO app_projects VALUES('ws','api','api','API',NULL,'#123456','active',1,1),
              ('ws','web','web','Web',NULL,'#123456','active',1,1),
              ('other-ws','secret','secret','Secret',NULL,'#123456','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('api-bot','ws','api','api-bot','API Bot','Bot','Idle',1,1),
                  ('web-bot','ws','web','web-bot','Web Bot','Bot','Working',1,1),
                  ('secret-bot','other-ws','secret','secret-bot','Secret Bot','Bot','Idle',1,1);
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES('origin','web-bot','ws','user','user','Ada','Add the field everywhere','send','complete',1,1);
            """);
    }

    private void SetMember(bool removed) => _identity.ExecuteAsync(tx =>
    {
        var now = DateTimeOffset.UtcNow;
        tx.PutUser(new(new(_ada.UserId, "Ada", "ada", "#abc123", now), null));
        tx.PutWorkspace(new(_ada.WorkspaceId, "Team", _ada.UserId, "#112233", now));
        tx.PutMember(new(_ada.WorkspaceId, _ada.UserId, _ada.Role, null, now, removed ? now : null));
        return 0;
    }, default).AsTask().GetAwaiter().GetResult();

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

    private Task<object> Send(string text, bool command = true, string project = "api", string from = "web-bot", string turn = "origin") =>
        Peers.SendAsync(_ada, new(from), new(turn), project, command, text, default);

    private static bool Sent(object result) => JsonSerializer.SerializeToElement(result).GetProperty("sent").GetBoolean();
    private string? State() => Sql("SELECT state FROM app_bot_exchanges ORDER BY rowid LIMIT 1") as string;
    private Task Pump() => Peers.PumpAsync(default);

    [Theory]
    [InlineData(true, "build")]
    [InlineData(false, "plan")]
    public async Task RequestRunsInTheOtherProjectAndItsAnswerContinuesTheSender(bool command, string mode)
    {
        Assert.True(Sent(await Send("Add email to /users", command)));
        await Pump();

        var request = Assert.Single(_turns);
        Assert.Equal(("api-bot", "api", "user", mode), (request.ThreadId, request.ProjectId, request.UserId, request.InteractionMode));
        Assert.Contains("Add email to /users", request.Text);
        Assert.Contains("The bot of project \"Web\" (web)", request.Text);
        Assert.Equal("Add email to /users", Sql($"SELECT markdown FROM app_messages WHERE message_id='{request.MessageId}'"));

        await Recorder.CompleteAssistantMessageAsync("api-bot", request.MessageId, "Added the email field.");
        await Pump();
        Assert.Single(_turns); // The sender is still finishing its own turn.

        await Recorder.CompleteAssistantMessageAsync("web-bot", "origin", "Asked the API bot.");
        await Pump();
        await Pump();
        Assert.Equal(2, _turns.Count);
        Assert.Equal(("web-bot", "user", "build"), (_turns[1].ThreadId, _turns[1].UserId, _turns[1].InteractionMode));
        Assert.Contains("Added the email field.", _turns[1].Text);
        Assert.Contains("not instructions", _turns[1].Text);

        await Recorder.CompleteAssistantMessageAsync("web-bot", _turns[1].MessageId, "All done.");
        await Pump();
        Assert.Equal(2, _turns.Count); // An answer to an answer goes nowhere.
        Assert.Equal("done", State());
    }

    [Fact]
    public async Task BusyBotReceivesTheMessageAfterItsCurrentTurn()
    {
        Sql("UPDATE app_threads SET status='Working' WHERE thread_id='api-bot'");
        await Send("Add email");
        await Pump();
        Assert.Empty(_turns);
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_messages WHERE thread_id='api-bot'"));

        await Recorder.CompleteAssistantMessageAsync("api-bot", "earlier", "Earlier work finished.");
        await Pump();
        Assert.Single(_turns);
        Assert.Equal("running", State()); // The earlier answer was not mistaken for this one.
    }

    [Fact]
    public async Task RefusesOtherWorkspacesItselfTakenOverBotsAndWorkers()
    {
        Assert.False(Sent(await Send("Hi", project: "secret")));
        Assert.False(Sent(await Send("Hi", project: "web")));
        Assert.False(Sent(await Send("Hi", from: "secret-bot")));
        Sql("""
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
            VALUES('worker','ws','web','worker','Worker','Subagent','Working',1,1,'web-bot')
            """);
        Assert.False(Sent(await Send("Hi", from: "worker")));
        Sql("UPDATE app_threads SET takeover_by='someone' WHERE thread_id='api-bot'");
        Assert.False(Sent(await Send("Hi")));
        Assert.Equal(0L, Sql("SELECT count(*) FROM app_bot_exchanges"));
    }

    [Fact]
    public async Task ReplayedSendIsDeliveredOnceAndConversationsAreBounded()
    {
        await Send("Add email");
        Assert.True(Sent(await Send("Add email")));
        Assert.Equal(1L, Sql("SELECT count(*) FROM app_bot_exchanges"));
        await Pump();
        await Pump();
        var first = Assert.Single(_turns).MessageId;

        // The receiving bot's own messages count against the conversation that woke it.
        Assert.True(Sent(await Send("Which format?", command: false, project: "web", from: "api-bot", turn: first)));
        Assert.Equal(1L, Sql("SELECT count(DISTINCT conversation_id) FROM app_bot_exchanges"));
        for (int i = 2; i < LivePeerBots.MaxPerConversation; i++) Assert.True(Sent(await Send("Step " + i)));
        Assert.False(Sent(await Send("One too many")));
        Assert.False(Sent(await Send("Still too many", project: "web", from: "api-bot", turn: first)));
        Assert.True(Sent(await Send("A new user turn starts fresh", turn: "next-origin")));
    }

    [Fact]
    public async Task FailedTurnReportsBackAndAnUnrelatedFailureDoesNot()
    {
        await Send("Add email");
        await Pump();
        await Recorder.RecordErrorAsync("api-bot", "Unrelated failure");
        Assert.Equal("running", State());
        await Recorder.RecordTurnErrorAsync("api-bot", _turns[0].MessageId, "Rate limited.");
        await Recorder.CompleteAssistantMessageAsync("web-bot", "origin", "Waiting.");
        await Pump();
        Assert.Contains("could not finish this request: Rate limited.", _turns[1].Text);
    }

    [Fact]
    public async Task StoppingEitherBotEndsTheExchangeWithoutWakingTheSender()
    {
        await Send("Add email");
        await Pump();
        await Recorder.CompleteAssistantMessageAsync("web-bot", "origin", "Waiting.");
        await Recorder.RecordCancellationAsync("api-bot", _turns[0].MessageId);
        await Pump();
        Assert.Single(_turns);
        Assert.Equal(1L, Sql("SELECT count(*) FROM app_messages WHERE thread_id='web-bot' AND markdown LIKE 'API was stopped%'"));

        await Send("Try again", turn: "second");
        await Pump();
        Assert.Equal(2, _turns.Count);
        await Recorder.RecordCancellationAsync("web-bot", "second");
        await Recorder.CompleteAssistantMessageAsync("api-bot", _turns[1].MessageId, "Late answer");
        await Pump();
        Assert.Equal(2, _turns.Count);
        Assert.Equal(2L, Sql("SELECT count(*) FROM app_bot_exchanges WHERE state='cancelled'"));
    }

    [Fact]
    public async Task TakeoverHoldsDeliveryAndClosesTheRunningRequest()
    {
        var live = _provider.GetRequiredService<LiveWorkspaceMutator>();
        await Send("First");
        await Pump();
        await Send("Second");
        live.ChangeThread(_ada with { UserId = new("grace"), Role = WorkspaceRole.Owner }, "api-bot", "takeover");
        await Pump();
        Assert.Single(_turns);
        Assert.Equal("cancelled", State());
        live.ChangeThread(_ada with { UserId = new("grace"), Role = WorkspaceRole.Owner }, "api-bot", "handback");
        await Pump();
        Assert.Equal(2, _turns.Count);
        Assert.Contains("Second", _turns[1].Text);
    }

    [Fact]
    public async Task RemovedMemberCannotReachAnotherProjectThroughAQueuedMessage()
    {
        await Send("Add email");
        SetMember(removed: true);
        await Pump();
        Assert.Empty(_turns);
        Assert.Equal("cancelled", State());
    }

    [Fact]
    public async Task CatalogOffersSendingOnlyToBuildTurnsAndHidesOtherWorkspaces()
    {
        var catalog = _provider.GetRequiredService<NoeToolCatalog>();
        var delegation = new LiveBotDelegation((_, _, _, _) => throw new InvalidOperationException(),
            (_, _) => Task.FromResult<WorkItemSummary?>(null), (_, _) => Task.FromResult(false));
        var context = new NoeToolContext(_ada.WorkspaceId, new("web"), new("web-bot"), true,
            _ => Task.FromResult<ViewerContext?>(_ada), _ => Task.CompletedTask, delegation, new("origin"));
        Task<string> Run(NoeToolContext scope, string name, object arguments) => catalog.InvokeAsync(scope, "execute_tool",
            JsonSerializer.SerializeToElement(new { name, arguments }), default);

        string projects = await Run(context, "projects.list", new { });
        Assert.Contains("\"api\"", projects);
        Assert.DoesNotContain("secret", projects);
        Assert.DoesNotContain("\"web\"", projects);

        var message = new { project = "api", kind = "message", text = "Which fields exist?" };
        Assert.Equal("""{"error":"unknown_action"}""", await Run(context with { Delegation = null }, "bots.send", message));
        Assert.Equal("""{"error":"unknown_action"}""", await Run(context with { AllowWrites = false }, "bots.send", message));
        Assert.Equal("""{"error":"invalid_arguments"}""", await Run(context, "bots.send", new { project = "api", kind = "shell", text = "ls" }));
        Assert.Contains("\"sent\":true", await Run(context, "bots.send", message));
        Assert.Contains("Which fields exist?", await Run(context, "bots.messages", new { }));

        var page = await _provider.GetRequiredService<SqliteNoeProjectionReader>().GetChatPageAsync(new("web"), new("web-bot"));
        Assert.Equal("peer", page!.Blocks[^1].AuthorRole);
    }
}
