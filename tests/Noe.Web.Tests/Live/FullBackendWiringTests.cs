using System.Net;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.CodeAlta.Bridge;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor.State;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;
using Noe.Web.Tests.Streaming;
using Noe.Web.Voice;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class FullBackendWiringTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-backend-");
    private static readonly ViewerContext Viewer = new(new("user"), "Ada", "ada", new("team"), WorkspaceRole.Owner);
    private readonly INoeLiveChatDispatcher _chat = Substitute.For<INoeLiveChatDispatcher>();
    private readonly List<LiveChatTurnRequest> _turns = [];
    private static readonly object PrincipalKey = typeof(NoeHostGuards)
        .GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;

    public FullBackendWiringTests()
    {
        _chat.IsConfigured.Returns(true);
        _chat.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            _turns.Add(call.Arg<LiveChatTurnRequest>());
            return Task.FromResult(new LiveChatDispatchResult(true));
        });
    }

    public void Dispose() => _root.Delete(true);

    private async Task<AppTestHost> StartAsync(Action<IServiceCollection>? configure = null)
    {
        var host = await AppTestHost.StartAsync(s =>
        {
            s.Configure<NoeWebStreamingOptions>(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
            s.AddSingleton(_chat);
            configure?.Invoke(s);
            s.AddNoeLiveProjections(Path.Combine(_root.FullName, "live.db"));
        }, ctx => ctx.Items[PrincipalKey] = new Principal(PrincipalKind.User, Viewer.UserId, Viewer.Role,
            new SessionId("session"), WorkspaceId: Viewer.WorkspaceId, IsInstanceAdmin: true),
            demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        return host;
    }

    private static async Task<JsonElement> Post(AppTestHost host, string path, object body)
    {
        using var response = await host.PostJsonAsync(path, JsonSerializer.Serialize(body));
        string json = await response.Content.ReadAsStringAsync();
        Assert.True(response.IsSuccessStatusCode, $"{response.StatusCode} {json}");
        return JsonSerializer.Deserialize<JsonElement>(json);
    }

    private static async Task<(ProjectId Project, string Bot)> Create(AppTestHost host)
    {
        var created = await Post(host, "/cmd/projects", new { name = "Wiring" });
        return (new(created.GetProperty("projectId").GetString()!), created.GetProperty("threadId").GetString()!);
    }

    [Fact]
    public async Task CapturesAndTriageReachBothWorkerAndBotWithoutRewritingTranscriptOrReplayingEffects()
    {
        var broker = Substitute.For<INoeRealtimeBroker>();
        var body = new { text = "Always use pnpm.\n- [ ] Fix api and web tests\n2. Deploy to production", clientCommandId = "mission" };
        string path, rule;
        await using (var host = await StartAsync(s => s.AddSingleton(broker)))
        {
            var (project, bot) = await Create(host);
            var board = host.Services.GetRequiredService<INoeWorkboardService>();
            Assert.Same(host.Services.GetRequiredService<WorkboardOrchestrationService>(), board);
            Assert.Same(host.Services.GetRequiredService<BotIntelligenceService>(), host.Services.GetRequiredService<INoeBotIntelligenceService>());
            Assert.Same(host.Services.GetRequiredService<TeamSubscriptionService>(), host.Services.GetRequiredService<INoeTeamSubscriptionService>());
            Assert.Single(host.Services.GetServices<IHostedService>().OfType<BotRoutineRunnerService>());
            await board.AttachRepositoryAsync(Viewer, project, new("api", "/api"));
            await board.AttachRepositoryAsync(Viewer, project, new("web", "/web"));
            path = $"/cmd/threads/{bot}/messages";
            var response = await Post(host, path, body);
            var saved = Assert.Single(response.GetProperty("capturedRules").EnumerateArray());
            rule = saved.GetProperty("ruleId").GetString()!;
            Assert.Equal("Always use pnpm.", saved.GetProperty("ruleText").GetString());
            await broker.Received(1).PublishLocalAsync(Arg.Is<NoeRealtimeEvent>(e => e.EventName == "bot.soul.captured" &&
                e.WorkspaceId == Viewer.WorkspaceId && e.ProjectId == project && e.ThreadId == new ThreadId(bot) &&
                e.PayloadJson.Contains(rule)), Arg.Any<CancellationToken>());
            var items = (await board.GetWorkboardAsync(Viewer, project))!.Items;
            Assert.Equal([WorkItemStatus.Running, WorkItemStatus.Running], items.Select(i => i.Status));
            Assert.Equal(3, _turns.Count);
            Assert.Equal(bot, _turns.Last().ThreadId);
            Assert.Equal(items.Select(item => item.WorkerThreadId!.Value.Value).Order(),
                _turns.Take(2).Select(turn => turn.ThreadId).Order());
            Assert.All(_turns, turn =>
            {
                Assert.StartsWith("<project_bot_context", turn.Text);
                Assert.Contains("Always use pnpm.", turn.Text);
                Assert.Contains("/api", turn.Text);
                Assert.Contains("/web", turn.Text);
                Assert.Contains(items[0].WorkItemId, turn.Text);
            });
            var reader = host.Services.GetRequiredService<INoeProjectionReader>();
            Assert.Equal(body.text, Assert.Single((await reader.GetChatPageAsync(project, new(bot)))!.Blocks).ContentMarkdown);
        }
        await using var restarted = await StartAsync();
        Assert.Equal(rule, (await Post(restarted, path, body)).GetProperty("capturedRules")[0].GetProperty("ruleId").GetString());
        Assert.Equal(3, _turns.Count);
    }

    [Fact]
    public async Task PrivateAndQueuedMessagesDoNotTeachOrSpawnUntilPromotionAndTriageCanBeOverridden()
    {
        await using var host = await StartAsync();
        var (project, bot) = await Create(host);
        string path = $"/cmd/threads/{bot}";
        var brain = host.Services.GetRequiredService<INoeBotIntelligenceService>();
        var board = host.Services.GetRequiredService<INoeWorkboardService>();
        await Post(host, path + "/messages", new { text = "Never use tabs.\n- Fix login", mode = "aside" });
        await Post(host, path + "/queue", new { text = "Always use pnpm.\n- Fix login", autoTriage = false, clientCommandId = "draft" });
        Assert.Empty((await brain.GetSoulAsync(Viewer, project)).Rules);
        Assert.Empty(_turns);
        var promoted = await Post(host, path + "/queue/draft/promote", new { });
        Assert.Single(promoted.GetProperty("capturedRules").EnumerateArray());
        var learned = await Post(host, path + "/messages", new { text = "Create a routine to triage new issues.\nLearn a skill for deploying to staging." });
        Assert.Single(learned.GetProperty("createdRoutines").EnumerateArray());
        Assert.Single(learned.GetProperty("createdSkills").EnumerateArray());
        Assert.Empty((await board.GetWorkboardAsync(Viewer, project))!.Items);
        await Post(host, path + "/messages", new { text = "Search regression", autoTriage = true });
        Assert.Equal(WorkItemStatus.Running, Assert.Single((await board.GetWorkboardAsync(Viewer, project))!.Items).Status);
    }

    [Fact]
    public async Task CompletionRunsOnceAndNextPromptUsesFreshSoulAndDigest()
    {
        var compacted = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var host = await StartAsync(s => s.AddSingleton<WorkboardCompactionHook>((_, _, count, adopt, _) =>
        {
            adopt();
            compacted.TrySetResult(count);
            return Task.CompletedTask;
        }));
        var (project, bot) = await Create(host);
        var brain = host.Services.GetRequiredService<INoeBotIntelligenceService>();
        var routine = await brain.SaveRoutineAsync(Viewer, project, new("Check", "Check", RoutineTriggerKind.OnTurnComplete,
            null, "Check the result.", AutoLearnSkills: false));
        var recorder = host.Services.GetRequiredService<INoeLiveTranscriptRecorder>();
        string path = $"/cmd/threads/{bot}/messages";
        await Post(host, path, new { text = "Fix login" });
        var worker = Assert.Single(_turns, r => r.ThreadId != bot);
        Assert.Null((await brain.ListRoutinesAsync(Viewer, project)).Single(r => r.RoutineId == routine.RoutineId).LastRunAt);
        await recorder.AppendAssistantDeltaAsync(worker.ThreadId, "worker", "Use the offline test fixture.");
        await recorder.CompleteAssistantMessageAsync(worker.ThreadId, "worker");
        var lesson = Assert.Single(await brain.ListSkillsAsync(Viewer, project), s => s.Slug == BotIntelligenceService.WorkerLessonsSkillSlug);
        Assert.Contains("offline test fixture", lesson.ContentMarkdown);
        await recorder.CompleteAssistantMessageAsync(bot, "response", "Done.");
        Assert.Equal(2, await compacted.Task.WaitAsync(TimeSpan.FromSeconds(5)));
        await recorder.CompleteAssistantMessageAsync(bot, "response", "duplicate");
        var ran = (await brain.ListRoutinesAsync(Viewer, project)).Single(r => r.RoutineId == routine.RoutineId);
        Assert.Equal(routine.Revision + 1, ran.Revision);
        await brain.UpdateSoulAsync(Viewer, project, new("New soul", "New instructions"));
        await Post(host, path, new { text = "What is left?" });
        Assert.Contains("New soul", _turns.Last().Text);
        Assert.Contains("New instructions", _turns.Last().Text);
        Assert.Contains("worker-lessons", _turns.Last().Text);
        Assert.Contains("Fix login", _turns.Last().Text);
    }

    [Fact]
    public async Task UnknownForeignAndMalformedVoiceIdsAreRejectedBeforeAnySideEffects()
    {
        await using var host = await StartAsync(s => s.AddNoeWebVoice(_root.FullName));
        var (project, bot) = await Create(host);
        var store = host.Services.GetRequiredService<VoiceSnippetStore>();
        var foreign = await store.SaveAsync(new("foreign"), new MemoryStream("RIFF0000WAVE"u8.ToArray()), null, "audio/wav");
        foreach (object ids in new object[] { new[] { foreign.SnippetId }, new[] { new string('a', 32) }, new[] { 1 }, "bad" })
        {
            using var response = await host.PostJsonAsync($"/cmd/threads/{bot}/messages",
                JsonSerializer.Serialize(new { text = "Always use tabs.", voiceSnippetIds = ids }));
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
            Assert.Contains("invalid_voice_snippet", await response.Content.ReadAsStringAsync());
        }
        Assert.Empty(_turns);
        Assert.Empty((await host.Services.GetRequiredService<INoeBotIntelligenceService>().GetSoulAsync(Viewer, project)).Rules);
    }

    // Mirror the host adapter's text-only RunPromptAsync call. Exercise the real bridge serializer
    // and inspect what reaches admission without starting a provider or bypassing admission.
    private sealed class BridgeChat(CodeAltaSessionDispatcher bridge) : INoeLiveChatDispatcher
    {
        public bool IsConfigured => true;
        public string StatusSummary => "test";
        public Task<bool> ControlThreadAsync(LiveControlActor actor, string threadId, string action, string? text, CancellationToken ct) =>
            Task.FromResult(true);

        public async Task<LiveChatDispatchResult> DispatchUserMessageAsync(LiveChatTurnRequest request, CancellationToken ct)
        {
            var result = await bridge.RunPromptAsync(new(new(request.ThreadId), OwnerEpoch.New(), request.Text,
                ProviderId: "fallback", CommandId: new(request.MessageId)), ct);
            return new(result.Accepted);
        }
    }

    private static async Task<InMemoryIdentityStore> SeedIdentityAsync()
    {
        var identity = new InMemoryIdentityStore();
        var now = DateTimeOffset.UtcNow;
        await identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(Viewer.UserId, Viewer.DisplayName, Viewer.Handle, "#112233", now), null));
            tx.PutWorkspace(new(Viewer.WorkspaceId, "Team", Viewer.UserId, "#112233", now));
            tx.PutMember(new(Viewer.WorkspaceId, Viewer.UserId, Viewer.Role, null, now));
            return true;
        }, default);
        return identity;
    }

    private static ICommandAdmissionService RecordingAdmission(List<ThreadCommand> commands, bool rejectFirst)
    {
        var admission = Substitute.For<ICommandAdmissionService>();
        admission.AdmitAsync(Arg.Any<ThreadCommand>(), Arg.Any<CancellationToken>()).Returns(call =>
        {
            var command = call.Arg<ThreadCommand>();
            commands.Add(command);
            return ValueTask.FromResult(new AdmissionDecision(rejectFirst && commands.Count == 1 ? AdmissionOutcome.RejectedNoPermit :
                AdmissionOutcome.Admitted, command.CommandId, command.ExpectedOwnerEpoch, null, null, null));
        });
        return admission;
    }

    // The real bridge serializer behind LiveTurnAdmission, with a recording admission and no provider runtime.
    private void ConfigureBridge(IServiceCollection s, IIdentityStore identity, ICommandAdmissionService admission)
    {
        s.AddNoeWebVoice(_root.FullName);
        s.AddSingleton(identity);
        s.AddNoeIdentitySessions();
        s.AddSingleton(admission);
        s.AddSingleton(new CodeAltaBridgeOptions { DataDir = _root.FullName });
        s.AddSingleton(Substitute.For<IExecutionEventSink>());
        s.AddSingleton(Substitute.For<ISqliteWriteExecutor>());
        s.AddSingleton<CodeAltaProviderConfiguration>();
        s.AddSingleton<CodeAltaRuntimeHostedService>();
        s.AddSingleton<CodeAltaThreadSessionStore>();
        s.AddSingleton<CodeAltaSessionEventPump>();
        s.AddSingleton<CodeAltaCompactionSessionSource>();
        s.AddSingleton<CodeAltaSessionDispatcher>();
        s.AddSingleton<INoeLiveChatDispatcher, BridgeChat>();
    }

    [Fact]
    public async Task ScopedAudioAndModelsReachBridgeAdmissionAndSurviveDraftPromotionAndRestart()
    {
        var identity = await SeedIdentityAsync();
        List<ThreadCommand> commands = [];
        var admission = RecordingAdmission(commands, rejectFirst: true);
        void Configure(IServiceCollection s) => ConfigureBridge(s, identity, admission);

        string path, audio;
        await using (var host = await StartAsync(Configure))
        {
            var (project, bot) = await Create(host);
            path = $"/cmd/threads/{bot}";
            var teams = host.Services.GetRequiredService<INoeTeamSubscriptionService>();
            await teams.UpsertSubscriptionAsync(Viewer, new("cli", "codex-cli", "Team CLI", TeamSubscriptionKind.CodexCli,
                DefaultModelId: "model-a", EnabledModelIds: ["model-a", "model-b"]));
            await teams.UpdateModelDefaultsAsync(Viewer, new("cli", "model-a"));
            var store = host.Services.GetRequiredService<VoiceSnippetStore>();
            var clip = await store.SaveAsync(Viewer.WorkspaceId, new MemoryStream("RIFF0000WAVE"u8.ToArray()), null, "audio/wav");
            Assert.True(store.TryResolvePath(Viewer.WorkspaceId, clip.SnippetId, out audio, out _));
            await Post(host, path + "/queue", new { voiceSnippetIds = new[] { clip.SnippetId }, clientCommandId = "clip" });
            await Post(host, path + "/queue/clip/promote", new { });
            Assert.Single(commands);
            await host.Services.GetRequiredService<INoeBotIntelligenceService>().UpdateSoulAsync(Viewer, project, new("Changed"));
        }
        await using var restarted = await StartAsync(Configure);
        Assert.Equal(2, commands.Count);
        Assert.Equal(commands[0].CommandId, commands[1].CommandId);
        Assert.Equal(commands[0].PayloadDigest, commands[1].PayloadDigest);
        Assert.Equal(ThreadCommand.ComputePayloadDigest(commands[0].PayloadJson), commands[0].PayloadDigest);
        var payload = JsonSerializer.Deserialize<CodeAltaCommandPayload>(commands[0].PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal("cli", payload.ProviderId);
        Assert.Equal("model-a", payload.ModelId);
        Assert.Equal(audio, Assert.Single(payload.AudioFilePaths!));
        Assert.Contains("attached voice message", payload.Prompt);
        await Post(restarted, path + "/messages", new { text = "Hello", providerId = "cli", modelId = "model-b" });
        var selected = JsonSerializer.Deserialize<CodeAltaCommandPayload>(commands.Last().PayloadJson, NoeJsonConventions.Options)!;
        Assert.Equal("cli", selected.ProviderId);
        Assert.Equal("model-b", selected.ModelId);
        Assert.Null(selected.AudioFilePaths);
        Assert.Contains("Changed", selected.Prompt);
    }

    [Fact]
    public async Task ComposerModelEffortAndPlanModeReachBridgeAdmissionAndUnenabledChoicesAreRejected()
    {
        var identity = await SeedIdentityAsync();
        List<ThreadCommand> commands = [];
        var admission = RecordingAdmission(commands, rejectFirst: false);
        await using var host = await StartAsync(s =>
        {
            ConfigureBridge(s, identity, admission);
            s.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(Viewer));
        });
        var (_, bot) = await Create(host);
        var teams = host.Services.GetRequiredService<INoeTeamSubscriptionService>();
        await teams.UpsertSubscriptionAsync(Viewer, new("cli", "codex-cli", "Team CLI", TeamSubscriptionKind.CodexCli,
            DefaultModelId: "model-a", EnabledModelIds: ["model-a", "model-b"]));
        await teams.UpdateModelDefaultsAsync(Viewer, new("cli", "model-a"));

        await using var scope = host.Services.CreateAsyncScope();
        var state = scope.ServiceProvider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("wiring"));
        JsonObject Payload() => JsonNode.Parse(commands.Last().PayloadJson)!.AsObject();

        // 1. Pinned enabled model + effort + Plan reach the admitted payload; the prompt carries the plan guard.
        var sent = await state.SendMessageAsync("Outline the auth refactor", turn: new("CLI", "model-b", "XHigh", "Plan"));
        Assert.True(sent.Accepted, sent.Error);
        var payload = Payload();
        Assert.Equal("cli", (string?)payload["providerId"]);
        Assert.Equal("model-b", (string?)payload["modelId"]);
        Assert.Equal("xhigh", (string?)payload["reasoningEffort"]);
        Assert.Equal("plan", (string?)payload["interactionMode"]);
        Assert.Contains("<interaction_mode>plan</interaction_mode>", (string?)payload["prompt"]);
        Assert.Equal(ThreadCommand.ComputePayloadDigest(commands.Last().PayloadJson), commands.Last().PayloadDigest);

        // 2. No model pin → team default; Build carries no plan guard.
        sent = await state.SendMessageAsync("Outline the next milestone", turn: new(ReasoningEffort: "low", InteractionMode: "build"));
        Assert.True(sent.Accepted, sent.Error);
        payload = Payload();
        Assert.Equal("model-a", (string?)payload["modelId"]);
        Assert.Equal("low", (string?)payload["reasoningEffort"]);
        Assert.Equal("build", (string?)payload["interactionMode"]);
        Assert.DoesNotContain("<interaction_mode>", (string?)payload["prompt"]);

        // 3. Rejected before persistence: model not enabled, unknown effort, unknown mode.
        int admitted = commands.Count;
        var rejected = await state.SendMessageAsync("Outline it", turn: new("cli", "model-z"));
        Assert.False(rejected.Accepted);
        Assert.Contains("model-z", rejected.Error);
        Assert.False((await state.SendMessageAsync("Outline it", turn: new("other", "model-b"))).Accepted);
        Assert.False((await state.SendMessageAsync("Outline it", turn: new(ReasoningEffort: "turbo"))).Accepted);
        Assert.False((await state.SendMessageAsync("Outline it", turn: new(InteractionMode: "yolo"))).Accepted);
        Assert.Equal(admitted, commands.Count);
        Assert.DoesNotContain(state.Stream, e => e.IsUser && e.ContentMarkdown == "Outline it");

        // 4. The HTTP command path applies the same allowlists and re-checks the model at dispatch.
        using (var bad = await host.PostJsonAsync($"/cmd/threads/{bot}/messages",
            JsonSerializer.Serialize(new { text = "Outline it", reasoningEffort = "turbo" })))
        {
            Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
            Assert.Contains("invalid_reasoning_effort", await bad.Content.ReadAsStringAsync());
        }
        using (var bad = await host.PostJsonAsync($"/cmd/threads/{bot}/messages",
            JsonSerializer.Serialize(new { text = "Outline it", interactionMode = "yolo" })))
            Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        await Post(host, $"/cmd/threads/{bot}/messages", new { text = "Outline it", providerId = "cli", modelId = "model-z" });
        Assert.Equal(admitted, commands.Count);
        await Post(host, $"/cmd/threads/{bot}/messages", new { text = "Outline it", reasoningEffort = "High", interactionMode = "plan" });
        payload = Payload();
        Assert.Equal("high", (string?)payload["reasoningEffort"]);
        Assert.Equal("plan", (string?)payload["interactionMode"]);
    }

    private sealed class FixedViewer(ViewerContext viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult<ViewerContext?>(viewer);
    }
}
