using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using Noe.Web.Voice;

namespace Noe.Web.Tests.Auth;

public sealed class TeamSwitchAndSessionTests : IDisposable
{
    private const string Phrase = "correct horse battery staple";
    private const string Catalog = "/api/teams/current/catalog";
    private const string Subscriptions = "/api/teams/current/subscriptions";
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-team-switch-");

    public void Dispose() => _directory.Delete(true);

    private async Task<WebApplication> StartAsync(bool demo = false, Action<WebApplication>? configure = null)
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        var services = builder.Services;
        services.AddRazorComponents();
        services.AddNoeIdentitySessions(o => o.PassphraseIterations = PassphraseVerifier.MinimumIterations,
            o => o.AllowedHosts.Add("localhost:80"));
        services.AddNoeWebCore(o => o.AllowAnonymousLocalViewer = demo);
        services.AddNoeWebStreaming(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
        services.AddNoeInMemoryEventStream();
        var database = Path.Combine(_directory.FullName, "live.db");
        if (demo)
        {
            // Only the seeded reader has the demo snapshot. Host guards still require sessions for APIs.
            services.AddNoeSeededProjections();
            services.AddSingleton(_ => new SqliteLiveWorkspaceStore(database));
        }
        else
            services.AddNoeLiveProjections(database);
        services.AddSingleton<LiveTeamSubscriptionStore>();
        services.AddSingleton<INoeTeamSubscriptionService, TeamSubscriptionService>();
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<INoeWorkboardService, WorkboardOrchestrationService>();
        services.AddSingleton<INoeBotIntelligenceService>(sp =>
            BotIntelligenceService.Create(sp.GetRequiredService<SqliteLiveWorkspaceStore>()));
        services.AddNoeWebVoice(_directory.FullName);

        var app = builder.Build();
        app.Use((http, next) =>
        {
            http.Connection.RemoteIpAddress = IPAddress.Loopback;
            return next();
        });
        app.UseNoeHostGuards();
        app.UseNoeHttpContextUserBridge();
        app.MapNoeAuthEndpoints();
        app.MapNoeAppPagesAndCommands();
        app.MapNoeTeamSubscriptionEndpoints();
        app.MapNoeWorkboardEndpoints();
        app.MapNoeBotIntelligenceEndpoints();
        app.MapNoeVoiceEndpoints();
        configure?.Invoke(app);
        await app.StartAsync();
        return app;
    }

    private static HttpClient Client(WebApplication app)
    {
        var client = app.GetTestClient();
        client.DefaultRequestHeaders.Add("Origin", "http://localhost");
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        return client;
    }

    private static string Cookie(HttpResponseMessage response, string name) =>
        Assert.Single(response.Headers.GetValues("Set-Cookie"),
            c => c.StartsWith(name + "=", StringComparison.Ordinal)).Split(';')[0];

    private static async Task<string> SetupAsync(HttpClient owner)
    {
        using var setup = await owner.PostAsJsonAsync("/auth/setup",
            new { handle = "alice", displayName = "Alice", workspace = "Team A", passphrase = Phrase });
        Assert.Equal(HttpStatusCode.Redirect, setup.StatusCode);
        var session = Cookie(setup, "noe_session");
        owner.DefaultRequestHeaders.Add("Cookie", session);
        return session;
    }

    private static async Task SwitchAsync(HttpClient client, string session, WorkspaceId team)
    {
        using var response = await client.PostAsJsonAsync("/auth/workspace", new { workspaceId = team.Value });
        Assert.Equal(HttpStatusCode.Redirect, response.StatusCode);
        var workspace = Cookie(response, "noe_ws");
        Assert.Equal($"noe_ws={team.Value}", workspace);
        client.DefaultRequestHeaders.Remove("Cookie");
        client.DefaultRequestHeaders.Add("Cookie", $"{session}; {workspace}");
    }

    private static async Task<T> PostAsync<T>(HttpClient client, string path, object body)
    {
        using var response = await client.PostAsJsonAsync(path, body);
        return (await response.EnsureSuccessStatusCode().Content.ReadFromJsonAsync<T>())!;
    }

    private static async Task<string> CreateProjectAsync(HttpClient owner, string name) =>
        (await PostAsync<JsonElement>(owner, "/cmd/projects", new { name })).GetProperty("projectId").GetString()!;

    private static async Task<TeamSubscriptionSummaryDto> SubscribeAsync(HttpClient owner, string model)
    {
        var subscription = await PostAsync<TeamSubscriptionSummaryDto>(owner, Subscriptions,
            new UpsertTeamSubscriptionRequest("cli", "codex-cli", model, TeamSubscriptionKind.CodexCli, DefaultModelId: model));
        using var defaults = await owner.PutAsJsonAsync("/api/teams/current/model-defaults",
            new UpdateTeamModelDefaultsRequest("cli", model));
        defaults.EnsureSuccessStatusCode();
        return subscription;
    }

    private static async Task AssertCatalogAsync(HttpClient owner, TeamSummaryDto team,
        TeamSubscriptionSummaryDto expected, TeamSubscriptionSummaryDto other)
    {
        var json = await owner.GetStringAsync(Catalog);
        var catalog = JsonSerializer.Deserialize<TeamModelCatalogSnapshot>(json, JsonSerializerOptions.Web)!;
        Assert.Equal(team.TeamId, catalog.TeamId);
        Assert.Equal(team.Name, catalog.TeamName);
        Assert.Equal(expected.DefaultModelId, catalog.DefaultModelId);
        var sub = Assert.Single(catalog.Subscriptions);
        Assert.Equal(team.TeamId, sub.TeamId);
        Assert.Equal(expected.SubscriptionId, sub.SubscriptionId);
        Assert.Equal(expected.DefaultModelId, Assert.Single(sub.Models).ModelId);
        Assert.Equal(expected.DefaultModelId, Assert.Single(catalog.EnabledModels).ModelId);
        Assert.DoesNotContain(other.TeamId.Value, json);
        Assert.DoesNotContain(other.SubscriptionId, json);
        Assert.DoesNotContain(other.DefaultModelId!, json);
    }

    [Fact]
    public async Task SwitchingWorkspaceRoundTripsOnlyTheSelectedCatalogAndProjects()
    {
        await using var app = await StartAsync();
        using var owner = Client(app);
        var session = await SetupAsync(owner);
        var a = Assert.Single((await owner.GetFromJsonAsync<TeamSummaryDto[]>("/api/teams"))!);
        var projectA = await CreateProjectAsync(owner, "Alpha");
        var subA = await SubscribeAsync(owner, "model-alpha");
        var b = await PostAsync<TeamSummaryDto>(owner, "/api/teams", new CreateTeamRequest("Team B"));
        Assert.NotEqual(a.TeamId, b.TeamId);

        await SwitchAsync(owner, session, b.TeamId);
        Assert.Empty((await owner.GetFromJsonAsync<TeamModelCatalogSnapshot>(Catalog))!.Subscriptions);
        var projectB = await CreateProjectAsync(owner, "Beta");
        var subB = await SubscribeAsync(owner, "model-beta");

        await SwitchAsync(owner, session, a.TeamId);
        await AssertCatalogAsync(owner, a, subA, subB);
        await AssertStatusAsync(owner, HttpStatusCode.OK, $"/api/projects/{projectA}/workboard");
        await AssertStatusAsync(owner, HttpStatusCode.NotFound, $"/api/projects/{projectB}/workboard");
        using var delete = await owner.DeleteAsync($"{Subscriptions}/{subB.SubscriptionId}");
        Assert.Equal(HttpStatusCode.NotFound, delete.StatusCode);

        await SwitchAsync(owner, session, b.TeamId);
        await AssertCatalogAsync(owner, b, subB, subA);
        await AssertStatusAsync(owner, HttpStatusCode.OK, $"/api/projects/{projectB}/workboard");
        await AssertStatusAsync(owner, HttpStatusCode.NotFound, $"/api/projects/{projectA}/workboard");
    }

    private static async Task<string> UploadAsync(HttpClient owner)
    {
        var wav = Convert.FromHexString("524946462600000057415645666D74201000000001000100803E0000007D00000200100064617461020000000000");
        using var audio = new ByteArrayContent(wav) { Headers = { ContentType = new("audio/wav") } };
        using var response = await owner.PostAsync("/api/voice/snippets", audio);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        return (await response.Content.ReadFromJsonAsync<VoiceSnippetDto>())!.PlaybackUrl;
    }

    private static string[] ResourcePaths(string project, string playback) =>
    [
        $"/api/projects/{project}/workboard", $"/api/projects/{project}/soul",
        $"/api/projects/{project}/routines", $"/api/projects/{project}/skills", playback
    ];

    private static async Task AssertStatusAsync(HttpClient client, HttpStatusCode expected, params string[] paths)
    {
        foreach (var path in paths)
        {
            using var response = await client.GetAsync(path);
            Assert.True(response.StatusCode == expected, $"GET {path} expected {expected}, got {response.StatusCode}");
        }
    }

    [Fact]
    public async Task MemberOfTeamAOnlyCannotSelectTeamBOrReadItsProjectAndVoiceSnippet()
    {
        await using var app = await StartAsync();
        using var owner = Client(app);
        var session = await SetupAsync(owner);
        var invite = await PostAsync<JsonElement>(owner, "/cmd/members/invite", new { role = "Collaborator" });
        using var member = Client(app);
        using var accepted = await member.PostAsJsonAsync("/auth/invite", new
        {
            token = invite.GetProperty("token").GetString(), handle = "bob", displayName = "Bob", passphrase = Phrase
        });
        Assert.Equal(HttpStatusCode.Redirect, accepted.StatusCode);
        member.DefaultRequestHeaders.Add("Cookie", Cookie(accepted, "noe_session"));
        var b = await PostAsync<TeamSummaryDto>(owner, "/api/teams", new CreateTeamRequest("Team B"));
        await SwitchAsync(owner, session, b.TeamId);
        var paths = ResourcePaths(await CreateProjectAsync(owner, "Beta"), await UploadAsync(owner));
        await AssertStatusAsync(owner, HttpStatusCode.OK, paths);

        using var denied = await member.PostAsJsonAsync("/auth/workspace", new { workspaceId = b.TeamId.Value });
        Assert.Equal(HttpStatusCode.Forbidden, denied.StatusCode);
        Assert.Equal("Team A", (await member.GetFromJsonAsync<TeamModelCatalogSnapshot>(Catalog))!.TeamName);
        await AssertStatusAsync(member, HttpStatusCode.NotFound, paths);
    }

    [Fact]
    public async Task LogoutRevokesCapturedCircuitAndRejectsTheSameSessionCookieImmediately()
    {
        NoeCircuitContext? circuit = null;
        await using var app = await StartAsync(configure: host => host.MapGet("/test/circuit", async (HttpContext http) =>
        {
            circuit = new NoeCircuitContext(http.RequestServices);
            await circuit.CaptureAsync(http);
        }));
        using var owner = Client(app);
        await SetupAsync(owner);
        var paths = ResourcePaths(await CreateProjectAsync(owner, "Alpha"), await UploadAsync(owner));
        await AssertStatusAsync(owner, HttpStatusCode.OK, ["/test/circuit", Catalog, .. paths]);
        Assert.NotNull(circuit);
        Assert.NotNull(circuit.SessionId);
        Assert.NotNull(await circuit.RefreshAndValidateAsync());

        // TestServer keeps our original Cookie header even when logout expires the browser cookie.
        using var logout = await owner.PostAsync("/auth/logout", null);
        Assert.Equal(HttpStatusCode.Redirect, logout.StatusCode);
        Assert.Null(await circuit.RefreshAndValidateAsync());
        Assert.True(circuit.IsRevoked);
        Assert.Null(circuit.Viewer);
        await AssertStatusAsync(owner, HttpStatusCode.Unauthorized, [Catalog, .. paths]);
    }

    [Fact]
    public async Task AnonymousDemoShareIsStandaloneAndDoesNotGrantApiAccess()
    {
        await using var app = await StartAsync(demo: true);
        using var anonymous = Client(app);
        using var share = await anonymous.GetAsync("/s/demo");
        Assert.Equal(HttpStatusCode.OK, share.StatusCode);
        Assert.False(share.Headers.Contains("Set-Cookie"));
        Assert.Contains("default-src 'none'", Assert.Single(share.Headers.GetValues("Content-Security-Policy")));
        var html = await share.Content.ReadAsStringAsync();
        Assert.Contains("Multiplexed SSE Replay Walkthrough", html);
        Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("/sse/app", html);
        await AssertStatusAsync(anonymous, HttpStatusCode.Unauthorized, [Catalog, "/api/teams",
            .. ResourcePaths("prj-noe", "/api/voice/snippets/demo")]);
    }
}
