using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.CodeAlta.Bridge;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class TeamSubscriptionTests : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-teams-");
    private readonly InMemoryIdentityStore _identity = new();
    private readonly VaultKeyRing _keys = new(VaultKeyMaterial.Generate(), TimeProvider.System);
    private readonly VaultService _vault;
    private readonly IdentitySessionService _sessions;
    private readonly SqliteLiveWorkspaceStore _db;
    private readonly TeamSubscriptionService _service;
    private readonly List<WorkspaceId> _invalidated = [];
    private static readonly ViewerContext User = new(new("one"), "Owner", "owner", new("initial"), WorkspaceRole.Owner);
    private const string Secret = "sk-private-sentinel-19af";

    public TeamSubscriptionTests()
    {
        _db = new(Path.Combine(_directory.FullName, "teams.db"));
        _sessions = new(_identity, Options.Create(new IdentitySessionOptions()), TimeProvider.System);
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        _vault = new(_keys, policy: policy);
        _service = new(new(_db), _identity, _sessions, _vault, team =>
        {
            _invalidated.Add(team);
            return Task.CompletedTask;
        }, (_, _, id) => id == "dynamic" ? true : null);
    }

    private async Task<ViewerContext> Create(string name)
    {
        await _identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(User.UserId, User.DisplayName, User.Handle, "#abcdef", DateTimeOffset.UtcNow), null));
            return true;
        }, default);
        var team = await _service.CreateTeamAsync(User, new(name));
        Assert.Equal(WorkspaceRole.Owner, team.MyRole);
        return User with { WorkspaceId = team.TeamId };
    }

    private static UpsertTeamSubscriptionRequest Api(string? key = Secret, string model = "gemini-2.5-flash") =>
        new("api", "google-genai", "Gemini", TeamSubscriptionKind.ApiKey, key, DefaultModelId: model,
            EnabledModelIds: [model, "dynamic", "text"]);

    [Fact]
    public async Task NativeAutomaticDefaultUsesAnAvailableModelAndReportsItsName()
    {
        var team = await Create("Codex");
        var cli = Substitute.For<ICodexModelDiscovery>();
        cli.DiscoverAsync(team.WorkspaceId, Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<IReadOnlyList<string>>(["gpt-6-luna", "gpt-5.4-mini"]));
        var service = new TeamSubscriptionService(new(_db), _identity, _sessions, discovery: cli);
        await service.UpsertSubscriptionAsync(team, new("codex", "codex-cli", "Codex CLI",
            TeamSubscriptionKind.CodexCli, DefaultModelId: "auto", UseAsFirstDefault: true));

        Assert.Equal("Automatic", Assert.Single((await service.GetTeamCatalogAsync(team)).EnabledModels).DisplayName);
        Assert.True(await service.DiscoverModelsAsync(team, false));

        var catalog = await service.GetTeamCatalogAsync(team);
        Assert.Equal("gpt-6-luna", catalog.DefaultModelId);
        Assert.Equal("GPT-6 Luna", Assert.Single(catalog.EnabledModels, model => model.IsDefault).DisplayName);
        Assert.Equal(catalog.DefaultModelId, Assert.Single(await service.ResolveTeamProvidersAsync(team.WorkspaceId)).DefaultModelId);

        await service.UpdateModelDefaultsAsync(team, new("codex", "gpt-5.4-mini"));
        Assert.Equal("gpt-5.4-mini", Assert.Single(await service.ResolveTeamProvidersAsync(team.WorkspaceId)).DefaultModelId);
    }

    [Fact]
    public async Task SignedInCodexDiscoversModelsPersistsPinsAndIsolatesWorkspaces()
    {
        var team = await Create("Codex");
        var other = await Create("Other");
        var cli = Substitute.For<ICodexModelDiscovery>();
        cli.DiscoverAsync(team.WorkspaceId, Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<IReadOnlyList<string>>(["luna", "luna", "another"]));
        var service = new TeamSubscriptionService(new(_db), _identity, _sessions, discovery: cli);
        var account = await service.UpsertSubscriptionAsync(team,
            new("codex", "codex-cli", "Codex", TeamSubscriptionKind.CodexCli,
                DefaultModelId: "auto", EnabledModelIds: ["auto", "manual"]));
        Assert.False(await service.DiscoverModelsAsync(other, false));
        Assert.True(await service.DiscoverModelsAsync(team, false));
        Assert.True(await service.DiscoverModelsAsync(team, false));
        await cli.Received(1).DiscoverAsync(team.WorkspaceId, Arg.Any<CancellationToken>());
        Assert.Equal(["auto", "manual", "luna", "another"],
            (await service.GetTeamCatalogAsync(team)).EnabledModels.Select(m => m.ModelId));
        await service.UpdateModelDefaultsAsync(team, new("codex", "luna"));
        var reopened = new TeamSubscriptionService(new(_db), _identity, _sessions);
        var resolved = Assert.Single(await reopened.ResolveTeamProvidersAsync(team.WorkspaceId));
        Assert.Equal("luna", resolved.DefaultModelId);
        Assert.Contains("luna", resolved.EnabledModelIds);
        Assert.Empty(await reopened.ResolveTeamProvidersAsync(other.WorkspaceId));
        cli.DiscoverAsync(team.WorkspaceId, Arg.Any<CancellationToken>())
            .Returns(Task.FromException<IReadOnlyList<string>>(new InvalidOperationException()));
        Assert.False(await service.DiscoverModelsAsync(team, true));
        Assert.Contains((await service.GetTeamCatalogAsync(team)).EnabledModels, m => m.IsDefault && m.ModelId == "luna");
        await service.DeleteSubscriptionAsync(team, account.SubscriptionId);
        Assert.Empty((await service.GetTeamCatalogAsync(team)).EnabledModels);
    }

    [Fact]
    public async Task OpenCodeDiscoverySharesWorkspaceCatalogWithoutMixingCliProviders()
    {
        var team = await Create("Local models");
        var other = await Create("Separate workspace");
        var codex = Substitute.For<ICodexModelDiscovery>();
        codex.DiscoverAsync(team.WorkspaceId, Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<IReadOnlyList<string>>(["luna"]));
        var openCode = Substitute.For<IOpenCodeModelDiscovery>();
        openCode.DiscoverAsync(team.WorkspaceId, Arg.Any<CancellationToken>())
            .Returns(Task.FromResult<IReadOnlyList<string>>(["opencode/quick-free", "unexpected"]));
        var service = new TeamSubscriptionService(new(_db), _identity, _sessions,
            discovery: codex, openCodeDiscovery: openCode);
        await service.UpsertSubscriptionAsync(team,
            new("codex", "codex-cli", "Codex", TeamSubscriptionKind.CodexCli, DefaultModelId: "auto"));
        await service.UpsertSubscriptionAsync(team,
            new("opencode", "opencode-cli", "OpenCode", TeamSubscriptionKind.OpenCodeCli,
                DefaultModelId: "opencode/basic-free"));
        Assert.True(await service.DiscoverModelsAsync(team, false));
        var reopened = new TeamSubscriptionService(new(_db), _identity, _sessions);
        var subscriptions = (await reopened.GetTeamCatalogAsync(team)).Subscriptions;
        Assert.Equal(["auto", "luna"], subscriptions.Single(s => s.ProviderKey == "codex").Models.Select(m => m.ModelId));
        Assert.Equal(["opencode/basic-free", "opencode/quick-free"],
            subscriptions.Single(s => s.ProviderKey == "opencode").Models.Select(m => m.ModelId));
        Assert.Empty((await reopened.GetTeamCatalogAsync(other)).EnabledModels);
    }

    [Fact]
    public async Task FirstConnectionPicksADefaultAndLeavesOtherTeamsAndLaterDefaultsAlone()
    {
        var a = await Create("A");
        var b = await Create("B");
        var request = Api() with { UseAsFirstDefault = true };
        await _service.UpsertSubscriptionAsync(a, request);
        Assert.Equal("api", (await _service.GetTeamCatalogAsync(a)).DefaultProviderKey);
        Assert.Null((await _service.GetTeamCatalogAsync(b)).DefaultModelId);
        await _service.UpdateModelDefaultsAsync(a, new("api", "dynamic", "text", "dynamic"));
        await _service.UpsertSubscriptionAsync(a, request with { ProviderKey = "second" });
        var catalog = await _service.GetTeamCatalogAsync(a);
        Assert.Equal("api", catalog.DefaultProviderKey);
        Assert.Equal("dynamic", catalog.DefaultModelId);
        Assert.Equal("text", catalog.DefaultCodingModelId);
        Assert.Equal("dynamic", catalog.DefaultCompactionModelId);
    }

    [Fact]
    public async Task ScopedVaultAndCatalogSurviveRestartWithoutCredentialDisclosure()
    {
        var a = await Create("A");
        var b = await Create("B");
        var subscription = await _service.UpsertSubscriptionAsync(a, Api());
        await _service.UpsertSubscriptionAsync(b, Api("second-key", "other"));
        var snapshot = await _service.UpdateModelDefaultsAsync(a, new("api", "gemini-2.5-flash", "dynamic", "text"));
        Assert.True(subscription.HasCredential);
        Assert.Equal("configured", subscription.MaskedHint);
        Assert.True(snapshot.EnabledModels.Single(m => m.IsDefault).SupportsAudioInput);
        Assert.True(snapshot.EnabledModels.Single(m => m.IsCodingDefault).SupportsAudioInput);
        Assert.False(snapshot.EnabledModels.Single(m => m.IsCompactionDefault).SupportsAudioInput);
        Assert.DoesNotContain(Secret, JsonSerializer.Serialize(snapshot));
        var metadata = await _vault.ListAsync(new(PrincipalKind.System), SecretScope.Provider, $"team:{a.WorkspaceId.Value}", default);
        Assert.Equal($"team.sub.{subscription.SubscriptionId}.secret", Assert.Single(metadata.Value).Name);
        var next = new TeamSubscriptionService(new(new(_db.DatabasePath)), _identity, _sessions, _vault);
        var resolvedA = Assert.Single(await next.ResolveTeamProvidersAsync(a.WorkspaceId));
        var resolvedB = Assert.Single(await next.ResolveTeamProvidersAsync(b.WorkspaceId));
        Assert.Equal(Secret, resolvedA.DecryptedSecret);
        Assert.Equal("second-key", resolvedB.DecryptedSecret);
        Assert.DoesNotContain("other", resolvedA.EnabledModelIds);
        Assert.DoesNotContain("gemini-2.5-flash", resolvedB.EnabledModelIds);
        Assert.Null((await next.GetTeamCatalogAsync(b)).DefaultModelId);
        Assert.False(await next.DeleteSubscriptionAsync(b, subscription.SubscriptionId));
        await Assert.ThrowsAnyAsync<Exception>(() => next.UpsertSubscriptionAsync(b, Api("stolen"), subscription.SubscriptionId));
        await Assert.ThrowsAnyAsync<Exception>(() => next.UpdateModelDefaultsAsync(b, new("api", "gemini-2.5-flash")));
        var teams = await next.ListMyTeamsAsync(a);
        Assert.Equal(2, teams.Count);
        Assert.Equal("gemini-2.5-flash", teams.Single(t => t.IsCurrent).DefaultModelId);
        Assert.All(teams, t => Assert.Equal(1, t.SubscriptionCount));
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        foreach (var file in _directory.EnumerateFiles("teams.db*"))
        {
            if (!file.Exists) continue;
            Assert.DoesNotContain(Secret, Encoding.UTF8.GetString(await File.ReadAllBytesAsync(file.FullName)));
        }
    }

    [Theory]
    [InlineData(WorkspaceRole.Collaborator)]
    [InlineData(WorkspaceRole.Viewer)]
    public async Task MembershipIsRecheckedEvenForAStaleOwnerClaim(WorkspaceRole role)
    {
        var a = await Create("Team");
        var sub = await _service.UpsertSubscriptionAsync(a, Api());
        var member = a with { UserId = new("member"), Role = role };
        await _identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(member.UserId, "Member", "member", "#abcdef", DateTimeOffset.UtcNow), null));
            tx.PutMember(new(a.WorkspaceId, member.UserId, role, a.UserId, DateTimeOffset.UtcNow));
            return true;
        }, default);
        Assert.Equal(2, Assert.Single(await _service.ListMyTeamsAsync(member)).MemberCount);
        var memberCatalog = await _service.GetTeamCatalogAsync(member);
        var sharedSubscription = Assert.Single(memberCatalog.Subscriptions);
        Assert.Equal(sub.SubscriptionId, sharedSubscription.SubscriptionId);
        Assert.True(sharedSubscription.HasCredential);
        Assert.DoesNotContain(Secret, JsonSerializer.Serialize(memberCatalog));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => _service.UpsertSubscriptionAsync(member, Api()));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            _service.UpsertSubscriptionAsync(member with { Role = WorkspaceRole.Owner }, Api(), sub.SubscriptionId));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => _service.DeleteSubscriptionAsync(member, sub.SubscriptionId));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => _service.UpdateModelDefaultsAsync(member, new()));
        await _identity.ExecuteAsync(tx =>
        {
            tx.PutMember(tx.FindMember(a.WorkspaceId, member.UserId)! with { RemovedAt = DateTimeOffset.UtcNow });
            return true;
        }, default);
        Assert.Empty(await _service.ListMyTeamsAsync(member));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => _service.GetTeamCatalogAsync(member));
    }

    [Fact]
    public async Task MissingVaultAndEmbeddedCredentialsFailClosed()
    {
        var a = await Create("Team");
        var missing = new TeamSubscriptionService(new(_db), _identity, _sessions);
        var ex = await Assert.ThrowsAnyAsync<Exception>(() => missing.UpsertSubscriptionAsync(a, Api()));
        Assert.Contains("vault_unavailable", ex.Message);
        await Assert.ThrowsAnyAsync<Exception>(() => _service.UpsertSubscriptionAsync(a, Api() with { DisplayName = Secret }));
        await Assert.ThrowsAnyAsync<Exception>(() => _service.UpsertSubscriptionAsync(a, Api() with { ApiBaseUrl = "https://example.org/?token=abc" }));
        Assert.Empty((await _service.GetTeamCatalogAsync(a)).Subscriptions);
        Assert.Empty(_invalidated);
        await _service.UpsertSubscriptionAsync(a, Api());
        await Assert.ThrowsAnyAsync<Exception>(() => missing.ResolveTeamProvidersAsync(a.WorkspaceId));
    }

    [Fact]
    public async Task RotationModelChangesDisableAndDeleteInvalidateOnlyThatTeam()
    {
        var a = await Create("A");
        var b = await Create("B");
        var sub = await _service.UpsertSubscriptionAsync(a, Api());
        await _service.UpsertSubscriptionAsync(b, Api("b-sentinel"));
        _invalidated.Clear();
        var next = await _service.UpsertSubscriptionAsync(a, Api("rotated-secret"), sub.SubscriptionId);
        Assert.True(next.Revision > sub.Revision);
        await _service.UpsertSubscriptionAsync(a, Api(null, "gpt-4o-audio-preview"), sub.SubscriptionId);
        var resolved = Assert.Single(await _service.ResolveTeamProvidersAsync(a.WorkspaceId));
        Assert.Equal("rotated-secret", resolved.DecryptedSecret);
        Assert.Equal("gpt-4o-audio-preview", resolved.DefaultModelId);
        await _service.UpdateModelDefaultsAsync(a, new("api", "text", "dynamic"));
        Assert.Equal("text", Assert.Single(await _service.ResolveTeamProvidersAsync(a.WorkspaceId)).DefaultModelId);
        await _service.UpsertSubscriptionAsync(a, Api(null) with { Enabled = false }, sub.SubscriptionId);
        Assert.Empty(await _service.ResolveTeamProvidersAsync(a.WorkspaceId));
        var disabled = await _service.GetTeamCatalogAsync(a);
        Assert.Empty(disabled.EnabledModels);
        Assert.Null(disabled.DefaultProviderKey);
        Assert.True(await _service.DeleteSubscriptionAsync(a, sub.SubscriptionId));
        Assert.Empty((await _service.GetTeamCatalogAsync(a)).Subscriptions);
        Assert.Empty((await _vault.ListAsync(new(PrincipalKind.System), SecretScope.Provider, $"team:{a.WorkspaceId.Value}", default)).Value);
        Assert.Equal(Enumerable.Repeat(a.WorkspaceId, 5), _invalidated);
        Assert.Equal("b-sentinel", Assert.Single(await _service.ResolveTeamProvidersAsync(b.WorkspaceId)).DecryptedSecret);
    }

    [Fact]
    public async Task SubstitutingAnotherTeamsVaultIdCannotResolveItsCredential()
    {
        var a = await Create("A");
        var b = await Create("B");
        await _service.UpsertSubscriptionAsync(a, Api());
        await _service.UpsertSubscriptionAsync(b, Api("second-key"));
        await using var connection = new SqliteConnection($"Data Source={_db.DatabasePath};Pooling=False");
        await connection.OpenAsync();
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            UPDATE app_team_subscriptions SET vault_secret_id=(
                SELECT vault_secret_id FROM app_team_subscriptions WHERE workspace_id=$b)
            WHERE workspace_id=$a
            """;
        cmd.Parameters.AddWithValue("$a", a.WorkspaceId.Value);
        cmd.Parameters.AddWithValue("$b", b.WorkspaceId.Value);
        Assert.Equal(1, await cmd.ExecuteNonQueryAsync());
        var ex = await Assert.ThrowsAnyAsync<Exception>(() => _service.ResolveTeamProvidersAsync(a.WorkspaceId));
        Assert.Contains("vault_unavailable", ex.Message);
    }

    [Fact]
    public async Task RealPoolRebuildsOnCredentialRotationWithLazyDependencyInjectionCallbacks()
    {
        var a = await Create("A");
        var b = await Create("B");
        var services = new ServiceCollection();
        services.AddSingleton(_db);
        services.AddSingleton<IIdentityStore>(_identity);
        services.AddSingleton<IIdentitySessionService>(_sessions);
        services.AddSingleton<IVaultService>(_vault);
        services.AddSingleton(new CodeAltaBridgeOptions { DataDir = _directory.FullName });
        services.AddSingleton<LiveTeamSubscriptionStore>();
        services.AddSingleton<INoeTeamSubscriptionService, TeamSubscriptionService>();
        services.AddSingleton<CodeAltaTeamRuntimePool>();
        services.AddSingleton<Func<WorkspaceId, Task>>(sp =>
            team => sp.GetRequiredService<CodeAltaTeamRuntimePool>().InvalidateTeamAsync(team));
        services.AddSingleton<Func<WorkspaceId, string, string, bool?>>(sp =>
            (team, key, model) => sp.GetRequiredService<CodeAltaTeamRuntimePool>().GetAudioSupport(team, key, model));
        await using var container = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
        var service = container.GetRequiredService<INoeTeamSubscriptionService>();
        var pool = container.GetRequiredService<CodeAltaTeamRuntimePool>();
        var sub = await service.UpsertSubscriptionAsync(a, Api());
        await service.UpsertSubscriptionAsync(b, Api("other-key", "other-model"));
        using var first = await pool.GetHostAsync(a.WorkspaceId);
        using var other = await pool.GetHostAsync(b.WorkspaceId);
        first.Dispose();
        await service.UpsertSubscriptionAsync(a, Api("rotated-key"), sub.SubscriptionId);
        using var replaced = await pool.GetHostAsync(a.WorkspaceId);
        using var unchanged = await pool.GetHostAsync(b.WorkspaceId);
        Assert.NotSame(first.Host, replaced.Host);
        Assert.Same(other.Host, unchanged.Host);
        Assert.Equal("rotated-key", Assert.Single(await service.ResolveTeamProvidersAsync(a.WorkspaceId)).DecryptedSecret);
        Assert.Equal("other-model", (await pool.GetTeamReadinessAsync(b.WorkspaceId)).DefaultModel);
        Assert.True((await pool.GetTeamReadinessAsync(a.WorkspaceId)).SupportsAudioInput);
    }

    [Fact]
    public async Task EndpointsRequireAuthenticatedAccessAndNeverReturnTheSecret()
    {
        var viewer = await Create("Team");
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore();
        builder.Services.AddNoeWebStreaming();
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddSingleton(Substitute.For<INoeProjectionReader>());
        builder.Services.AddSingleton<INoeTeamSubscriptionService>(_service);
        await using var app = builder.Build();
        var principalKey = typeof(NoeHostGuards).GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;
        app.Use((context, next) =>
        {
            if (context.Request.Headers.ContainsKey("X-Test-User"))
                context.Items[principalKey] = new Principal(PrincipalKind.User, viewer.UserId, viewer.Role,
                    new SessionId("session"), WorkspaceId: viewer.WorkspaceId);
            return next(context);
        });
        app.MapNoeTeamSubscriptionEndpoints();
        await app.StartAsync();
        using var client = app.GetTestClient();
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("/api/teams")).StatusCode);
        client.DefaultRequestHeaders.Add("X-Test-User", "1");
        const string url = "/api/teams/current/subscriptions";
        var response = await client.PostAsJsonAsync(url, Api());
        response.EnsureSuccessStatusCode();
        Assert.DoesNotContain(Secret, await response.Content.ReadAsStringAsync());
        var id = (await response.Content.ReadFromJsonAsync<TeamSubscriptionSummaryDto>())!.SubscriptionId;
        (await client.PutAsJsonAsync($"{url}/{id}", Api(null))).EnsureSuccessStatusCode();
        (await client.PutAsJsonAsync("/api/teams/current/model-defaults", new UpdateTeamModelDefaultsRequest("api", "text"))).EnsureSuccessStatusCode();
        Assert.DoesNotContain(Secret, await client.GetStringAsync("/api/teams/current/catalog"));
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync($"{url}/{id}")).StatusCode);
        (await client.PostAsJsonAsync("/api/teams", new CreateTeamRequest("Second"))).EnsureSuccessStatusCode();
        Assert.Equal(2, (await client.GetFromJsonAsync<TeamSummaryDto[]>("/api/teams"))!.Length);
    }

    public void Dispose()
    {
        _vault.Dispose();
        _keys.Dispose();
        _directory.Delete(true);
    }
}
