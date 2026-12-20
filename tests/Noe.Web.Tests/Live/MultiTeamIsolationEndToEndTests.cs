using System.Net;
using System.Net.Http.Json;
using System.Security.Claims;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Connections.Features;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.SignalR;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web.Endpoints;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using Noe.Web.Voice;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class MultiTeamIsolationEndToEndTests : IAsyncLifetime
{
    private const string Catalog = "/api/teams/current/catalog";
    private const string Subscriptions = "/api/teams/current/subscriptions";
    private const string Defaults = "/api/teams/current/model-defaults";
    private static readonly UpsertTeamSubscriptionRequest OpenAi = new("openai", "openai", "OpenAI",
        TeamSubscriptionKind.ApiKey, "sk-alpha-openai-sentinel", DefaultModelId: "gpt-4o");
    private static readonly UpsertTeamSubscriptionRequest Gemini = new("gemini", "gemini", "Gemini",
        TeamSubscriptionKind.ApiKey, "alpha-gemini-sentinel", DefaultModelId: "gemini-2.5-flash");
    private static readonly UpsertTeamSubscriptionRequest Anthropic = new("anthropic", "anthropic", "Anthropic",
        TeamSubscriptionKind.ApiKey, "sk-beta-anthropic-sentinel", DefaultModelId: "claude-sonnet-4");

    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-isolation-");
    private readonly WebApplication _app;
    private readonly InMemoryIdentityStore _identity = new();
    private readonly FileVaultStore _store;
    private INoeTeamSubscriptionService Teams => _app.Services.GetRequiredService<INoeTeamSubscriptionService>();
    private ViewerContext _alice = null!, _bob = null!, _charlie = null!;
    private HttpClient _alpha = null!, _beta = null!, _collaborator = null!;
    private string _alphaProject = null!, _betaProject = null!;

    public MultiTeamIsolationEndToEndTests()
    {
        _store = new(Path.Combine(_dir.FullName, "vault.json"));
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        var dispatch = Substitute.For<INoeLiveChatDispatcher>();
        dispatch.IsConfigured.Returns(true);
        dispatch.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));

        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        var services = builder.Services;
        services.AddRazorComponents();
        services.AddNoeWebCore();
        services.AddNoeWebStreaming();
        services.AddNoeInMemoryEventStream();
        services.AddNoeRealtime();
        services.AddNoeWebVoice(_dir.FullName);
        services.AddNoeLiveProjections(Path.Combine(_dir.FullName, "live.db"));
        services.AddSingleton<IIdentityStore>(_identity);
        services.AddSingleton<IIdentitySessionService, IdentitySessionService>();
        services.AddSingleton(_ => new VaultKeyRing(VaultKeyMaterial.Generate(), TimeProvider.System));
        services.AddSingleton<IVaultService>(sp => new VaultService(sp.GetRequiredService<VaultKeyRing>(), _store, policy: policy));
        services.AddSingleton<LiveTeamSubscriptionStore>();
        services.AddSingleton<INoeTeamSubscriptionService, TeamSubscriptionService>();
        services.AddSingleton(dispatch);
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<INoeWorkboardService, WorkboardOrchestrationService>();
        services.AddSingleton<INoeBotIntelligenceService>(sp => BotIntelligenceService.Create(
            sp.GetRequiredService<SqliteLiveWorkspaceStore>(), sp.GetRequiredService<INoeRealtimeBroker>()));

        _app = builder.Build();
        // Supply identity only. The production resolver looks up the session and membership on every request.
        _app.Use((http, next) =>
        {
            http.User = Claims(http.Request.Headers["X-Test-User"].ToString(), http.Request.Headers["X-Test-Team"].ToString());
            return next(http);
        });
        _app.MapNoeAppPagesAndCommands();
        _app.MapNoeTeamSubscriptionEndpoints();
        _app.MapNoeBotIntelligenceEndpoints();
        _app.MapNoeWorkboardEndpoints();
        _app.MapNoeVoiceEndpoints();
    }

    private static ClaimsPrincipal Claims(string user, string workspace) => new(new ClaimsIdentity(
        [new Claim(ClaimTypes.NameIdentifier, user), new Claim("noe:workspace_id", workspace),
         new Claim("noe:session_id", "session-" + user)], "test"));

    private HttpClient Client(ViewerContext viewer)
    {
        var client = _app.GetTestClient();
        client.DefaultRequestHeaders.Add("X-Test-User", viewer.UserId.Value);
        client.DefaultRequestHeaders.Add("X-Test-Team", viewer.WorkspaceId.Value);
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        return client;
    }

    public async Task InitializeAsync()
    {
        await _app.StartAsync();
        var now = DateTimeOffset.UtcNow;
        await _identity.ExecuteAsync(tx =>
        {
            foreach (var name in new[] { "Alice", "Bob", "Charlie" })
            {
                var user = new UserId(name.ToLowerInvariant());
                tx.PutUser(new(new(user, name, user.Value, "#123456", now), null));
                tx.PutSession(new(new(new("session-" + user.Value), user, "device", now, now, now.AddHours(1),
                    Sha256Digest.New()), Sha256Digest.New(), now.AddHours(2)));
            }
            return true;
        }, default);

        async Task<ViewerContext> Owner(string name, string team)
        {
            var owner = new ViewerContext(new(name.ToLowerInvariant()), name, name.ToLowerInvariant(), new("initial"), WorkspaceRole.Owner);
            var created = await Teams.CreateTeamAsync(owner, new(team));
            return owner with { WorkspaceId = created.TeamId };
        }

        _alice = await Owner("Alice", "Team Alpha");
        _bob = await Owner("Bob", "Team Beta");
        Assert.NotEqual(_alice.WorkspaceId, _bob.WorkspaceId);
        _charlie = new(new("charlie"), "Charlie", "charlie", _alice.WorkspaceId, WorkspaceRole.Collaborator);
        await _identity.ExecuteAsync(tx =>
        {
            tx.PutMember(new(_alice.WorkspaceId, _charlie.UserId, _charlie.Role, _alice.UserId, now));
            return true;
        }, default);

        _alpha = Client(_alice);
        _beta = Client(_bob);
        _collaborator = Client(_charlie);
        await Teams.UpsertSubscriptionAsync(_alice, OpenAi);
        await Teams.UpsertSubscriptionAsync(_alice, Gemini);
        await Teams.UpsertSubscriptionAsync(_bob, Anthropic);
        await Teams.UpdateModelDefaultsAsync(_alice, new("openai", OpenAi.DefaultModelId, OpenAi.DefaultModelId, Gemini.DefaultModelId));
        await Teams.UpdateModelDefaultsAsync(_bob, new("anthropic", Anthropic.DefaultModelId, Anthropic.DefaultModelId, Anthropic.DefaultModelId));

        // The same slug in both teams forces project lookup to respect workspace boundaries.
        _alphaProject = await CreateProject(_collaborator, "Alpha");
        _betaProject = await CreateProject(_beta, "Beta");
        Assert.NotEqual(_alphaProject, _betaProject);
    }

    [Fact]
    public async Task McpTransportChecksWorkspaceOriginAndRequestSize()
    {
        var board = await _alpha.GetFromJsonAsync<WorkboardSnapshot>($"{_alphaProject}/workboard", NoeJsonConventions.Options);
        var endpoint = $"/api/threads/{board!.BotThreadId.Value}/mcp";
        var request = new { jsonrpc = "2.0", id = 1, method = "tools/list" };

        using var response = await _collaborator.PostAsJsonAsync(endpoint, request);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Contains("search_tool", await response.Content.ReadAsStringAsync());
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.PostAsJsonAsync(endpoint, request)).StatusCode);

        using var external = new HttpRequestMessage(HttpMethod.Post, endpoint) { Content = JsonContent.Create(request) };
        external.Headers.Add("Origin", "https://other.invalid");
        Assert.Equal(HttpStatusCode.Forbidden, (await _alpha.SendAsync(external)).StatusCode);

        var oversized = new { jsonrpc = "2.0", id = 1, method = "tools/list", extra = new string('x', 65_537) };
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, (await _alpha.PostAsJsonAsync(endpoint, oversized)).StatusCode);
    }

    private static async Task<string> CreateProject(HttpClient client, string name)
    {
        using var response = await client.PostAsJsonAsync("/cmd/projects", new { name, slug = "shared" });
        var project = await response.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<JsonElement>();
        return "/api/projects/" + project.GetProperty("projectId").GetString();
    }

    public async Task DisposeAsync()
    {
        _alpha?.Dispose();
        _beta?.Dispose();
        _collaborator?.Dispose();
        await _app.DisposeAsync();
        _dir.Delete(true);
    }

    private static void AssertSanitized(string text)
    {
        foreach (var provider in new[] { OpenAi, Gemini, Anthropic })
            Assert.DoesNotContain(provider.SecretCredential!, text);
    }

    [Fact]
    public async Task OnlyTheTeamsProvidersResolveAndAllStoredCredentialsAreEncryptedAndScoped()
    {
        var records = _store.Load()!.Records.Values.ToArray();
        Assert.Equal(3, records.Length);
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        foreach (var file in _dir.EnumerateFiles())
        {
            if (!file.Exists) continue;
            AssertSanitized(Encoding.UTF8.GetString(await File.ReadAllBytesAsync(file.FullName)));
        }

        async Task Verify(WorkspaceId team, params UpsertTeamSubscriptionRequest[] expected)
        {
            var providers = await Teams.ResolveTeamProvidersAsync(team);
            Assert.Equal(expected.Select(p => p.ProviderKey), providers.Select(p => p.ProviderKey));
            foreach (var (request, provider) in expected.Zip(providers))
            {
                Assert.Equal(team, provider.TeamId);
                Assert.Equal(request.SecretCredential, provider.DecryptedSecret);
                Assert.Equal(request.DefaultModelId, provider.DefaultModelId);
                Assert.Equal(request.DefaultModelId, Assert.Single(provider.EnabledModelIds));
                var record = Assert.Single(records, r => r.Metadata.Name == $"team.sub.{provider.SubscriptionId}.secret");
                Assert.Equal(SecretScope.Provider, record.Metadata.Scope);
                Assert.Equal($"team:{team.Value}", record.Metadata.ScopeId);
                Assert.NotEmpty(record.Envelope.Nonce);
                Assert.NotEmpty(record.Envelope.Tag);
                Assert.NotEmpty(record.Envelope.Ciphertext);
                AssertSanitized(Encoding.UTF8.GetString(record.Envelope.Ciphertext));
            }
        }

        await Verify(_alice.WorkspaceId, OpenAi, Gemini);
        await Verify(_bob.WorkspaceId, Anthropic);
    }

    [Fact]
    public async Task OwnersAndCollaboratorSeeOnlySanitizedTeamModelsAndOnlyOwnersCanChangeThem()
    {
        async Task Verify(ViewerContext viewer, HttpClient client, params UpsertTeamSubscriptionRequest[] expected)
        {
            var team = Assert.Single((await client.GetFromJsonAsync<TeamSummaryDto[]>("/api/teams"))!);
            Assert.Equal(viewer.WorkspaceId, team.TeamId);
            Assert.Equal(viewer.Role, team.MyRole);
            var catalog = await Teams.GetTeamCatalogAsync(viewer);
            AssertSanitized(JsonSerializer.Serialize(catalog));
            var json = await client.GetStringAsync(Catalog);
            AssertSanitized(json);
            Assert.Equal(JsonSerializer.Serialize(catalog, JsonSerializerOptions.Web), json);
            Assert.Equal(team.TeamId, catalog.TeamId);
            Assert.Equal(expected[0].ProviderKey, catalog.DefaultProviderKey);
            Assert.Equal(expected[0].DefaultModelId, catalog.DefaultModelId);
            Assert.Equal(expected[0].DefaultModelId, catalog.DefaultCodingModelId);
            Assert.Equal(expected[^1].DefaultModelId, catalog.DefaultCompactionModelId);
            Assert.Equal(expected.Select(p => p.ProviderKey).Order(), catalog.Subscriptions.Select(p => p.ProviderKey).Order());
            Assert.Equal(expected.Select(p => p.DefaultModelId).Order(), catalog.EnabledModels.Select(m => m.ModelId).Order());
            Assert.All(catalog.Subscriptions, s =>
            {
                Assert.Equal(team.TeamId, s.TeamId);
                Assert.True(s.HasCredential);
                Assert.Equal("configured", s.MaskedHint);
            });
        }

        var subscription = (await Teams.GetTeamCatalogAsync(_alice)).Subscriptions.Single(s => s.ProviderKey == "openai");
        using var foreign = Client(_charlie with { WorkspaceId = _bob.WorkspaceId });
        Assert.Equal(HttpStatusCode.Forbidden, (await foreign.GetAsync(Catalog)).StatusCode);
        var betaSubscription = Assert.Single((await Teams.GetTeamCatalogAsync(_bob)).Subscriptions);
        foreach (var (client, id) in new[] { (_collaborator, subscription.SubscriptionId), (foreign, betaSubscription.SubscriptionId) })
        {
            Assert.Equal(HttpStatusCode.Forbidden, (await client.PostAsJsonAsync(Subscriptions, OpenAi)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await client.PutAsJsonAsync($"{Subscriptions}/{id}", OpenAi)).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await client.DeleteAsync($"{Subscriptions}/{id}")).StatusCode);
            Assert.Equal(HttpStatusCode.Forbidden, (await client.PutAsJsonAsync(Defaults, new UpdateTeamModelDefaultsRequest())).StatusCode);
        }
        await Verify(_alice, _alpha, OpenAi, Gemini);
        await Verify(_charlie, _collaborator, OpenAi, Gemini);
        await Verify(_bob, _beta, Anthropic);
    }

    [Fact]
    public async Task SoulRulesRoutinesAndAutoLearnedSkillsStayWithTheirProjectAndTeam()
    {
        const string rule = "Always check the Alpha ledger.";
        var json = BotIntelligenceEndpoints.JsonOptions;
        (await _alpha.PostAsJsonAsync($"{_alphaProject}/soul/rules", new CreateBotRuleRequest(rule))).EnsureSuccessStatusCode();
        var soul = await _collaborator.GetFromJsonAsync<BotSoulSnapshot>($"{_alphaProject}/soul", json);
        var saved = Assert.Single(soul!.Rules);
        Assert.Equal(rule, saved.RuleText);
        var routine = Assert.Single((await _collaborator.GetFromJsonAsync<BotRoutineSummary[]>($"{_alphaProject}/routines", json))!);
        Assert.True(routine.AutoLearnSkills);
        (await _alpha.PostAsync($"{_alphaProject}/routines/{routine.RoutineId}/run", null)).EnsureSuccessStatusCode();
        var skill = Assert.Single((await _collaborator.GetFromJsonAsync<LearnedSkillSummary[]>($"{_alphaProject}/skills", json))!);
        Assert.True(skill.AutoLearned);
        Assert.Equal(routine.RoutineId, skill.SourceRoutineId);
        Assert.Contains(rule, skill.ContentMarkdown);

        var custom = new CreateRoutineRequest("Alpha audit", "", RoutineTriggerKind.Manual, null, "Review the Alpha ledger.");
        (await _alpha.PostAsJsonAsync($"{_alphaProject}/routines", custom)).EnsureSuccessStatusCode();
        Assert.Contains(custom.Name, await _collaborator.GetStringAsync($"{_alphaProject}/routines"));
        var betaRoutine = Assert.Single((await _beta.GetFromJsonAsync<BotRoutineSummary[]>($"{_betaProject}/routines", json))!);
        Assert.NotEqual(routine.RoutineId, betaRoutine.RoutineId);
        Assert.Equal(LiveRoutineStore.AutoLearnName, betaRoutine.Name);
        var betaSoul = await _beta.GetFromJsonAsync<BotSoulSnapshot>($"{_betaProject}/soul", json);
        Assert.Empty(betaSoul!.Rules);
        Assert.DoesNotContain(rule, betaSoul.InstructionsMarkdown);
        Assert.Empty((await _beta.GetFromJsonAsync<LearnedSkillSummary[]>($"{_betaProject}/skills", json))!);

        foreach (var path in new[] { "soul", "routines", "skills" })
        {
            Assert.Equal(HttpStatusCode.NotFound, (await _beta.GetAsync($"{_alphaProject}/{path}")).StatusCode);
            Assert.Equal(HttpStatusCode.NotFound, (await _collaborator.GetAsync($"{_betaProject}/{path}")).StatusCode);
        }
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.DeleteAsync($"{_betaProject}/soul/rules/{saved.RuleId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.DeleteAsync($"{_betaProject}/skills/{skill.SkillId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.PostAsync($"{_betaProject}/routines/{routine.RoutineId}/run", null)).StatusCode);
    }

    [Fact]
    public async Task CollaboratorCanCompleteAlphaMissionStepsButCannotReadOrChangeBetaWork()
    {
        foreach (var alias in new[] { "api", "web" })
            (await _alpha.PostAsJsonAsync($"{_alphaProject}/repos", new AttachProjectRepoRequest(alias, "/alpha/" + alias)))
                .EnsureSuccessStatusCode();
        var prompt = new { promptText = "Alpha ledger:\n1. Inspect api\n2. Check web" };
        var json = NoeJsonConventions.Options;
        using var triage = await _collaborator.PostAsJsonAsync($"{_alphaProject}/work-items/triage", prompt);
        var steps = (await triage.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<WorkItemSummary[]>(json))!;
        Assert.Equal([1, 2], steps.Select(s => s.StepOrder));
        Assert.NotNull(Assert.Single(steps.Select(s => s.MissionId).Distinct()));
        Assert.Equal(["api", "web"], steps.Select(s => Assert.Single(s.TargetRepoAliases)));
        string first = $"/api/work-items/{steps[0].WorkItemId}";
        var done = new { status = "done", proofSummary = "Alpha tests passed" };
        (await _collaborator.PatchAsJsonAsync(first, done)).EnsureSuccessStatusCode();
        var board = await _alpha.GetFromJsonAsync<WorkboardSnapshot>($"{_alphaProject}/workboard", json);
        Assert.Equal(["/alpha/api", "/alpha/web"], board!.Repositories.Select(r => r.LocalPath).Order());
        Assert.Equal(2, board.Items.Count);
        Assert.Equal(WorkItemStatus.Done, Assert.Single(board.Items, i => i.WorkItemId == steps[0].WorkItemId).Status);

        var betaItem = new CreateWorkItemRequest("Beta inventory", "Count stock", AutoSpawn: false);
        (await _beta.PostAsJsonAsync($"{_betaProject}/work-items", betaItem)).EnsureSuccessStatusCode();
        var betaBoard = await _beta.GetFromJsonAsync<WorkboardSnapshot>($"{_betaProject}/workboard", json);
        Assert.Empty(betaBoard!.Repositories);
        var item = Assert.Single(betaBoard.Items);
        Assert.Equal(betaItem.Title, item.Title);
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.GetAsync($"{_alphaProject}/workboard")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.DeleteAsync($"{_betaProject}/repos/{board.Repositories[0].RepoId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.PatchAsJsonAsync(first, done)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _collaborator.GetAsync($"{_betaProject}/workboard")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _collaborator.PostAsJsonAsync($"{_betaProject}/work-items/triage", prompt)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _collaborator.PatchAsJsonAsync($"/api/work-items/{item.WorkItemId}", done)).StatusCode);
    }

    [Fact]
    public async Task VoicePlaybackRequiresMembershipEvenWithTheExactSnippetUrl()
    {
        static async Task<VoiceSnippetDto> Upload(HttpClient client, byte[] bytes)
        {
            using var content = new ByteArrayContent(bytes);
            content.Headers.ContentType = new("audio/wav");
            using var response = await client.PostAsync("/api/voice/snippets", content);
            return (await response.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<VoiceSnippetDto>())!;
        }

        var alphaAudio = "RIFF0000WAVEalpha"u8.ToArray();
        var betaAudio = "RIFF0000WAVEbeta"u8.ToArray();
        var alpha = await Upload(_alpha, alphaAudio);
        var beta = await Upload(_beta, betaAudio);
        Assert.Equal(alphaAudio, await _collaborator.GetByteArrayAsync(alpha.PlaybackUrl));
        Assert.Equal(betaAudio, await _beta.GetByteArrayAsync(beta.PlaybackUrl));
        Assert.Equal(HttpStatusCode.NotFound, (await _beta.GetAsync(alpha.PlaybackUrl)).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await _collaborator.GetAsync(beta.PlaybackUrl)).StatusCode);
        var snippets = _app.Services.GetRequiredService<VoiceSnippetStore>();
        Assert.False(snippets.TryResolvePath(_bob.WorkspaceId, alpha.SnippetId, out _, out _));
        Assert.False(snippets.TryResolvePath(_alice.WorkspaceId, beta.SnippetId, out _, out _));
    }

    private NoeRealtimeHub Hub(ViewerContext viewer)
    {
        var http = new DefaultHttpContext { User = Claims(viewer.UserId.Value, viewer.WorkspaceId.Value) };
        var feature = Substitute.For<IHttpContextFeature>();
        feature.HttpContext.Returns(http);
        var features = new FeatureCollection();
        features.Set(feature);
        var caller = Substitute.For<HubCallerContext>();
        caller.Features.Returns(features);
        caller.Items.Returns(new Dictionary<object, object?>());
        var hub = ActivatorUtilities.CreateInstance<NoeRealtimeHub>(_app.Services, new NoeCircuitContext(_app.Services));
        hub.Context = caller;
        return hub;
    }

    [Fact]
    public async Task SignalRStreamsDeliverOnlyTheirTeamsBotAndMissionChangesEvenWithIdenticalFocus()
    {
        using var denied = Hub(_charlie with { WorkspaceId = _bob.WorkspaceId });
        await Assert.ThrowsAsync<HubException>(() => denied.OnConnectedAsync());
        using var alpha = Hub(_charlie);
        using var beta = Hub(_bob);
        await alpha.OnConnectedAsync();
        await beta.OnConnectedAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        string focus = _alphaProject.Split('/')[^1];
        var alphaEvents = alpha.StreamEvents(null, focus, null, timeout.Token).ToListAsync(timeout.Token).AsTask();
        var betaEvents = beta.StreamEvents(null, focus, null, timeout.Token).ToListAsync(timeout.Token).AsTask();
        Assert.NotNull(alpha.Heartbeat().SubscriptionId);
        Assert.NotNull(beta.Heartbeat().SubscriptionId);

        static async Task Publish(HttpClient client, string project, string name)
        {
            (await client.PostAsJsonAsync($"{project}/soul/rules", new CreateBotRuleRequest($"Always check {name}.")))
                .EnsureSuccessStatusCode();
            var item = new CreateWorkItemRequest(name, "Run checks", AutoSpawn: false);
            (await client.PostAsJsonAsync($"{project}/work-items", item)).EnsureSuccessStatusCode();
        }

        await Publish(_alpha, _alphaProject, "Alpha audit");
        await Publish(_beta, _betaProject, "Beta audit");
        // Disconnect after synchronous local fan-out so each reader drains its entire queue without a quiet-time guess.
        await alpha.OnDisconnectedAsync(null);
        await beta.OnDisconnectedAsync(null);
        static void Verify(List<NoeRealtimeEvent> events, WorkspaceId team, string project, string title)
        {
            Assert.All(events, e =>
            {
                Assert.Equal(team, e.WorkspaceId);
                Assert.Equal(project, "/api/projects/" + e.ProjectId?.Value);
                AssertSanitized(e.PayloadJson);
            });
            Assert.Collection(events,
                e => Assert.Equal(BotIntelligenceService.UpdatedEventName, e.EventName),
                e =>
                {
                    Assert.Equal("work_item.updated", e.EventName);
                    Assert.Contains(title, e.PayloadJson);
                });
        }
        Verify(await alphaEvents, _alice.WorkspaceId, _alphaProject, "Alpha audit");
        Verify(await betaEvents, _bob.WorkspaceId, _betaProject, "Beta audit");
    }
}
