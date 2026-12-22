using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Execution.Admission;
using Noe.Host.Agents;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Web.Projections.Live;
using NSubstitute;

namespace Noe.UnitTests.Host;

public sealed class NativeAgentEngineTests : IDisposable
{
    private static readonly WorkspaceId TeamA = new("team-a");
    private static readonly WorkspaceId TeamB = new("team-b");
    private const string KeyA = "sk-team-a-0123456789";
    private const string KeyB = "sk-team-b-9876543210";

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-native-agents-");
    private readonly ScriptedModel _model = new();
    private readonly INoeTeamSubscriptionService _teams = Substitute.For<INoeTeamSubscriptionService>();
    private readonly NoeAgentSessionStore _store;
    private readonly NoeAgentTools _tools = new(new MarkerRedactor());
    private readonly NoeAgentCompactor _compactor;
    private readonly NoeAgentLoop _loop;
    private readonly NoeAgentEngine _engine;
    private readonly string _repo;

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task OwnerTurnPublishesOnlyWhereRepositoryWorkIsAllowed(bool allowed)
    {
        using var fixture = new BotAutoDeployTests.GitFixture();
        await fixture.InitializeAsync();
        await File.WriteAllTextAsync(Path.Combine(_root.FullName, "auto-deploy.json"),
            JsonSerializer.Serialize(new { workspace = TeamA.Value, project = "project", checkout = fixture.Checkout, origin = fixture.Origin }));
        var owner = new ViewerContext(new("owner"), "Owner", "owner", TeamA, WorkspaceRole.Owner);
        var context = new NoeToolContext(TeamA, new("project"), new("thr-1"), true,
            _ => Task.FromResult<ViewerContext?>(owner), _ => Task.CompletedTask);

        _model.Script(ScriptedModel.Events(
            new NoeModelEvent.ToolCall("c1", "write_file", """{"path":"@bot/plans/next.md","content":"plan"}"""),
            new NoeModelEvent.ToolCall("c2", "write_file", """{"path":"requested.txt","content":"new content"}"""),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse)));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("Updated"),
            new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        var before = await fixture.GitAsync(fixture.Origin, "rev-parse", "main");
        var engine = new NoeAgentEngine(_teams, _model, _store, _loop, _compactor) { PublishFromThisProcess = allowed };
        var result = await engine.RunAsync(Request("Update the project") with
            { WorkingDirectory = fixture.Checkout, ToolContext = context }, Ct);

        Assert.True(result.Succeeded);
        if (!allowed)
        {
            Assert.DoesNotContain("Published ", result.Outcome!.Output);
            Assert.Equal(before, await fixture.GitAsync(fixture.Origin, "rev-parse", "main"));
            Assert.False(Directory.Exists(Path.Combine(_root.FullName, "worktrees")));
            return;
        }
        Assert.Contains("Published ", result.Outcome!.Output);
        Assert.Equal("new content", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
        Assert.Equal("requested.txt", (await fixture.GitAsync(fixture.Origin, "diff", "--name-only", "main^", "main")).Trim());
        var root = BotFilePaths.Resolve(_root.FullName, TeamA, new("project"));
        Assert.Equal("plan", await File.ReadAllTextAsync(Path.Combine(root, "plans", "next.md")));
    }

    [Theory]
    [InlineData("""{"command":["/nonexistent/ssh","runner"]}""")]
    [InlineData("""{"command":["false"]}""")]
    [InlineData("""{"command":[]}""")]
    [InlineData("not json")]
    public async Task AnUnavailableWorkMachineNeverFallsBackToTheServer(string config)
    {
        await File.WriteAllTextAsync(Path.Combine(_root.FullName, "agent-runner.json"), config);
        _model.Script(ScriptedModel.Events(
            new NoeModelEvent.ToolCall("c1", "write_file", """{"path":"a.txt","content":"changed"}"""),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse)));
        var context = new NoeToolContext(TeamA, new("project"), new("thr-1"), true,
            _ => Task.FromResult<ViewerContext?>(null), _ => Task.CompletedTask);

        foreach (var tools in new[] { context, null })
        {
            var result = await _engine.RunAsync(Request("Edit", run: tools is null ? "run-2" : "run-1") with { ToolContext = tools }, Ct);
            Assert.False(result.Succeeded);
            Assert.Equal(NoeAgentEngine.RunnerUnavailable, result.Code);
        }
        Assert.Equal("alpha\nbeta\n", await File.ReadAllTextAsync(Path.Combine(_repo, "a.txt")));
    }

    [Fact]
    public async Task ProjectBotFilesArePersistentAndWorkspaceScoped()
    {
        ProjectId project = new("project-one");
        var root = BotFilePaths.Resolve(_root.FullName, TeamA, project);
        var authority = new NoeToolAuthority(_repo, true, _ => Task.CompletedTask, [], BotRoot: root);
        Task<NoeToolResult> Call(NoeToolAuthority toolAuthority, string name, object args) =>
            _tools.ExecuteAsync(toolAuthority, name, JsonSerializer.Serialize(args), default);

        Assert.False((await Call(authority, "write_file", new { path = "@bot/plans/next.md", content = "next step" })).IsError);
        Assert.False(Directory.Exists(Path.Combine(_repo, "@bot")));
        Assert.Contains("@bot/plans/next.md", (await Call(authority, "list_files", new { path = "@bot" })).Content);
        Assert.Contains("next step", (await Call(authority, "read_file", new { path = "@bot/plans/next.md" })).Content);
        Assert.True((await Call(authority with { BotRoot = BotFilePaths.Resolve(_root.FullName, TeamB, project) },
            "read_file", new { path = "@bot/plans/next.md" })).IsError);
        Assert.True((await Call(authority, "read_file", new { path = "@bot/../outside" })).IsError);
        Assert.True((await Call(authority with { AllowWrites = false }, "write_file",
            new { path = "@bot/plans/next.md", content = "outside authority" })).IsError);
        if (!OperatingSystem.IsWindows())
        {
            File.CreateSymbolicLink(Path.Combine(root, "outside.md"), Path.Combine(_repo, "missing.md"));
            Assert.True((await Call(authority, "write_file", new { path = "@bot/outside.md", content = "outside" })).IsError);
            Assert.False(File.Exists(Path.Combine(_repo, "missing.md")));
        }
    }

    public NativeAgentEngineTests()
    {
        _store = new(Path.Combine(_root.FullName, "agents"));
        _compactor = new(_store, _model);
        _loop = new(_model, _tools, _store, _compactor);
        _engine = new(_teams, _model, _store, _loop, _compactor);
        _repo = Directory.CreateDirectory(Path.Combine(_root.FullName, "repo")).FullName;
        File.WriteAllText(Path.Combine(_repo, "a.txt"), "alpha\nbeta\n");
        Teams(TeamA, Provider(TeamA, "local", KeyA, "m1", "m2"));
        Teams(TeamB, Provider(TeamB, "other", KeyB, "m9"));
    }

    public void Dispose()
    {
        _timeout.Dispose();
        _root.Delete(true);
    }

    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));
    private CancellationToken Ct => _timeout.Token;

    private static ResolvedTeamProviderConfig Provider(WorkspaceId team, string key, string? secret, string model,
        params string[] more) =>
        new("sub-" + key, team, key, "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, secret,
            "http://127.0.0.1:1/v1/", model, [model, .. more]);

    private void Teams(WorkspaceId team, params ResolvedTeamProviderConfig[] providers) =>
        _teams.ResolveTeamProvidersAsync(team, Arg.Any<CancellationToken>()).Returns(providers);

    private NoeRunRequest Request(string text, string run = "run-1", WorkspaceId? team = null, bool writes = true,
        string? model = null, INoeAgentObserver? observer = null) =>
        new(team ?? TeamA, new ThreadId("thr-1"), run, [NoeChatMessage.UserText(text)], _repo, ModelId: model,
            AllowWrites: writes, Observer: observer);

    [Fact]
    public async Task OrdinaryWritableRunCannotInvokeDelegationTools()
    {
        NoeToolAuthority authority = new(_repo, true, _ => Task.CompletedTask, []);
        var start = await _tools.ExecuteAsync(authority, "delegate_task",
            """{"title":"Review","task":"Review the project"}""", default);
        var status = await _tools.ExecuteAsync(authority, "task_status", """{"taskId":"delegation-id"}""", default);
        Assert.True(start.IsError);
        Assert.True(status.IsError);
        var cancel = await _tools.ExecuteAsync(authority, "task_cancel", """{"taskId":"delegation-id"}""", default);
        Assert.True(cancel.IsError);
        Assert.Contains("unavailable", start.Content);
        Assert.Contains("unavailable", status.Content);
    }

    [Theory]
    [InlineData(true, 9)]
    [InlineData(false, 6)]
    public async Task NativeRunAdvertisesCatalogAndOnlyPermittedFileTools(bool writes, int expectedCount)
    {
        var context = new NoeToolContext(TeamA, new("project"), new("thr-1"), writes,
            _ => Task.FromResult<ViewerContext?>(null), _ => Task.CompletedTask);
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("Done"),
            new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var result = await _engine.RunAsync(Request("List tools", writes: writes) with { ToolContext = context }, Ct);
        Assert.True(result.Succeeded);

        var names = Assert.Single(_model.Requests).Tools.Select(tool => tool.Name).ToArray();
        Assert.Equal(expectedCount, names.Length);
        Assert.Contains("search_tool", names);
        Assert.Contains("explain_tool", names);
        Assert.Contains("execute_tool", names);
        Assert.DoesNotContain("delegate_task", names);
        Assert.Equal(writes, names.Contains("write_file"));
        Assert.Equal(writes, names.Contains("edit_file"));
        Assert.DoesNotContain("repo_publish", names);
    }

    [Fact]
    public async Task NativeRunCannotInvokeCatalogWithoutScopedAuthority()
    {
        var authority = NoeToolAuthority.ReadOnly(_repo);
        var result = await _tools.ExecuteAsync(authority, "execute_tool", """{"name":"threads.list","arguments":{}}""", Ct);
        Assert.True(result.IsError);
        Assert.Contains("unavailable", result.Content);
    }

    [Fact]
    public async Task TurnStreamsTextRunsToolsAndJournalsEveryStep()
    {
        _model.Script(ScriptedModel.Events(new NoeModelEvent.ToolCall("call_1", "read_file", """{"path":"a.txt"}"""),
            new NoeModelEvent.Usage(10, 2, 0, 0), new NoeModelEvent.Completed(NoeStopReason.ToolUse)));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("Do"), new NoeModelEvent.TextDelta("ne"),
            new NoeModelEvent.Usage(20, 3, 5, 0, 0.01m), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        var observer = new RecordingObserver();

        var result = await _engine.RunAsync(Request("read a.txt", observer: observer), Ct);

        Assert.True(result.Succeeded);
        Assert.Equal(("local", "m1"), (result.ProviderKey, result.ModelId));
        Assert.Equal("Done", result.Outcome!.Output);
        Assert.Equal(new NoeAgentUsage(30, 5, 5, 0, 0.01m), result.Outcome.Usage);
        Assert.Equal(["tool:read_file", "done:read_file:True", "text:Do", "text:ne"],
            observer.Events.Where(e => !e.StartsWith("usage", StringComparison.Ordinal)));
        Assert.Equal(2, observer.Events.Count(e => e.StartsWith("usage", StringComparison.Ordinal)));

        // The second call sees the tool's result; the credential is the workspace's own.
        var second = _model.Requests[1];
        Assert.Equal(KeyA, second.Credential.Value);
        var toolResult = Assert.IsType<NoeContentPart.ToolResult>(Assert.Single(second.Messages[^1].Parts));
        Assert.Contains("1\talpha", toolResult.Content);
        Assert.Contains(second.Tools, t => t.Name == "write_file");

        // Replay from disk reproduces the exact history.
        var replayed = _store.Load(TeamA, new("thr-1"))!;
        Assert.Equal([NoeChatRole.User, NoeChatRole.Assistant, NoeChatRole.Tool, NoeChatRole.Assistant],
            replayed.Messages.Select(m => m.Role));
        Assert.Equal("run-1", replayed.LastRunId);
    }

    [Fact]
    public void ReplayIgnoresATornTailAndClosesToolCallsACrashLeftOpen()
    {
        var session = _store.Create(TeamA, new("thr-crash"), "local", "m1", _repo);
        _store.Append(session, [NoeChatMessage.UserText("go"), new NoeChatMessage(NoeChatRole.Assistant,
            [new NoeContentPart.Text("Reading"), new NoeContentPart.ToolCall("c1", "read_file", "{}")])]);
        var journal = Directory.GetFiles(_store.WorkspaceRoot(TeamA), "*.jsonl", SearchOption.AllDirectories).Single();
        File.AppendAllText(journal, """{"t":"m","message":{"r":"t","p":[{"k":"r","id":""" + "\n");

        var replayed = _store.Load(TeamA, new("thr-crash"))!;

        Assert.Equal(3, replayed.Messages.Count);
        var closed = Assert.IsType<NoeContentPart.ToolResult>(Assert.Single(replayed.Messages[2].Parts));
        Assert.Equal(("c1", true), (closed.CallId, closed.IsError));

        // A journal copied under another workspace is refused, never adopted.
        var foreign = Path.Combine(_store.WorkspaceRoot(TeamB), "threads", Path.GetFileName(journal));
        Directory.CreateDirectory(Path.GetDirectoryName(foreign)!);
        File.Copy(journal, foreign);
        Assert.Throws<InvalidDataException>(() => _store.Load(TeamB, new("thr-crash")));
    }

    [Fact]
    public void ModelSelectionPrefersTurnThenThreadPinThenWorkspaceDefault()
    {
        var providers = new[]
        {
            new NoeTeamModelProvider(TeamA, "cli", "codex-cli", TeamSubscriptionKind.CodexCli, null, "c", ["c"], NoeModelCredential.None, false),
            new NoeTeamModelProvider(TeamA, "local", "openai-chat", TeamSubscriptionKind.ApiKey, null, "m1", ["m1", "m2"], NoeModelCredential.None, true),
        };
        var pinned = _store.Create(TeamA, new("thr-pin"), "local", "m2", _repo);

        Assert.Equal("m1", NoeAgentEngine.Select(providers, null, null, null).Model);
        Assert.Equal("m2", NoeAgentEngine.Select(providers, null, null, pinned).Model);
        Assert.Equal("m1", NoeAgentEngine.Select(providers, "local", "m1", pinned).Model);
        Assert.Equal("model_unavailable", NoeAgentEngine.Select(providers, "local", "gpt-x", null).Error);
        Assert.Equal("provider_unsupported", NoeAgentEngine.Select(providers, "cli", null, null).Error);
        Assert.Equal("provider_not_configured", NoeAgentEngine.Select(providers, "gone", null, null).Error);
    }

    [Fact]
    public async Task WorkspacesNeverShareCredentialsJournalsOrBindings()
    {
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("a"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        Assert.True((await _engine.RunAsync(Request("hi"), Ct)).Succeeded);

        Assert.Equal((KeyA, TeamA), (Assert.Single(_model.Requests).Credential.Value, _model.Requests[0].Endpoint.WorkspaceId));
        Assert.NotNull(_engine.GetState(TeamA, new("thr-1")));
        Assert.Null(_engine.GetState(TeamB, new("thr-1")));
        Assert.DoesNotContain(Directory.EnumerateFiles(_store.Root, "*.jsonl", SearchOption.AllDirectories),
            f => !f.StartsWith(_store.WorkspaceRoot(TeamA), StringComparison.Ordinal));
        Assert.Equal("m9", (await _engine.GetReadinessAsync(TeamB, Ct)).DefaultModel);

        // A resolver that hands back another workspace's subscription fails closed.
        Teams(TeamB, Provider(TeamA, "local", KeyA, "m1"));
        await Assert.ThrowsAsync<InvalidOperationException>(() => _engine.ResolveProvidersAsync(TeamB, Ct));
    }

    [Fact]
    public async Task OneRunPerThreadAndInterruptCancelsOnlyTheExactRun()
    {
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _model.Script((_, ct) => Hang(started, ct));
        var first = _engine.RunAsync(Request("long task"), Ct);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10), Ct);

        Assert.Equal(NoeRunAdmission.Busy, (await _engine.RunAsync(Request("again", "run-2"), Ct)).Admission);
        var state = _engine.GetState(TeamA, new("thr-1"))!;
        Assert.Equal("run-1", state.Target.RunId);
        Assert.True(_engine.HasActiveRun(TeamA, new("thr-1")));
        Assert.False(_engine.HasActiveRun(TeamB, new("thr-1")));
        Assert.False(_engine.Steer(new("thr-1"), state.Target with { RunId = "run-x" }, "nope"));
        Assert.False(await _engine.InterruptAsync(new("thr-1"), state.Target with { RunId = "run-x" }, Ct));

        Assert.True(await _engine.InterruptAsync(new("thr-1"), state.Target, Ct));
        var result = await first.WaitAsync(TimeSpan.FromSeconds(10), Ct);

        Assert.Equal(NoeRunStatus.Cancelled, result.Outcome!.Status);
        Assert.Null(_engine.GetState(TeamA, new("thr-1"))!.Target.RunId);
        Assert.False(_engine.HasActiveRun(TeamA, new("thr-1")));
        var last = _store.Load(TeamA, new("thr-1"))!.Messages[^1];
        Assert.Equal("partial\n\n[interrupted]", Assert.IsType<NoeContentPart.Text>(Assert.Single(last.Parts)).Value);

        static async IAsyncEnumerable<NoeModelEvent> Hang(TaskCompletionSource started, [EnumeratorCancellation] CancellationToken ct)
        {
            yield return new NoeModelEvent.TextDelta("partial");
            started.TrySetResult();
            await Task.Delay(Timeout.Infinite, ct);
        }
    }

    [Fact]
    public async Task SteeringIsDeliveredBeforeTheNextModelCall()
    {
        var steering = new ConcurrentQueue<string>();
        _model.Script((_, _) =>
        {
            steering.Enqueue("also check beta");
            return ScriptedModel.Events(new NoeModelEvent.ToolCall("c1", "list_files", "{}"),
                new NoeModelEvent.Completed(NoeStopReason.ToolUse));
        });
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("ok"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        var session = _store.Create(TeamA, new("thr-steer"), "local", "m1", _repo);

        var outcome = await _loop.RunAsync(Context(session, steering: steering), [NoeChatMessage.UserText("look")], Ct);

        Assert.Equal(NoeRunStatus.Completed, outcome.Status);
        var steer = _model.Requests[1].Messages[^1];
        Assert.Equal((NoeChatRole.User, "also check beta"),
            (steer.Role, Assert.IsType<NoeContentPart.Text>(Assert.Single(steer.Parts)).Value));
    }

    [Fact]
    public async Task ContextOverflowCompactsOnceAndRetries()
    {
        var session = _store.Create(TeamA, new("thr-long"), "local", "m1", _repo);
        for (var i = 0; i < 4; i++)
            _store.Append(session, [NoeChatMessage.UserText($"question {i}"), NoeChatMessage.AssistantText($"answer {i}")]);
        _model.Script((_, _) => throw new NoeModelException(NoeModelErrorKind.ContextOverflow, "too long"));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("SUMMARY of earlier work"),
            new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("fits now"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var outcome = await _loop.RunAsync(Context(session, pinned: "Pinned soul"), [NoeChatMessage.UserText("next")], Ct);

        Assert.Equal((NoeRunStatus.Completed, "fits now"), (outcome.Status, outcome.Output));
        Assert.Empty(_model.Requests[1].Tools);
        Assert.Contains("SUMMARY of earlier work", _model.Requests[2].SystemPrompt);
        Assert.Contains("Pinned soul", _model.Requests[2].SystemPrompt);
        var replayed = _store.Load(TeamA, new("thr-long"))!;
        Assert.Equal(1, replayed.Compactions);
        Assert.StartsWith("SUMMARY of earlier work", replayed.Summary);
        Assert.Contains("Pinned soul", replayed.Summary);
        Assert.Equal(NoeChatRole.User, replayed.Messages[0].Role);
        Assert.True(replayed.Messages.Count < 10);

        // A second overflow in the same turn fails instead of looping.
        _model.Script((_, _) => throw new NoeModelException(NoeModelErrorKind.ContextOverflow, "too long"));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("S2"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        _model.Script((_, _) => throw new NoeModelException(NoeModelErrorKind.ContextOverflow, "too long"));
        var failed = await _loop.RunAsync(Context(replayed), [NoeChatMessage.UserText("more")], Ct);
        Assert.Equal((NoeRunStatus.Failed, NoeModelErrorKind.ContextOverflow), (failed.Status, failed.Error));
    }

    [Fact]
    public async Task BotTurnsHaveNoStepCap()
    {
        const int steps = 200;
        var (dispatcher, transcript, _) = Dispatcher();
        for (var i = 0; i < steps; i++) _model.Script(ToolStep($"c{i}"));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("all done"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var result = await dispatcher.SubmitAsync(Admitted("cmd-long", new NoeAgentCommandPayload(Prompt: "keep going")), Ct);

        Assert.Equal(SessionBridgeStatus.Accepted, result.Status);
        Assert.Equal(steps + 1, _model.Requests.Count);
        await transcript.DidNotReceive().RecordTurnErrorAsync(Arg.Any<string>(), Arg.Any<string>(), Arg.Any<string>(), Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task LongTurnCompactsItsOwnOlderStepsEveryTimeTheWindowFills()
    {
        void Overflow(string summary)
        {
            _model.Script((_, _) => throw new NoeModelException(NoeModelErrorKind.ContextOverflow, "too long"));
            _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta(summary), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        }

        for (var i = 0; i < 4; i++) _model.Script(ToolStep($"a{i}"));
        Overflow("FIRST summary");
        for (var i = 0; i < 4; i++) _model.Script(ToolStep($"b{i}"));
        Overflow("SECOND summary");
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("finished"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var result = await _engine.RunAsync(Request("the original request"), Ct);

        Assert.Equal((NoeRunStatus.Completed, "finished"), (result.Outcome!.Status, result.Outcome.Output));
        var last = _model.Requests[^1];
        Assert.Contains("SECOND summary", last.SystemPrompt);
        // The request stays verbatim and exactly once, followed by whole steps only.
        Assert.Equal("the original request", Assert.IsType<NoeContentPart.Text>(Assert.Single(last.Messages[0].Parts)).Value);
        Assert.Equal([NoeChatRole.User, NoeChatRole.Assistant, NoeChatRole.Tool], last.Messages.Select(m => m.Role));
        Assert.Equal("b3", Assert.IsType<NoeContentPart.ToolCall>(Assert.Single(last.Messages[1].Parts)).Id);

        var replayed = _store.Load(TeamA, new("thr-1"))!;
        Assert.Equal(2, replayed.Compactions);
        Assert.Equal(last.Messages.Select(m => m.Role).Append(NoeChatRole.Assistant), replayed.Messages.Select(m => m.Role));
        Assert.Equal("the original request", Assert.IsType<NoeContentPart.Text>(Assert.Single(replayed.Messages[0].Parts)).Value);
    }

    [Fact]
    public async Task WaitingForAWorkerUsesNoModelCallsAndASteerEndsTheWait()
    {
        var identity = new InMemoryIdentityStore();
        await identity.ExecuteAsync(tx =>
        {
            var now = DateTimeOffset.UtcNow;
            tx.PutUser(new(new(new("user"), "Ada", "ada", "#abc123", now), null));
            tx.PutWorkspace(new(TeamA, "Team", new("user"), "#112233", now));
            tx.PutMember(new(TeamA, new("user"), WorkspaceRole.Owner, null, now, null));
            return 0;
        }, Ct);
        var chat = Substitute.For<INoeLiveChatDispatcher>();
        chat.IsConfigured.Returns(true);
        chat.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>()).Returns(new LiveChatDispatchResult(true));
        var database = Path.Combine(_root.FullName, "live.db");
        await using var services = new ServiceCollection().AddLogging().AddSingleton<IIdentityStore>(identity)
            .AddNoeLiveProjections(database).AddSingleton(chat).BuildServiceProvider();
        services.GetRequiredService<SqliteLiveWorkspaceStore>();
        await using (var db = new SqliteConnection($"Data Source={database};Pooling=False"))
        {
            await db.OpenAsync(Ct);
            await using var seed = db.CreateCommand();
            seed.CommandText = """
                INSERT INTO app_projects VALUES('team-a','project','web','Web',NULL,'#123456','active',1,1);
                INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                VALUES('thr-1','team-a','project','bot','Bot','Bot','Working',1,1);
                INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                VALUES('run-1','thr-1','team-a','user','user','Ada','Review','send','complete',1,1);
                """;
            await seed.ExecuteNonQueryAsync(Ct);
        }
        var delegation = await services.GetRequiredService<WorkboardOrchestrationService>()
            .OpenBotDelegationAsync(TeamA, new("thr-1"), new("run-1"), Ct);
        var owner = new ViewerContext(new("user"), "Ada", "ada", TeamA, WorkspaceRole.Owner);
        var context = new NoeToolContext(TeamA, new("project"), new("thr-1"), true,
            _ => Task.FromResult<ViewerContext?>(owner), _ => Task.CompletedTask, delegation, new("run-1"));
        var tools = new NoeAgentTools(new MarkerRedactor(), services.GetRequiredService<NoeToolCatalog>());
        var engine = new NoeAgentEngine(_teams, _model, _store, new(_model, tools, _store, _compactor), _compactor);

        IAsyncEnumerable<NoeModelEvent> Execute(string id, string arguments) => ScriptedModel.Events(
            new NoeModelEvent.ToolCall(id, "execute_tool", arguments), new NoeModelEvent.Completed(NoeStopReason.ToolUse));
        _model.Script(Execute("c1", """{"name":"delegate_task","arguments":{"title":"Docs","task":"Review the docs"}}"""));
        _model.Script(Execute("c2", """{"name":"task_wait","arguments":{}}"""));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("on it"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var run = engine.RunAsync(Request("Review") with { Delegation = delegation, ToolContext = context }, Ct);
        while (_model.Calls < 2) await Task.Delay(10, Ct);
        await Task.Delay(300, Ct);
        Assert.False(run.IsCompleted);
        Assert.Equal(2, _model.Calls);

        Assert.True(engine.Steer(new("thr-1"), engine.GetState(TeamA, new("thr-1"))!.Target, "also check the logo"));
        var result = await run.WaitAsync(TimeSpan.FromSeconds(20), Ct);

        Assert.Equal("on it", result.Outcome!.Output);
        Assert.Equal(3, _model.Calls);
        var sent = _model.Requests[^1].Messages;
        Assert.Contains("user_message", Assert.IsType<NoeContentPart.ToolResult>(Assert.Single(sent[^2].Parts)).Content);
        Assert.Equal("also check the logo", Assert.IsType<NoeContentPart.Text>(Assert.Single(sent[^1].Parts)).Value);
    }

    private static IAsyncEnumerable<NoeModelEvent> ToolStep(string id) => ScriptedModel.Events(
        new NoeModelEvent.ToolCall(id, "read_file", """{"path":"a.txt"}"""), new NoeModelEvent.Completed(NoeStopReason.ToolUse));

    [Fact]
    public async Task CredentialRotationWaitsForRunsThatStartedWithTheOldKey()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _model.Script((_, ct) => Gate(started, release, ct));
        var run = _engine.RunAsync(Request("hi"), Ct);
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10), Ct);

        var rotation = _engine.InvalidateWorkspaceAsync(TeamA);
        await Task.Delay(50, Ct);
        Assert.False(rotation.IsCompleted);
        Assert.Null(_engine.CurrentReadiness(TeamA));
        release.SetResult();
        await rotation.WaitAsync(TimeSpan.FromSeconds(10), Ct);
        Assert.True((await run).Succeeded);

        static async IAsyncEnumerable<NoeModelEvent> Gate(TaskCompletionSource started, TaskCompletionSource release,
            [EnumeratorCancellation] CancellationToken ct)
        {
            started.TrySetResult();
            await release.Task.WaitAsync(ct);
            yield return new NoeModelEvent.TextDelta("done");
            yield return new NoeModelEvent.Completed(NoeStopReason.EndTurn);
        }
    }

    [Theory]
    [InlineData("../outside.txt", "inside the working directory")]
    [InlineData("/etc/passwd", "inside the working directory")]
    [InlineData(".github/workflows/ci.yml", "protected path")]
    [InlineData(".git/config", "inside .git")]
    [InlineData("link/x.txt", "Symbolic links")]
    public async Task WritesStayInsideTheRootAndOutsideProtectedPaths(string path, string refusal)
    {
        Directory.CreateSymbolicLink(Path.Combine(_repo, "link"), _root.FullName);
        var authority = new NoeToolAuthority(_repo, true, _ => Task.CompletedTask, []);

        var result = await _tools.ExecuteAsync(authority, "write_file",
            JsonSerializer.Serialize(new { path, content = "x" }), Ct);

        Assert.True(result.IsError);
        Assert.Contains(refusal, result.Content);
        Assert.False(File.Exists(Path.Combine(_root.FullName, "outside.txt")));
        Assert.False(File.Exists(Path.Combine(_root.FullName, "x.txt")));
    }

    [Fact]
    public async Task WritesRequireAuthorityScopeAndFenceAndOutputIsRedacted()
    {
        var fenced = 0;
        var authority = new NoeToolAuthority(_repo, true, _ => { fenced++; return Task.CompletedTask; }, [KeyA], ["src/**"]);
        var write = await _tools.ExecuteAsync(authority, "write_file", """{"path":"src/b.txt","content":"KEY=sk-team-a-0123456789 VAULTMARKER"}""", Ct);
        Assert.False(write.IsError, write.Content);
        Assert.Equal(1, fenced);
        Assert.Contains("outside this run's write scope",
            (await _tools.ExecuteAsync(authority, "write_file", """{"path":"a.txt","content":"x"}""", Ct)).Content);

        var read = await _tools.ExecuteAsync(authority, "read_file", """{"path":"src/b.txt"}""", Ct);
        Assert.DoesNotContain(KeyA, read.Content);
        Assert.DoesNotContain("VAULTMARKER", read.Content);
        Assert.Contains("[redacted]", read.Content);

        var lost = authority with { RequireWriteAsync = _ => throw new UnauthorizedAccessException(), WriteScope = null };
        var refused = await _tools.ExecuteAsync(lost, "edit_file", """{"path":"a.txt","old_text":"alpha","new_text":"gamma"}""", Ct);
        Assert.Contains("no longer holds write authority", refused.Content);
        Assert.Contains("read-only", (await _tools.ExecuteAsync(NoeToolAuthority.ReadOnly(_repo), "write_file",
            """{"path":"c.txt","content":"x"}""", Ct)).Content);
        Assert.Equal("alpha\nbeta\n", File.ReadAllText(Path.Combine(_repo, "a.txt")));
    }

    [Fact]
    public async Task OutboxTurnStreamsIntoTheTranscriptAndPlanModeIsReadOnly()
    {
        var (dispatcher, transcript, fence) = Dispatcher();
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("Hel"), new NoeModelEvent.TextDelta("lo"),
            new NoeModelEvent.Usage(7, 2, 3, 0), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var result = await dispatcher.SubmitAsync(Admitted("cmd-1", new NoeAgentCommandPayload(Prompt: "hi",
            InteractionMode: "plan", ReasoningEffort: "high")), Ct);

        Assert.Equal((SessionBridgeStatus.Accepted, "cmd-1"), (result.Status, result.RunId));
        Assert.DoesNotContain(_model.Requests[0].Tools, t => t.Name is "write_file" or "edit_file");
        Assert.Equal("high", _model.Requests[0].ReasoningEffort);
        await transcript.Received().AppendAssistantDeltaAsync("thr-1", "cmd-1", "Hel", Arg.Any<CancellationToken>());
        await transcript.Received().AppendAssistantDeltaAsync("thr-1", "cmd-1", "lo", Arg.Any<CancellationToken>());
        await transcript.Received().RecordUsageAsync("thr-1", "m1", 10, 2, 3, 0, Arg.Any<CancellationToken>());
        await transcript.Received().CompleteAssistantMessageAsync("thr-1", "cmd-1", null, Arg.Any<CancellationToken>());
        Assert.Equal(0, fence.Calls);

        // A build turn may write, and every write re-checks thread ownership at the admitted epoch.
        _model.Script(ScriptedModel.Events(new NoeModelEvent.ToolCall("c1", "write_file", """{"path":"n.txt","content":"x"}"""),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse)));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("wrote"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        Assert.Equal(SessionBridgeStatus.Accepted,
            (await dispatcher.SubmitAsync(Admitted("cmd-2", new NoeAgentCommandPayload(Prompt: "write")), Ct)).Status);
        Assert.Equal((1, new OwnerEpoch(3)), (fence.Calls, fence.LastEpoch));
        Assert.True(File.Exists(Path.Combine(_repo, "n.txt")));
    }

    [Fact]
    public async Task OutboxRejectsStaleEpochsAndReportsOnlySafeFailures()
    {
        var (dispatcher, transcript, _) = Dispatcher();
        var stale = Admitted("cmd-s", new NoeAgentCommandPayload(Prompt: "hi")) with { OwnerEpoch = new(4) };
        Assert.Equal("stale_epoch", (await dispatcher.SubmitAsync(stale, Ct)).Code);
        Assert.Empty(_model.Requests);

        _model.Script((_, _) => throw new NoeModelException(NoeModelErrorKind.Auth, "401 for key " + KeyA));
        var failed = await dispatcher.SubmitAsync(Admitted("cmd-f", new NoeAgentCommandPayload(Prompt: "hi")), Ct);

        Assert.Equal((SessionBridgeStatus.Failed, "Auth"), (failed.Status, failed.Code));
        await transcript.Received().RecordTurnErrorAsync("thr-1", "cmd-f",
            Arg.Is<string>(s => s.Contains("Authentication failed") && !s.Contains(KeyA)), Arg.Any<CancellationToken>());

        var unknown = await dispatcher.SubmitAsync(Admitted("cmd-m", new NoeAgentCommandPayload(Prompt: "hi", ModelId: "not-enabled")), Ct);
        Assert.Equal("model_unavailable", unknown.Code);
        Assert.Equal(SessionBridgeStatus.NotFound, (await dispatcher.SubmitAsync(Admitted("cmd-i",
            new NoeAgentCommandPayload(Target: new("s", "run-x")), ThreadCommandKind.Interrupt), Ct)).Status);
    }

    [Fact]
    public async Task RedeliveredTurnsNeverRepeatInputOrAnswerTwice()
    {
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("first answer"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        Assert.True((await _engine.RunAsync(Request("hi"), Ct)).Succeeded);

        // The outbox lost the receipt and redelivers the same command to a fresh engine (a restart).
        var restarted = new NoeAgentEngine(_teams, _model, _store, _loop, _compactor);
        var replay = await restarted.RunAsync(Request("hi"), Ct);
        Assert.Equal((NoeRunStatus.Completed, "first answer"), (replay.Outcome!.Status, replay.Outcome.Output));
        Assert.Single(_model.Requests);
        Assert.Equal(2, _store.Load(TeamA, new("thr-1"))!.Messages.Count);

        // A crash after a tool call: the redelivered run continues from the journal with the input once.
        var thread = new ThreadId("thr-crash");
        var session = _store.Create(TeamA, thread, "local", "m1", _repo);
        _store.BeginRun(session, "run-c", [NoeChatMessage.UserText("list")]);
        _store.Append(session, new NoeChatMessage(NoeChatRole.Assistant, [new NoeContentPart.ToolCall("c1", "list_files", "{}")]));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("continued"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        var resumed = await new NoeAgentEngine(_teams, _model, _store, _loop, _compactor)
            .RunAsync(Request("list", "run-c") with { Thread = thread }, Ct);

        Assert.Equal("continued", resumed.Outcome!.Output);
        var history = _model.Requests[^1].Messages;
        Assert.Single(history, m => m.Role == NoeChatRole.User);
        Assert.True(Assert.IsType<NoeContentPart.ToolResult>(Assert.Single(history[2].Parts)).IsError);
        Assert.True(restarted.Detach(new("thr-1")));
        Assert.NotNull(restarted.GetState(TeamA, new("thr-1")));
    }

    [Fact]
    public async Task ManualCompactionKeepsPinnedMemoryAndSkipsBelowTheWatermark()
    {
        var session = _store.Create(TeamA, new("thr-bot"), "local", "m1", _repo);
        for (var i = 0; i < 4; i++)
            _store.Append(session, [NoeChatMessage.UserText($"q{i}"), NoeChatMessage.AssistantText($"a{i}")]);

        Assert.False(await _engine.CompactAsync(TeamA, new("thr-bot"), null, onlyIfNeeded: true, "soul", Ct));
        Assert.Empty(_model.Requests);

        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("summary"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        var restarted = new NoeAgentEngine(_teams, _model, _store, _loop, _compactor);
        Assert.True(await restarted.CompactAsync(TeamA, new("thr-bot"), null, onlyIfNeeded: false, "Pinned soul", Ct));
        Assert.Contains("Pinned soul", _store.Load(TeamA, new("thr-bot"))!.Summary);
    }

    [Fact]
    public async Task BackgroundCompactionPreservesNewerTurnsAcrossProviderHandoff()
    {
        Teams(TeamA, Provider(TeamA, "local", KeyA, "m1"), Provider(TeamA, "next", KeyB, "m2"));
        var thread = new ThreadId("thr-1");
        var session = _store.Create(TeamA, thread, "local", "m1", _repo);
        _store.Append(session,
            [NoeChatMessage.UserText("older request"), NoeChatMessage.AssistantText("older answer"),
             NoeChatMessage.UserText("prior request"), NoeChatMessage.AssistantText("prior answer")]);

        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        async IAsyncEnumerable<NoeModelEvent> Summarize([EnumeratorCancellation] CancellationToken ct)
        {
            started.SetResult();
            await release.Task.WaitAsync(ct);
            yield return new NoeModelEvent.TextDelta("Summary of older work");
            yield return new NoeModelEvent.Completed(NoeStopReason.EndTurn);
        }

        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("first answer"),
            new NoeModelEvent.Usage(100_000, 10, 0, 0), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        _model.Script((_, ct) => Summarize(ct));
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("second answer"),
            new NoeModelEvent.Completed(NoeStopReason.EndTurn)));

        try
        {
            Assert.True((await _engine.RunAsync(Request("first request"), Ct)).Succeeded);
            await started.Task.WaitAsync(Ct);

            var switched = await _engine.RunAsync(Request("second request", "run-2", model: "m2") with
                { ProviderKey = "next" }, Ct);
            Assert.True(switched.Succeeded);
            Assert.Equal(("next", "m2"), (switched.ProviderKey, switched.ModelId));
            var handoff = _model.Requests[2];
            Assert.Equal(KeyB, handoff.Credential.Value);
            Assert.Contains(handoff.Messages.SelectMany(m => m.Parts).OfType<NoeContentPart.Text>(),
                p => p.Value == "first answer");

            release.SetResult();
            while (_engine.GetState(TeamA, thread)?.Compactions == 0)
                await Task.Delay(10, Ct);

            var restored = _store.Load(TeamA, thread)!;
            Assert.Equal(1, restored.Compactions);
            Assert.Equal("Summary of older work", restored.Summary);
            Assert.Equal(("next", "m2"), (restored.ProviderKey, restored.ModelId));
            Assert.Equal("second answer", Assert.IsType<NoeContentPart.Text>(restored.Messages[^1].Parts[0]).Value);
            var journal = Directory.GetFiles(_store.WorkspaceRoot(TeamA), "*.jsonl", SearchOption.AllDirectories).Single();
            Assert.Contains("older request", File.ReadAllText(journal));

            _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("third answer"),
                new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
            var restarted = new NoeAgentEngine(_teams, _model, _store, _loop, _compactor);
            Assert.True((await restarted.RunAsync(Request("third request", "run-3"), Ct)).Succeeded);
            Assert.Equal("next", _model.Requests[^1].Endpoint.ProviderKey);
            Assert.Contains("Summary of older work", _model.Requests[^1].SystemPrompt);
            Assert.Contains(_model.Requests[^1].Messages.SelectMany(m => m.Parts).OfType<NoeContentPart.Text>(),
                part => part.Value == "second answer");
        }
        finally { release.TrySetResult(); }
    }

    [Fact]
    public async Task LostModelConnectionIsRetriedAndOnlyThenReported()
    {
        var loop = new NoeAgentLoop(_model, _tools, _store, _compactor) { RetryDelays = [TimeSpan.Zero, TimeSpan.Zero] };
        var engine = new NoeAgentEngine(_teams, _model, _store, loop, _compactor);
        static async IAsyncEnumerable<NoeModelEvent> Cut()
        {
            await Task.Yield();
            yield return new NoeModelEvent.TextDelta("half an ans");
            throw new NoeModelException(NoeModelErrorKind.Transient, "exited with code 143");
        }

        _model.Script(Cut());
        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("whole answer"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        var recovered = await engine.RunAsync(Request("hi"), Ct);
        Assert.Equal((NoeRunStatus.Completed, "whole answer"), (recovered.Outcome!.Status, recovered.Outcome.Output));
        Assert.Single(_model.Requests[1].Messages); // The cut answer never reaches the model again.

        for (var i = 0; i < 3; i++) _model.Script(Cut());
        var failed = await engine.RunAsync(Request("again", "run-2"), Ct);
        Assert.Equal((NoeRunStatus.Failed, NoeModelErrorKind.Transient), (failed.Outcome!.Status, failed.Outcome.Error));
        Assert.Equal(5, _model.Calls);
        Assert.DoesNotContain("credentials", NoeAgentSessionDispatcher.FailureMessage("Transient"));

        _model.Script((_, _) => throw new NoeModelException(NoeModelErrorKind.Auth, "no"));
        await engine.RunAsync(Request("third", "run-3"), Ct);
        Assert.Equal(6, _model.Calls);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task HostShutdownRequeuesTheTurnAndTheNextProcessFinishesIt(bool cliDiesFirst)
    {
        using var stopping = new CancellationTokenSource();
        var (dispatcher, transcript, _) = Dispatcher(stopping.Token);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _model.Script(ScriptedModel.Events(new NoeModelEvent.ToolCall("c1", "read_file", """{"path":"a.txt"}"""),
            new NoeModelEvent.Completed(NoeStopReason.ToolUse)));
        _model.Script((_, ct) => Hang(ct));
        async IAsyncEnumerable<NoeModelEvent> Hang([System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            yield return new NoeModelEvent.TextDelta("I will ");
            started.TrySetResult();
            // A container stop signals every process, so the CLI can end just before this host hears about it.
            if (cliDiesFirst) throw new NoeModelException(NoeModelErrorKind.Transient, "exited with code 143");
            await Task.Delay(Timeout.Infinite, ct);
        }

        var command = Admitted("cmd-1", new NoeAgentCommandPayload(Prompt: "do it"));
        var turn = dispatcher.SubmitAsync(command, Ct);
        await started.Task.WaitAsync(Ct);
        await stopping.CancelAsync();

        Assert.Equal(SessionBridgeStatus.Busy, (await turn).Status);
        await transcript.DidNotReceiveWithAnyArgs().RecordTurnErrorAsync(default!, default!, default!, default);
        await transcript.DidNotReceiveWithAnyArgs().RecordCancellationAsync(default!, default!, default);

        _model.Script(ScriptedModel.Events(new NoeModelEvent.TextDelta("done"), new NoeModelEvent.Completed(NoeStopReason.EndTurn)));
        var next = new NoeAgentEngine(_teams, _model, _store, _loop, _compactor);
        var threads = Substitute.For<INoeAgentThreadDirectory>();
        threads.GetWorkspace(Arg.Any<ThreadId>()).Returns(TeamA);
        threads.TryGetRepository(Arg.Any<ThreadId>(), out Arg.Any<string?>()).Returns(call => { call[1] = _repo; return true; });
        var result = await new NoeAgentSessionDispatcher(next, threads, new Fence(), transcript).SubmitAsync(command, Ct);

        Assert.Equal(SessionBridgeStatus.Accepted, result.Status);
        var history = _model.Requests[^1].Messages;
        Assert.Single(history, m => m.Parts.Any(p => p is NoeContentPart.Text { Value: "do it" }));
        Assert.Single(history, m => m.Role == NoeChatRole.Tool); // The finished step is not repeated.
        Assert.NotEqual(NoeChatRole.Assistant, history[^1].Role);
    }

    [Fact]
    public async Task FileToolsApplySeveralEditsAtOnceDeleteFilesAndSurviveSlowPatterns()
    {
        var authority = new NoeToolAuthority(_repo, true, _ => Task.CompletedTask, []);
        Task<NoeToolResult> Run(string tool, string args) => _tools.ExecuteAsync(authority, tool, args, Ct);

        var half = await Run("edit_file", """{"path":"a.txt","edits":[{"old_text":"alpha","new_text":"one"},{"old_text":"missing","new_text":"x"}]}""");
        Assert.True(half.IsError);
        Assert.Contains("edit 2", half.Content);
        Assert.Equal("alpha\nbeta\n", File.ReadAllText(Path.Combine(_repo, "a.txt")));
        Assert.False((await Run("edit_file", """{"path":"a.txt","edits":[{"old_text":"alpha","new_text":"one"},{"old_text":"beta","new_text":"two"}]}""")).IsError);
        Assert.Equal("one\ntwo\n", File.ReadAllText(Path.Combine(_repo, "a.txt")));

        File.WriteAllText(Path.Combine(_repo, "slow.txt"), new string('a', 50_000) + "!\n");
        File.WriteAllText(Path.Combine(_repo, "z.txt"), "needle\n");
        // The lookahead forces the backtracking engine, which gives up on slow.txt.
        var search = await Run("search", """{"pattern":"(?=n)needle|^(a+)+$"}""");
        Assert.False(search.IsError, search.Content);
        Assert.Contains("z.txt:1: needle", search.Content);
        Assert.Contains("1 files were skipped", search.Content);

        Assert.False((await Run("delete_file", """{"path":"z.txt"}""")).IsError);
        Assert.False(File.Exists(Path.Combine(_repo, "z.txt")));
        Assert.True((await Run("delete_file", """{"path":"docker/x"}""")).IsError);
        Assert.Contains("unavailable", (await Run("repo_publish", """{"message":"x"}""")).Content);
    }

    private (NoeAgentSessionDispatcher, INoeLiveTranscriptRecorder, Fence) Dispatcher(CancellationToken hostStopping = default)
    {
        var threads = Substitute.For<INoeAgentThreadDirectory>();
        threads.GetWorkspace(Arg.Any<ThreadId>()).Returns(TeamA);
        threads.TryGetRepository(Arg.Any<ThreadId>(), out Arg.Any<string?>())
            .Returns(call => { call[1] = _repo; return true; });
        var transcript = Substitute.For<INoeLiveTranscriptRecorder>();
        var fence = new Fence();
        return (new(_engine, threads, fence, transcript, hostStopping: hostStopping), transcript, fence);
    }

    private static AdmittedCommand Admitted(string id, NoeAgentCommandPayload payload, ThreadCommandKind kind = ThreadCommandKind.Turn)
    {
        var command = ThreadCommand.Create(new(id), new("thr-1"), new(3), kind, DeliveryMode.Queue, true,
            JsonSerializer.Serialize(payload, NoeJsonConventions.Options), DateTimeOffset.UtcNow);
        return new(command, new(3), new(1), ThreadCommand.LaneFor(kind), 1, null, DateTimeOffset.UtcNow);
    }

    private NoeRunContext Context(NoeAgentSession session, ConcurrentQueue<string>? steering = null, string? pinned = null) =>
        new(session, new("local", "openai-chat", TeamSubscriptionKind.OpenAiCompatibleEndpoint, null, "m1"),
            new(KeyA), "system", new(_repo, true, _ => Task.CompletedTask, [KeyA]), NullAgentObserver.Instance, new(),
            steering, pinned);

    private sealed class Fence : INoeAgentOwnershipFence
    {
        public int Calls;
        public OwnerEpoch LastEpoch;

        public Task RequireAsync(ThreadId thread, OwnerEpoch epoch, CancellationToken ct)
        {
            Calls++;
            LastEpoch = epoch;
            return Task.CompletedTask;
        }
    }

    private sealed class MarkerRedactor : ISecretRedactor
    {
        public ValueTask<string> RedactAsync(string input, CancellationToken ct) =>
            ValueTask.FromResult(input.Replace("VAULTMARKER", "[redacted]", StringComparison.Ordinal));
    }

    private sealed class RecordingObserver : INoeAgentObserver
    {
        public List<string> Events { get; } = [];

        public ValueTask OnTextDeltaAsync(string text, CancellationToken ct) => Add("text:" + text);
        public ValueTask OnToolStartedAsync(string tool, CancellationToken ct) => Add("tool:" + tool);
        public ValueTask OnToolCompletedAsync(string tool, bool succeeded, CancellationToken ct) => Add($"done:{tool}:{succeeded}");
        public ValueTask OnUsageAsync(string model, NoeAgentUsage usage, CancellationToken ct) => Add("usage:" + model);

        private ValueTask Add(string item)
        {
            lock (Events) Events.Add(item);
            return ValueTask.CompletedTask;
        }
    }

    /// <summary>Replays one scripted stream per model call and records every request.</summary>
    internal sealed class ScriptedModel : INoeModelClient
    {
        private readonly ConcurrentQueue<Func<NoeModelRequest, CancellationToken, IAsyncEnumerable<NoeModelEvent>>> _steps = new();
        public List<NoeModelRequest> Requests { get; } = [];
        public int Calls { get { lock (Requests) return Requests.Count; } }

        public void Script(IAsyncEnumerable<NoeModelEvent> events) => _steps.Enqueue((_, _) => events);
        public void Script(Func<NoeModelRequest, CancellationToken, IAsyncEnumerable<NoeModelEvent>> step) => _steps.Enqueue(step);

        public bool Supports(NoeModelEndpoint endpoint) => endpoint.Kind is not (TeamSubscriptionKind.CodexCli or TeamSubscriptionKind.ClaudeCodeCli);

        public IAsyncEnumerable<NoeModelEvent> StreamAsync(NoeModelRequest request, CancellationToken ct)
        {
            lock (Requests) Requests.Add(request);
            if (!_steps.TryDequeue(out var step)) throw new InvalidOperationException("No scripted model call left.");
            return step(request, ct);
        }

        public static async IAsyncEnumerable<NoeModelEvent> Events(params NoeModelEvent[] events)
        {
            foreach (var item in events)
            {
                await Task.Yield();
                yield return item;
            }
        }
    }
}
