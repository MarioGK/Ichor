using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using CodeAlta.Agent;
using CodeAlta.Agent.Runtime;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.SignalR;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Ui;
using Noe.CodeAlta.Bridge;
using Noe.Compaction.Background;
using Noe.Contracts.Policy;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Host.Agents.Servers;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;
using Noe.Web.Tests.Streaming;
using Noe.Web.Voice;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class AuditRegressionBackendTests : IDisposable
{
    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-audit-");
    private readonly INoeLiveChatDispatcher _chat = Substitute.For<INoeLiveChatDispatcher>();
    private readonly INoeRealtimeBroker _broker = Substitute.For<INoeRealtimeBroker>();
    private static readonly ViewerContext Viewer = new(new("user"), "Ada", "ada", new("team"), WorkspaceRole.Owner);
    private string Database => Path.Combine(_root.FullName, "live.db");
    public void Dispose() => _root.Delete(true);

    private async Task<AppTestHost> LiveAsync()
    {
        var principalKey = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
        _chat.IsConfigured.Returns(true);
        _chat.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));
        var host = await AppTestHost.StartAsync(s =>
        {
            s.Configure<NoeWebStreamingOptions>(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
            s.AddSingleton(_chat);
            s.AddSingleton(_broker);
            s.AddNoeWebVoice(_root.FullName);
            s.AddNoeLiveProjections(Database);
        }, ctx => ctx.Items[principalKey] = new Principal(PrincipalKind.User, Viewer.UserId, Viewer.Role,
            new SessionId("session"), WorkspaceId: Viewer.WorkspaceId, IsInstanceAdmin: true), demo: false);
        host.Client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        return host;
    }

    private static async Task<JsonElement> Post(HttpClient client, string path, object body)
    {
        using var response = await client.PostAsJsonAsync(path, body);
        var json = await response.Content.ReadAsStringAsync();
        Assert.True(response.IsSuccessStatusCode, $"{response.StatusCode} {json}");
        return JsonSerializer.Deserialize<JsonElement>(json);
    }

    private static async Task<(ProjectId Project, ThreadId Bot)> Create(HttpClient client)
    {
        var project = await Post(client, "/cmd/projects", new { name = "Audit" });
        return (new(project.GetProperty("projectId").GetString()!), new(project.GetProperty("threadId").GetString()!));
    }

    [Fact]
    public async Task WorkerFinalWakesDependentOnceAndFailureStopsTheChain()
    {
        await using var host = await LiveAsync();
        var (project, bot) = await Create(host.Client);
        var board = host.Services.GetRequiredService<WorkboardOrchestrationService>();
        var recorder = host.Services.GetRequiredService<INoeLiveTranscriptRecorder>();
        var first = await board.CreateWorkItemAsync(Viewer, project, new("First", "Review the changes"));
        var next = await board.CreateWorkItemAsync(Viewer, project, new("Next", "Run checks", DependsOnWorkItemIds: [first.WorkItemId]));
        await board.CreateWorkItemAsync(Viewer, project, new("Last", "Write notes", DependsOnWorkItemIds: [next.WorkItemId]));
        var worker = first.WorkerThreadId!.Value;
        Assert.Equal(WorkItemStatus.Running, first.Status);
        Assert.Equal(WorkItemStatus.Queued, next.Status);
        await board.CompleteWorkerThreadAsync(new("foreign"), project, worker, false, "wrong workspace");
        await board.CompleteWorkerThreadAsync(Viewer.WorkspaceId, new("foreign"), worker, false, "wrong project");
        Assert.Equal(WorkItemStatus.Running, (await board.GetWorkboardAsync(Viewer, project))!.Items[0].Status);
        await recorder.AppendAssistantDeltaAsync(worker.Value, "reply", "All checked");
        await recorder.CompleteAssistantMessageAsync(worker.Value, "reply");
        await recorder.CompleteAssistantMessageAsync(worker.Value, "reply", "duplicate");
        var items = (await board.GetWorkboardAsync(Viewer, project))!.Items;
        Assert.Equal(WorkItemStatus.Done, items[0].Status);
        Assert.Equal("All checked", items[0].ProofSummary);
        Assert.Equal(WorkItemStatus.Running, items[1].Status);
        var second = items[1].WorkerThreadId!.Value;
        await _chat.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(r => r.ThreadId == second.Value),
            Arg.Any<CancellationToken>());
        using var db = new SqliteConnection($"Data Source={Database};Pooling=False");
        db.Open();
        using var command = db.CreateCommand();
        command.CommandText = "SELECT count(*) FROM app_threads WHERE parent_thread_id=$bot AND kind='Subagent'";
        command.Parameters.AddWithValue("$bot", bot.Value);
        Assert.Equal(2L, command.ExecuteScalar());
        await recorder.RecordErrorAsync(second.Value, "Checks failed");
        items = (await board.GetWorkboardAsync(Viewer, project))!.Items;
        Assert.Equal(WorkItemStatus.Failed, items[1].Status);
        Assert.Equal("Checks failed", items[1].ProofSummary);
        Assert.Equal(WorkItemStatus.Queued, items[2].Status);
        Assert.Null(items[2].WorkerThreadId);
        Assert.Equal(0, (await board.BuildBotDigestAsync(Viewer, project))!.RunningWorkerCount);
        foreach (var item in items.Take(2))
        {
            var json = JsonSerializer.Serialize(item, NoeJsonConventions.Options);
            await _broker.Received(1).PublishLocalAsync(Arg.Is<NoeRealtimeEvent>(e => e.EventName == "work_item.updated" &&
                e.WorkspaceId == Viewer.WorkspaceId && e.ThreadId == item.WorkerThreadId && e.PayloadJson == json),
                Arg.Any<CancellationToken>());
        }
    }

    [Fact]
    public async Task AudioOnlyAndTranscribedMessagesRetainMetadataAfterAdmissionAndReload()
    {
        ProjectId project;
        ThreadId bot;
        string audioUrl;
        await using (var host = await LiveAsync())
        {
            (project, bot) = await Create(host.Client);
            var clip = await host.Services.GetRequiredService<VoiceSnippetStore>().SaveAsync(Viewer.WorkspaceId,
                new MemoryStream("RIFF0000WAVE"u8.ToArray()), null, "audio/wav");
            audioUrl = clip.PlaybackUrl;
            var path = $"/cmd/threads/{bot.Value}";
            await Post(host.Client, path + "/queue", new { voiceSnippetIds = new[] { clip.SnippetId }, clientCommandId = "audio" });
            await Post(host.Client, path + "/queue/audio/promote", new { });
            await Post(host.Client, path + "/messages", new { text = "Hello", voiceTier = "Browser STT" });
        }
        await using var reloaded = await LiveAsync();
        var page = await reloaded.Services.GetRequiredService<INoeProjectionReader>().GetChatPageAsync(project, bot);
        Assert.Collection(page!.Blocks, audio =>
        {
            Assert.Equal(audioUrl, audio.AudioUrl);
            Assert.Equal("Model Audio", audio.VoiceTier);
            Assert.Equal("", audio.ContentMarkdown);
        }, text =>
        {
            Assert.Null(text.AudioUrl);
            Assert.Equal("Browser STT", text.VoiceTier);
        });
    }

    private NoeConfig Config => new()
    {
        Node = new() { Name = "audit", DataDir = _root.FullName, ShutdownTimeoutSeconds = 5 },
        Web = new() { PrivateListen = "http://127.0.0.1:0", PublicListen = "" },
        Telemetry = new() { Enabled = false }
    };

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task BothHubLimitsAreFourMiB(bool demo)
    {
        await using var app = demo ? NoeServerRunner.BuildDemoApplication(Config) :
            await NoeServerRunner.CreateProductionApplicationAsync(Config, _ => null);
        var options = app.Services.GetRequiredService<IOptions<HubOptions>>().Value;
        Assert.Equal(4 * 1024 * 1024, options.MaximumReceiveMessageSize);
        var hub = typeof(Microsoft.AspNetCore.Components.Server.CircuitOptions).Assembly
            .GetType("Microsoft.AspNetCore.Components.Server.ComponentHub", throwOnError: true)!;
        var type = typeof(IOptions<>).MakeGenericType(typeof(HubOptions<>).MakeGenericType(hub));
        var component = (HubOptions)type.GetProperty("Value")!.GetValue(app.Services.GetRequiredService(type))!;
        Assert.Equal(4 * 1024 * 1024, component.MaximumReceiveMessageSize);
    }

    private static async Task<(HttpClient Client, ViewerContext Owner)> StartAsync(WebApplication app)
    {
        await app.StartAsync();
        var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { BaseAddress = new(Assert.Single(app.Urls)) };
        client.DefaultRequestHeaders.Add("Origin", client.BaseAddress.GetLeftPart(UriPartial.Authority));
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var setup = await client.PostAsJsonAsync("/auth/setup", new
        {
            handle = "ada", displayName = "Ada", workspace = "Team", passphrase = "offline test owner passphrase"
        });
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        var owner = await app.Services.GetRequiredService<IIdentityStore>().ExecuteAsync(tx =>
        {
            var user = Assert.Single(tx.ListUsers()).Account.UserId;
            var workspace = Assert.Single(tx.ListMemberships(user)).WorkspaceId;
            return new ViewerContext(user, "Ada", "ada", workspace, WorkspaceRole.Owner);
        }, default);
        return (client, owner);
    }

    [Fact]
    public async Task NativeProductionTurnUsesOnlyTheWorkspaceModelAndRecordsUsage()
    {
        await using var model = WebApplication.CreateSlimBuilder().Build();
        model.Urls.Add("http://127.0.0.1:0");
        model.MapPost("/v1/chat/completions", async (HttpContext context) =>
        {
            using var body = await JsonDocument.ParseAsync(context.Request.Body);
            Assert.Equal("fixture", body.RootElement.GetProperty("model").GetString());
            Assert.True(body.RootElement.GetProperty("stream").GetBoolean());
            context.Response.ContentType = "text/event-stream";
            await context.Response.WriteAsync("""
                data: {"choices":[{"delta":{"role":"assistant","content":"Native reply"},"finish_reason":"stop"}]}

                data: {"choices":[],"usage":{"prompt_tokens":27,"completion_tokens":7}}

                data: [DONE]


                """);
        });
        await model.StartAsync();
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(Config, _ => null);
        var (client, owner) = await StartAsync(app);
        using var http = client;
        using var stopWorker = new CancellationTokenSource();
        try
        {
            var services = app.Services;
            using var missing = new HttpRequestMessage(HttpMethod.Get, "/missing-page");
            missing.Headers.Accept.ParseAdd("text/html");
            using var response = await http.SendAsync(missing);
            Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
            Assert.Contains("Back to inbox", await response.Content.ReadAsStringAsync());
            var chat = Assert.IsType<Noe.Host.Agents.NoeAgentChatAdapter>(services.GetRequiredService<INoeLiveChatDispatcher>());
            Assert.False(await chat.IsConfiguredAsync(owner.WorkspaceId, default));
            await services.GetRequiredService<INoeTeamSubscriptionService>().UpsertSubscriptionAsync(owner,
                new("local", "openai-chat", "Local", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
                    ApiBaseUrl: Assert.Single(model.Urls) + "/v1", DefaultModelId: "other", EnabledModelIds: ["other", "fixture"]));
            Assert.True(await chat.IsConfiguredAsync(owner.WorkspaceId, default));
            Assert.False(await chat.IsConfiguredAsync(new("other-team"), default));

            // The coordinator only queues. A paired server runs the model.
            var fleet = services.GetRequiredService<WorkspaceFleetServers>();
            var delta = await fleet.AddAsync(owner, "delta", FleetConnectionKind.Tailscale, "delta.example.net", null, 22, default);
            var key = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
            await fleet.PairAsync(owner, delta.Id, Convert.ToHexStringLower(SHA256.HashData(Encoding.ASCII.GetBytes(key))), default);
            var working = WorkerCommandBuilder.DialAsync(new WorkerRuntime(Path.Combine(_root.FullName, "delta")), new(Assert.Single(app.Urls)), key,
                NullLogger.Instance, stopWorker.Token);

            var (project, bot) = await Create(http);
            await Post(http, $"/cmd/threads/{bot.Value}/messages", new { text = "Hi", autoTriage = false, providerId = "local", modelId = "fixture", interactionMode = "plan" });
            var reader = services.GetRequiredService<INoeProjectionReader>();
            await UntilAsync(async () => (await reader.GetChatPageAsync(project, bot))!.Blocks
                .Any(b => !b.IsStreaming && b.AuthorRole == "assistant" && b.ContentMarkdown == "Native reply"));
            var live = services.GetRequiredService<LiveWorkspaceMutator>();
            Assert.Null(await live.ResolveControlActorAsync(new(new("other-team"), owner.UserId), bot, default));
            Assert.Null(await live.ResolveControlActorAsync(new(owner.WorkspaceId, new("unknown-user")), bot, default));
            Assert.Equal(owner.UserId, (await live.ResolveControlActorAsync(new(owner.WorkspaceId, owner.UserId), bot, default))!.UserId);
            var now = DateTimeOffset.UtcNow;
            var usage = await reader.GetAnalyticsPageAsync(owner.WorkspaceId, now.AddHours(-1), now);
            Assert.Equal(27, usage.TotalInputTokens);
            Assert.Equal(7, usage.TotalOutputTokens);
            var byModel = Assert.Single(usage.ModelUsage);
            Assert.Equal("fixture", byModel.Model);
            Assert.Equal(1, byModel.UsageRecords);
            Assert.Equal(27, byModel.InputTokens);
            Assert.Equal(7, byModel.OutputTokens);
            var otherUsage = await reader.GetAnalyticsPageAsync(new("other-team"), now.AddHours(-1), now);
            Assert.Equal(0, otherUsage.TotalRuns);
            Assert.Empty(otherUsage.ModelUsage);
            await stopWorker.CancelAsync();
            await working;
        }
        finally
        {
            await stopWorker.CancelAsync();
            await app.StopAsync();
        }
    }

    private sealed class OfflineModel : IModelProviderTurnExecutor, IModelProviderModelCatalog
    {
        public readonly TaskCompletionSource Started = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Register(ModelProviderRegistry registry)
        {
            var descriptor = new ModelProviderDescriptor(new("offline"), "Offline") { DefaultModelId = "fixture" };
            registry.RegisterOrReplace(descriptor, () => new AgentModelProviderRuntime(descriptor, new()
            {
                ProtocolFamily = "offline", ProviderKey = "offline", DisplayName = "Offline",
                TransportKind = AgentTransportKind.OpenAIResponses
            }, this));
        }

        public Task<IReadOnlyList<AgentModelInfo>> ListModelsAsync(ModelProviderRuntimeDescriptor provider,
            CancellationToken cancellationToken = default) => Task.FromResult<IReadOnlyList<AgentModelInfo>>([new("fixture")]);

        public async Task<AgentTurnResponse> ExecuteTurnAsync(AgentTurnRequest request,
            Func<AgentTurnDelta, CancellationToken, ValueTask> onUpdate, CancellationToken cancellationToken = default)
        {
            await onUpdate(new() { Kind = AgentContentKind.Assistant, ContentId = "answer", Text = "Hello" }, cancellationToken);
            Started.TrySetResult();
            await Release.Task.WaitAsync(cancellationToken);
            return new() { AssistantMessage = new(AgentConversationRole.Assistant, [new AgentMessagePart.Text("Hello")]) };
        }
    }

    private static async Task UntilAsync(Func<Task<bool>> condition)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        while (!await condition()) await Task.Delay(30, timeout.Token);
    }

    private static async Task<CodeAltaTeamRuntimePool> ConfigureTeamAsync(IServiceProvider services, ViewerContext owner,
        OfflineModel model)
    {
        await services.GetRequiredService<INoeTeamSubscriptionService>().UpsertSubscriptionAsync(owner,
            new("local", "openai-chat", "Local", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
                ApiBaseUrl: "http://127.0.0.1:1/v1/", DefaultModelId: "fixture"));
        var pool = services.GetRequiredService<CodeAltaTeamRuntimePool>();
        using (var lease = await pool.GetHostAsync(owner.WorkspaceId))
        {
            var registry = lease.Host.ModelProviderRegistry;
            var descriptor = Assert.Single(registry.ListProviders());
            var runtime = Assert.IsAssignableFrom<IAgentModelProviderRuntime>(
                await registry.GetOrCreateRuntimeAsync(descriptor.ProviderId));
            registry.RegisterOrReplace(descriptor, () => new AgentModelProviderRuntime(descriptor, runtime.RuntimeDescriptor, model));
            await lease.Host.ModelProviderInitializationService.GetModelsAsync(descriptor.ProviderId);
        }
        return pool;
    }

    [Fact]
    public async Task TeamOnlyProviderStreamsOnItsOwnHostAndRotationWaitsForSettlement()
    {
        var model = new OfflineModel();
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(Config, _ => null, configureModelProviders: _ => { });
        var (client, owner) = await StartAsync(app);
        using var http = client;
        try
        {
            var services = app.Services;
            var chat = services.GetRequiredService<CodeAltaWebBridgeAdapter>();
            Assert.False(chat.IsConfigured);
            var pool = await ConfigureTeamAsync(services, owner, model);
            Assert.True(chat.IsConfigured);
            Assert.Contains("Workspace providers", chat.StatusSummary);
            Assert.False(await chat.IsConfiguredAsync(new("unconfigured"), default));
            Assert.True(await chat.IsConfiguredAsync(owner.WorkspaceId, default));
            var (project, bot) = await Create(http);
            await Post(http, $"/cmd/threads/{bot.Value}/messages", new { text = "Hi", autoTriage = false });
            await model.Started.Task.WaitAsync(TimeSpan.FromSeconds(20));
            var reader = services.GetRequiredService<INoeProjectionReader>();
            await UntilAsync(async () => (await reader.GetChatPageAsync(project, bot))!.Blocks
                .Any(b => b.IsStreaming && b.ContentMarkdown == "Hello"));
            var rotation = pool.InvalidateTeamAsync(owner.WorkspaceId);
            Assert.False(rotation.IsCompleted);
            model.Release.SetResult();
            await rotation.WaitAsync(TimeSpan.FromSeconds(20));
            await UntilAsync(async () => (await reader.GetChatPageAsync(project, bot))!.Blocks
                .Any(b => !b.IsStreaming && b.AuthorRole == "assistant" && b.ContentMarkdown == "Hello"));
            Assert.Equal("local", (await services.GetRequiredService<CodeAltaThreadSessionStore>().GetAsync(bot))!.ProviderId);
            Assert.False(services.GetRequiredService<CodeAltaRuntimeHostedService>().GetReadiness().ChatReady);
        }
        finally
        {
            model.Release.TrySetResult();
            await app.StopAsync();
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ProductionCompactionOnlyAdoptsAfterSuccessAndPinsSoulChecklistAndRepoMap(bool teamOnly)
    {
        var model = new OfflineModel();
        model.Release.SetResult();
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(Config, _ => null,
            configureModelProviders: teamOnly ? _ => { } : model.Register);
        var (client, owner) = await StartAsync(app);
        using var http = client;
        try
        {
            var (project, bot) = await Create(http);
            var services = app.Services;
            // The injected compatibility host must still resolve the workspace subscription.
            await ConfigureTeamAsync(services, owner, model);
            var board = services.GetRequiredService<WorkboardOrchestrationService>();
            await board.CreateWorkItemAsync(owner, project, new("Review", "Review the fixture", AutoSpawn: false));
            await services.GetRequiredService<INoeBotIntelligenceService>().UpdateSoulAsync(owner, project, new("Pinned soul"));
            await Post(http, $"/cmd/threads/{bot.Value}/messages", new { text = "Hi", autoTriage = false });
            var reader = services.GetRequiredService<INoeProjectionReader>();
            await UntilAsync(async () => (await reader.GetChatPageAsync(project, bot))!.Blocks
                .Any(b => !b.IsStreaming && b.AuthorRole == "assistant"));
            var context = await services.GetRequiredService<CodeAltaLiveCompactionSessions>().GetCurrentAsync(bot, default);
            Assert.NotNull(context);
            var adapter = Substitute.For<INoeProviderAdapter>();
            adapter.InstanceId.Returns(context.Session.InstanceId);
            adapter.Generation.Returns(context.Session.Generation);
            adapter.CompactAsync(context.Session, Arg.Any<CompactionRequest>(), Arg.Any<CancellationToken>())
                .Returns(new CompactionOutcome(CompactionOutcomeKind.Compacted, 10, 2, null, null, null));
            Assert.True(services.GetRequiredService<IProviderCapabilityRegistry>().Register(adapter).IsSuccess);
            var hook = services.GetRequiredService<WorkboardCompactionHook>();
            await hook(project, bot, 1, () => throw new InvalidOperationException("Below threshold"), default);
            var coordinator = services.GetRequiredService<ProjectBotCompactionCoordinator>();
            Assert.Null(coordinator.GetLastSnapshot(owner.WorkspaceId, project, bot));
            await board.TriggerBackgroundCompactionIfNeededAsync(project, bot, 24);
            await UntilAsync(async () => (await board.GetWorkboardAsync(owner, project))!.LastCompactedAt is not null);
            var snapshot = coordinator.GetLastSnapshot(owner.WorkspaceId, project, bot);
            Assert.NotNull(snapshot);
            Assert.Contains("Pinned soul", snapshot.PinnedMemoryMarkdown);
            Assert.Contains("Review the fixture", snapshot.PinnedMemoryMarkdown);
            Assert.Contains("Repo Map", snapshot.PinnedMemoryMarkdown);
        }
        finally { await app.StopAsync(); }
    }
}
