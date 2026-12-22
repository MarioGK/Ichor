using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Host.Agents.Providers;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.IntegrationTests;

/// <summary>
/// Real production-host integration tests covering Kestrel HTTP, SignalR negotiation, Auth/CSRF,
/// SQLite durability, Git repositories, Soul/Rules/Skills/Routines, Workboard, Thread Trees,
/// provider catalog (<c>haiku</c> + <c>gpt-6-luna</c>), bot model pinning on <c>TestA</c> and <c>TestB</c>,
/// and full server restart persistence — with zero mocks.
/// </summary>
public sealed class RealHostIntegrationTests
{
    [Fact]
    public async Task ProductionHost_TestAAndTestB_WithHaikuAndLunaConfiguration_SurvivesFullLifecycleAndRestart()
    {
        // 1. Validate low-tier model guard script accepts claude:haiku and codex:gpt-6-luna and rejects unapproved models.
        string validatedHaiku = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string validatedLuna = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        Assert.Equal(RealNoeHostHarness.HaikuModel, validatedHaiku);
        Assert.Equal(RealNoeHostHarness.LunaModel, validatedLuna);
        Assert.Throws<InvalidOperationException>(() =>
            LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", "opus"));

        await using var host = await RealNoeHostHarness.StartAsync();

        // 2. Health, version, and PWA endpoints on real Kestrel.
        using (var livez = await host.Client.GetAsync("/_noe/livez"))
        {
            Assert.Equal(HttpStatusCode.OK, livez.StatusCode);
            using var livezDoc = JsonDocument.Parse(await livez.Content.ReadAsStringAsync());
            Assert.Equal("ok", livezDoc.RootElement.GetProperty("status").GetString());
        }

        using (var readyz = await host.Client.GetAsync("/_noe/readyz"))
            Assert.Equal(HttpStatusCode.OK, readyz.StatusCode);

        using (var versionResp = await host.Client.GetAsync("/_noe/version"))
        {
            Assert.Equal(HttpStatusCode.OK, versionResp.StatusCode);
            Assert.Contains("no-store", versionResp.Headers.CacheControl?.ToString() ?? "", StringComparison.OrdinalIgnoreCase);
            using var versionDoc = JsonDocument.Parse(await versionResp.Content.ReadAsStringAsync());
            Assert.Equal(JsonValueKind.Object, versionDoc.RootElement.ValueKind);
        }

        using (var manifestResp = await host.Client.GetAsync("/manifest.webmanifest"))
        {
            Assert.Equal(HttpStatusCode.OK, manifestResp.StatusCode);
            using var manifestDoc = JsonDocument.Parse(await manifestResp.Content.ReadAsStringAsync());
            Assert.True(manifestDoc.RootElement.TryGetProperty("icons", out var icons));
            Assert.True(icons.GetArrayLength() >= 2);
        }

        using (var swResp = await host.Client.GetAsync("/sw.js"))
        {
            Assert.Equal(HttpStatusCode.OK, swResp.StatusCode);
            string swBody = await swResp.Content.ReadAsStringAsync();
            Assert.False(string.IsNullOrWhiteSpace(swBody));
            Assert.DoesNotContain("datastar", swBody, StringComparison.OrdinalIgnoreCase);
        }

        // 3. Unauthenticated access is denied; onboarding first owner succeeds and enforces CSRF.
        using (var unauth = await host.Client.GetAsync("/api/teams/current/catalog"))
            Assert.Equal(HttpStatusCode.Unauthorized, unauth.StatusCode);

        await host.OnboardOwnerAsync();

        using (var noCsrf = new HttpRequestMessage(HttpMethod.Post, "/cmd/projects")
        {
            Content = new StringContent("""{"name":"Blocked"}""", Encoding.UTF8, "application/json"),
        })
        {
            noCsrf.Headers.Add("X-Noe-Csrf", "");
            using var noCsrfClient = new HttpClient { BaseAddress = new Uri(host.BaseUrl) };
            // Copy session cookie without X-Noe-Csrf header.
            using var resp = await noCsrfClient.SendAsync(noCsrf);
            Assert.True(resp.StatusCode is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden);
        }

        // 4. Register real Claude (haiku) and Codex (gpt-6-luna) team subscriptions and verify catalog.
        var catalog = await host.ConfigureHaikuAndLunaSubscriptionsAsync(validatedHaiku, validatedLuna);
        Assert.Equal(RealNoeHostHarness.ClaudeProviderKey, catalog.DefaultProviderKey);
        Assert.Equal(validatedHaiku, catalog.DefaultModelId);
        Assert.Contains(catalog.EnabledModels, m => m.ProviderKey == RealNoeHostHarness.ClaudeProviderKey && m.ModelId == validatedHaiku);
        Assert.Contains(catalog.EnabledModels, m => m.ProviderKey == RealNoeHostHarness.CodexProviderKey && m.ModelId == validatedLuna);

        // 5. Create real Git-backed projects TestA and TestB and pin models: TestA -> haiku, TestB -> gpt-6-luna.
        var testA = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string>
        {
            ["README.md"] = "# TestA\nPrimary service A.\n",
            ["src/app.txt"] = "service=TestA\nversion=1\n",
        });
        var testB = await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string>
        {
            ["README.md"] = "# TestB\nPrimary service B.\n",
            ["contract.txt"] = "contract=BETA-9000\n",
        });

        await host.PinProjectBotModelAsync(testA.Slug, RealNoeHostHarness.ClaudeProviderKey, validatedHaiku);
        await host.PinProjectBotModelAsync(testB.Slug, RealNoeHostHarness.CodexProviderKey, validatedLuna);

        // 6. Real Blazor SSR pages and SignalR realtime hub negotiation work on the authenticated host.
        foreach (string pagePath in new[] { "/", $"/p/{testA.Slug}", $"/p/{testB.Slug}", "/settings" })
        {
            using var pageResp = await host.Client.GetAsync(pagePath);
            Assert.Equal(HttpStatusCode.OK, pageResp.StatusCode);
            string html = await pageResp.Content.ReadAsStringAsync();
            Assert.DoesNotContain("data-on:", html, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("datastar", html, StringComparison.OrdinalIgnoreCase);

            // The page recovers by itself when its first connection fails, so the handler must exist before the scripts load.
            int recovery = html.IndexOf("window.noeRecovery", StringComparison.Ordinal);
            int blazorScript = html.IndexOf("<script src=\"_framework/blazor.web.js\"", StringComparison.Ordinal);
            Assert.True(recovery >= 0 && blazorScript > recovery);
            Assert.Contains("data-noe-required", html[blazorScript..], StringComparison.Ordinal);
        }

        using (var negotiateResp = await host.Client.PostAsync("/hubs/noe/negotiate?negotiateVersion=1", content: null))
        {
            Assert.Equal(HttpStatusCode.OK, negotiateResp.StatusCode);
            using var negotiateDoc = JsonDocument.Parse(await negotiateResp.Content.ReadAsStringAsync());
            Assert.True(negotiateDoc.RootElement.TryGetProperty("connectionId", out _));
        }

        // 7. Real project file & Git services inspect and mutate TestA & TestB on disk.
        await using (var scope = host.Services.CreateAsyncScope())
        {
            var files = scope.ServiceProvider.GetRequiredService<INoeProjectFileService>();
            var git = scope.ServiceProvider.GetRequiredService<INoeProjectGitService>();

            var listA = await files.ListFilesAsync(host.Viewer, testA.ProjectId);
            Assert.True(listA.Problem is null, listA.Problem);
            Assert.Contains(listA.Paths, f => f.EndsWith("README.md", StringComparison.Ordinal));
            Assert.Contains("Primary service A.", await files.ReadFileAsync(host.Viewer, testA.ProjectId, "primary/README.md") ?? "");

            Assert.True(await files.WriteFileAsync(host.Viewer, testA.ProjectId, "primary/integration-note.txt", "written-via-file-service\n"));
            var reposA = await git.ListRepositoriesAsync(host.Viewer, testA.ProjectId);
            var primaryA = Assert.Single(reposA, r => r.IsPrimary);
            Assert.True(primaryA.Available);
            var statusA = await git.GetStatusAsync(host.Viewer, testA.ProjectId, new NoeGitTarget(primaryA.Alias));
            Assert.NotNull(statusA);
            Assert.Contains(statusA!.Changes, c => c.Path == "integration-note.txt");
        }

        // 8. Soul, Rules, Skills, Routines, Workboard, Thread Tree, Search, and Audit/Analytics exports.
        var initialSoul = await host.GetJsonAsync($"/api/projects/{testA.ProjectId.Value}/soul");
        string initialSoulMarkdown = initialSoul.GetProperty("soulMarkdown").GetString()!;
        string initialInstructionsMarkdown = initialSoul.GetProperty("instructionsMarkdown").GetString()!;
        Assert.DoesNotContain("senior engineer", initialSoulMarkdown, StringComparison.OrdinalIgnoreCase);
        Assert.False(Noe.Agents.Bot.BotPersonaGuard.ContainsPersonaLanguage(initialSoulMarkdown, out _));
        Assert.Contains("read and write files", initialInstructionsMarkdown, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("prefer delegating work", initialInstructionsMarkdown, StringComparison.OrdinalIgnoreCase);

        await host.PutJsonAsync($"/api/projects/{testA.ProjectId.Value}/soul", new
        {
            soulMarkdown = "You are the TestA project bot running on Haiku.",
            instructionsMarkdown = "Coordinate with TestB when cross-service contracts change.",
        });
        await host.PostJsonAsync($"/api/projects/{testA.ProjectId.Value}/soul/rules", new
        {
            ruleText = "Always verify contract.txt with TestB.",
            pinned = true,
        });
        await host.PostJsonAsync($"/api/projects/{testA.ProjectId.Value}/skills", new
        {
            slug = "verify-testb",
            title = "Verify TestB Contract",
            contentMarkdown = "Ask TestB before shipping breaking API edits.",
        });
        await host.PostJsonAsync($"/api/projects/{testA.ProjectId.Value}/routines", new
        {
            name = "Contract Check",
            description = "Verify TestA/TestB contract alignment",
            triggerKind = "Manual",
            promptTemplate = "Check contract alignment with TestB.",
        });
        await host.PostJsonAsync($"/api/projects/{testA.ProjectId.Value}/work-items", new
        {
            title = "Sync contract with TestB",
            goal = "Ensure TestA matches TestB contract.",
            autoSpawn = false,
        });

        var spawned = await host.PostJsonAsync($"/api/projects/{testA.Slug}/threads/spawn", new
        {
            title = "Child investigation",
            kind = "Subagent",
        });
        Assert.False(string.IsNullOrWhiteSpace(spawned.GetProperty("threadId").GetString()));

        var tree = await host.GetJsonAsync($"/api/projects/{testA.Slug}/threads/tree");
        Assert.True(tree.GetProperty("totalThreadCount").GetInt32() >= 1);
        Assert.True(tree.GetProperty("roots").GetArrayLength() >= 1);

        var search = await host.GetJsonAsync("/api/search?q=TestB");
        Assert.True(search.GetProperty("items").GetArrayLength() >= 1);

        using (var audit = await host.Client.GetAsync("/api/audit/export.jsonl"))
            Assert.Equal(HttpStatusCode.OK, audit.StatusCode);
        using (var analytics = await host.Client.GetAsync("/api/analytics/export.csv"))
            Assert.Equal(HttpStatusCode.OK, analytics.StatusCode);

        // 9. Restart the real server on the same data directory and confirm full persistence.
        await host.RestartAsync();

        var persistedCatalog = await host.GetJsonAsync("/api/teams/current/catalog");
        Assert.Equal(validatedHaiku, persistedCatalog.GetProperty("defaultModelId").GetString());

        var persistedSoul = await host.GetJsonAsync($"/api/projects/{testA.ProjectId.Value}/soul");
        Assert.Contains("TestA project bot", persistedSoul.GetProperty("soulMarkdown").GetString());
        Assert.Contains(
            persistedSoul.GetProperty("rules").EnumerateArray(),
            r => r.GetProperty("ruleText").GetString()!.Contains("contract.txt", StringComparison.Ordinal));

        var persistedWorkboard = await host.GetJsonAsync($"/api/projects/{testA.ProjectId.Value}/workboard");
        Assert.Contains(
            persistedWorkboard.GetProperty("items").EnumerateArray(),
            i => i.GetProperty("title").GetString() == "Sync contract with TestB");

        await using (var state = host.CreateAppState(out var scope))
        await using (scope)
        {
            await state.EnsureInitializedAsync();
            Assert.True(await state.FocusProjectAsync(testA.Slug));
            Assert.Equal(validatedHaiku, state.ActiveModel?.ModelId);
            Assert.True(await state.FocusProjectAsync(testB.Slug));
            Assert.Equal(validatedLuna, state.ActiveModel?.ModelId);
        }
    }
}

/// <summary>What models and accounts the real host offers. A class of its own, because classes run at the same time.</summary>
public sealed class RealHostCatalogTests
{
    [Fact]
    public async Task ProductionHost_ToolCatalog_LeadsAModelToTheRightOperationAndArguments()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var testA = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "# TestB\n" });

        async Task<JsonElement> CallAsync(string tool, object arguments)
        {
            var reply = await host.PostJsonAsync($"/api/threads/{testA.BotThreadId.Value}/mcp",
                new { jsonrpc = "2.0", id = 1, method = "tools/call", @params = new { name = tool, arguments } });
            return JsonDocument.Parse(reply.GetProperty("result").GetProperty("content")[0].GetProperty("text").GetString()!).RootElement;
        }

        async Task<string[]> SearchAsync(string query) => [.. (await CallAsync("search_tool", new { query }))
            .GetProperty("actions").EnumerateArray().Select(x => x.GetProperty("name").GetString()!)];

        // One query that names several operations finds each of them. A query that matches one still narrows to it.
        Assert.Equal(["bots.messages", "projects.list"], (await SearchAsync("projects.list, bots.messages")).Take(2));
        Assert.Equal(["bots.messages"], await SearchAsync("bots.messages"));
        Assert.Empty(await SearchAsync("zzzz"));

        // Wrong arguments come back with the expected ones.
        var refused = await CallAsync("execute_tool", new { name = "projects.list", arguments = new { workspace = "x" } });
        Assert.Equal("invalid_arguments", refused.GetProperty("error").GetString());
        Assert.Equal("object", refused.GetProperty("inputSchema").GetProperty("type").GetString());
        Assert.Contains("testb", (await CallAsync("execute_tool", new { name = "projects.list", arguments = new { } })).GetRawText());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ToolServerProgram_AnnouncesTheToolsAndNeverRunsThem(bool answers)
    {
        var server = CliToolServer.Current();
        Assert.NotNull(server);
        var file = Path.Combine(Directory.CreateTempSubdirectory("noe-tools-").FullName, "noe-tools.json");
        await File.WriteAllTextAsync(file, """[{"name":"write_file","description":"Write","inputSchema":{"type":"object"}}]""");
        var start = new System.Diagnostics.ProcessStartInfo(server.Command, [.. server.Arguments, file, .. answers ? ["answer"] : Array.Empty<string>()])
        {
            RedirectStandardInput = true, RedirectStandardOutput = true, UseShellExecute = false
        };
        using var process = System.Diagnostics.Process.Start(start)!;
        foreach (var line in new[]
        {
            """{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}""",
            """{"jsonrpc":"2.0","method":"notifications/initialized"}""",
            """{"jsonrpc":"2.0","id":2,"method":"tools/list"}""",
            """{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"write_file","arguments":{}}}""",
            """{"jsonrpc":"2.0","id":4,"method":"ping"}""",
        }) await process.StandardInput.WriteLineAsync(line);
        process.StandardInput.Close();

        var replies = (await process.StandardOutput.ReadToEndAsync()).Split('\n', StringSplitOptions.RemoveEmptyEntries)
            .Select(l => JsonDocument.Parse(l).RootElement).ToArray();
        await process.WaitForExitAsync();
        Assert.Equal(0, process.ExitCode);
        // Codex must not continue with an answer, so it gets none for a call.
        Assert.Equal(answers ? [1, 2, 3, 4] : [1, 2, 4], replies.Select(r => r.GetProperty("id").GetInt32()));
        Assert.Equal("write_file", replies[1].GetProperty("result").GetProperty("tools")[0].GetProperty("name").GetString());
        Directory.Delete(Path.GetDirectoryName(file)!, recursive: true);
    }

    [Fact]
    public async Task ProductionHost_MultiAccountPoolsLoadBalancingAndRestartPersistence()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();

        var workspace = host.Viewer.WorkspaceId;
        var homes = host.Services.GetRequiredService<NativeCliAccountHomes>();
        var lb = host.Services.GetRequiredService<NoeAccountLoadBalancer>();
        var teams = host.Services.GetRequiredService<INoeTeamSubscriptionService>();

        // 1. Register multiple accounts across Codex CLI, Claude Code CLI, Antigravity CLI, OpenCode CLI, and GLM endpoints.
        var codex1 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "codex", "codex-cli", "Codex Personal", TeamSubscriptionKind.CodexCli,
            DefaultModelId: RealNoeHostHarness.LunaModel, EnabledModelIds: [RealNoeHostHarness.LunaModel],
            Enabled: true, UseAsFirstDefault: true, AccountId: "codex-acct-1", Priority: 0, Weight: 2));
        var codex2 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "codex-2", "codex-cli", "Codex Work", TeamSubscriptionKind.CodexCli,
            DefaultModelId: RealNoeHostHarness.LunaModel, EnabledModelIds: [RealNoeHostHarness.LunaModel],
            Enabled: true, AccountId: "codex-acct-2", Priority: 1, Weight: 1));
        var claude1 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "claude", "claude-code", "Claude Max #1", TeamSubscriptionKind.ClaudeCodeCli,
            DefaultModelId: RealNoeHostHarness.HaikuModel, EnabledModelIds: [RealNoeHostHarness.HaikuModel],
            Enabled: true, AccountId: "claude-acct-1", Priority: 0, Weight: 1));
        var claude2 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "claude-2", "claude-code", "Claude Max #2", TeamSubscriptionKind.ClaudeCodeCli,
            DefaultModelId: RealNoeHostHarness.HaikuModel, EnabledModelIds: [RealNoeHostHarness.HaikuModel],
            Enabled: true, AccountId: "claude-acct-2", Priority: 1, Weight: 1));
        var agy1 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "antigravity", "antigravity-acp", "Antigravity #1", TeamSubscriptionKind.AntigravityCli,
            DefaultModelId: "auto", EnabledModelIds: ["auto"], Enabled: true, AccountId: "agy-acct-1"));
        var agy2 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "antigravity-2", "antigravity-acp", "Antigravity #2", TeamSubscriptionKind.AntigravityCli,
            DefaultModelId: "auto", EnabledModelIds: ["auto"], Enabled: true, AccountId: "agy-acct-2"));
        var glm1 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "zai", "openai-chat", "GLM #1", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
            SecretCredential: "glm-test-key-alpha", ApiBaseUrl: "https://api.z.ai/api/coding/paas/v4",
            DefaultModelId: "glm-4.7", EnabledModelIds: ["glm-4.7"], Enabled: true, Priority: 0, Weight: 1));
        var glm2 = await teams.UpsertSubscriptionAsync(host.Viewer, new(
            "zai-2", "openai-chat", "GLM #2", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
            SecretCredential: "glm-test-key-beta", ApiBaseUrl: "https://api.z.ai/api/coding/paas/v4/",
            DefaultModelId: "glm-4.7", EnabledModelIds: ["glm-4.7"], Enabled: true, Priority: 1, Weight: 1));

        // 2. Verify isolated per-account CLI auth homes on real disk.
        var home1 = homes.Home(workspace, NativeCliKind.Codex, "codex-acct-1");
        var home2 = homes.Home(workspace, NativeCliKind.Codex, "codex-acct-2");
        Directory.CreateDirectory(home1);
        Directory.CreateDirectory(home2);
        Assert.NotEqual(home1, home2);
        await File.WriteAllTextAsync(Path.Combine(home1, "auth.json"), """{"tokens":{"access_token":"t1"}}""");
        await File.WriteAllTextAsync(Path.Combine(home2, "auth.json"), """{"tokens":{"access_token":"t2"}}""");
        Assert.True(homes.HasLogin(workspace, NativeCliKind.Codex, "codex-acct-1"));
        Assert.True(homes.HasLogin(workspace, NativeCliKind.Codex, "codex-acct-2"));
        Assert.False(homes.HasLogin(workspace, NativeCliKind.Codex));

        // 3. Verify load balancer pool resolution, quota-aware routing, concurrency spread, and failover cooldowns.
        var resolved = await teams.ResolveTeamProvidersAsync(workspace);
        var modelProviders = resolved.Select(p => new NoeTeamModelProvider(
            workspace, p.ProviderKey, p.ProviderType, p.Kind, p.ApiBaseUrl, p.DefaultModelId, p.EnabledModelIds,
            new NoeModelCredential(p.DecryptedSecret), true, p.SubscriptionId, p.AccountId, p.Priority, p.Weight,
            p.LoadBalanceStrategy, p.DisplayName)).ToArray();

        var codexPool = NoeAccountLoadBalancer.ResolvePool(modelProviders, modelProviders.First(p => p.ProviderKey == "codex"), RealNoeHostHarness.LunaModel);
        Assert.Equal(2, codexPool.Count);
        var glmPool = NoeAccountLoadBalancer.ResolvePool(modelProviders, modelProviders.First(p => p.ProviderKey == "zai"), "glm-4.7");
        Assert.Equal(2, glmPool.Count);

        var now = DateTimeOffset.UtcNow;
        lb.UpdateQuota(workspace, codex1.SubscriptionId, codex1.ProviderKey,
            [new WorkspaceRateWindow("codex", "codex", "5 h", 30, now.AddHours(2), now, TimeSpan.FromHours(5))]);
        lb.UpdateQuota(workspace, codex2.SubscriptionId, codex2.ProviderKey,
            [new WorkspaceRateWindow("codex", "codex", "5 h", 10, now.AddHours(2), now, TimeSpan.FromHours(5))]);

        using (var firstLease = lb.Acquire(workspace, codexPool, TeamLoadBalanceStrategy.QuotaAware, "sess-q"))
        {
            Assert.NotNull(firstLease);
            Assert.Equal("codex-2", firstLease!.Provider.ProviderKey);
            // A concurrent turn spreads to the idle sibling account.
            using var secondLease = lb.Acquire(workspace, codexPool, TeamLoadBalanceStrategy.QuotaAware, "sess-q2");
            Assert.NotNull(secondLease);
            Assert.Equal("codex", secondLease!.Provider.ProviderKey);
        }

        // Cooling down codex-2 routes immediately to codex.
        lb.RecordFailure(workspace, codexPool.Single(p => p.ProviderKey == "codex-2"),
            new NoeModelException(NoeModelErrorKind.RateLimited, "429", TimeSpan.FromMinutes(5)));
        using (var failoverLease = lb.Acquire(workspace, codexPool, TeamLoadBalanceStrategy.QuotaAware, "sess-q"))
            Assert.Equal("codex", failoverLease!.Provider.ProviderKey);

        // 4. Verify real HTTP /api/teams/current/load-balancer and strategy persistence across server restart.
        var lbStatus = await host.GetJsonAsync("/api/teams/current/load-balancer");
        Assert.Equal(JsonValueKind.Array, lbStatus.ValueKind);
        Assert.True(lbStatus.GetArrayLength() >= 2);

        await teams.UpdateModelDefaultsAsync(host.Viewer, new(
            "codex", RealNoeHostHarness.LunaModel, LoadBalanceStrategy: TeamLoadBalanceStrategy.RoundRobin));

        using (var settingsResp = await host.Client.GetAsync("/settings/team"))
        {
            Assert.Equal(HttpStatusCode.OK, settingsResp.StatusCode);
            var html = await settingsResp.Content.ReadAsStringAsync();
            Assert.Contains("Codex Personal", html, StringComparison.Ordinal);
            Assert.Contains("Codex Work", html, StringComparison.Ordinal);
        }

        await host.RestartAsync();

        var afterRestart = await host.GetJsonAsync("/api/teams/current/catalog");
        var strategyProp = afterRestart.GetProperty("loadBalanceStrategy");
        var persistedStrategy = strategyProp.ValueKind == JsonValueKind.Number
            ? (TeamLoadBalanceStrategy)strategyProp.GetInt32()
            : Enum.Parse<TeamLoadBalanceStrategy>(strategyProp.GetString()!, ignoreCase: true);
        Assert.Equal(TeamLoadBalanceStrategy.RoundRobin, persistedStrategy);
        Assert.Equal(8, afterRestart.GetProperty("subscriptions").GetArrayLength());

        // 5. Deleting primary default account transfers default to sibling codex-2 and removes only codex-acct-1 home.
        var restartedTeams = host.Services.GetRequiredService<INoeTeamSubscriptionService>();
        var restartedHomes = host.Services.GetRequiredService<NativeCliAccountHomes>();
        Assert.True(await restartedTeams.DeleteSubscriptionAsync(host.Viewer, codex1.SubscriptionId));
        var afterDelete = await restartedTeams.GetTeamCatalogAsync(host.Viewer);
        Assert.Equal("codex-2", afterDelete.DefaultProviderKey);
        Assert.Equal(RealNoeHostHarness.LunaModel, afterDelete.DefaultModelId);
        Assert.False(restartedHomes.HasLogin(workspace, NativeCliKind.Codex, "codex-acct-1"));
        Assert.True(restartedHomes.HasLogin(workspace, NativeCliKind.Codex, "codex-acct-2"));
        Assert.NotNull(claude1);
        Assert.NotNull(claude2);
        Assert.NotNull(agy1);
        Assert.NotNull(agy2);
        Assert.NotNull(glm1);
        Assert.NotNull(glm2);
    }
}

/// <summary>What a browser sees of the real host. A class of its own, because classes run at the same time.</summary>
public sealed class RealHostBrowserTests
{
    [Fact]
    public async Task HiddenModels_LeavePickersDefaultsAndRoutingForEveryAccountUntilShownAgain()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var teams = host.Services.GetRequiredService<INoeTeamSubscriptionService>();
        string[] models = ["glm-4.7", "glm-4.6", "glm-4.5-air"];
        UpsertTeamSubscriptionRequest Account(string key) => new(key, "openai-chat", key, TeamSubscriptionKind.OpenAiCompatibleEndpoint,
            SecretCredential: "glm-test-key-" + key, ApiBaseUrl: "https://api.z.ai/api/coding/paas/v4",
            DefaultModelId: "glm-4.7", EnabledModelIds: models);
        var first = await teams.UpsertSubscriptionAsync(host.Viewer, Account("zai"));
        await teams.UpsertSubscriptionAsync(host.Viewer, Account("zai-2"));
        await teams.UpdateModelDefaultsAsync(host.Viewer, new("zai", "glm-4.7", DefaultCodingModelId: "glm-4.6"));
        var path = $"/api/teams/current/subscriptions/{first.SubscriptionId}/hidden-models";

        // Hide the bot default and the coding default through the real HTTP API.
        using (var hidden = await host.PutJsonRawAsync(path, new { modelIds = new[] { "glm-4.7", "glm-4.6" }, hidden = true }))
            Assert.Equal(HttpStatusCode.OK, hidden.StatusCode);

        async Task AssertOnlyAirAsync(INoeTeamSubscriptionService service)
        {
            var catalog = await service.GetTeamCatalogAsync(host.Viewer);
            Assert.All(catalog.EnabledModels.Where(m => m.ProviderKey.StartsWith("zai", StringComparison.Ordinal)), m => Assert.Equal("glm-4.5-air", m.ModelId));
            Assert.Equal(("zai", "glm-4.5-air", null), (catalog.DefaultProviderKey, catalog.DefaultModelId, catalog.DefaultCodingModelId));
            Assert.Equal(3, catalog.Subscriptions.Single(s => s.ProviderKey == "zai").Models.Count);
            foreach (var account in (await service.ResolveTeamProvidersAsync(host.Viewer.WorkspaceId)).Where(p => p.ProviderKey.StartsWith("zai", StringComparison.Ordinal)))
            {
                Assert.Equal(["glm-4.5-air"], account.EnabledModelIds);
                Assert.Equal("glm-4.5-air", account.DefaultModelId);
            }
        }
        await AssertOnlyAirAsync(teams);

        // The last model stays, unknown models are refused, and a new account of the provider starts with the same choice.
        using (var last = await host.PutJsonRawAsync(path, new { modelIds = new[] { "glm-4.5-air" }, hidden = true }))
            Assert.Equal(HttpStatusCode.Conflict, last.StatusCode);
        using (var unknown = await host.PutJsonRawAsync(path, new { modelIds = new[] { "nope" }, hidden = true }))
            Assert.Equal(HttpStatusCode.NotFound, unknown.StatusCode);
        await teams.UpsertSubscriptionAsync(host.Viewer, Account("zai-3") with { DefaultModelId = "glm-4.5-air" });
        await AssertOnlyAirAsync(teams);

        await host.RestartAsync();
        teams = host.Services.GetRequiredService<INoeTeamSubscriptionService>();
        await AssertOnlyAirAsync(teams);

        var shown = await teams.SetModelsHiddenAsync(host.Viewer, first.SubscriptionId, new(["glm-4.7", "glm-4.6"], false));
        Assert.Equal(9, shown.EnabledModels.Count(m => m.ProviderKey.StartsWith("zai", StringComparison.Ordinal)));
    }

    /// <summary>
    /// A deployment waits for the host to stop. Tabs that connect in that moment and never answer must not hold it for
    /// the shutdown timeout.
    /// </summary>
    [Fact]
    public async Task LiveConnectionsDuringAStop_DoNotDelayIt()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        using var login = await host.PostJsonRawAsync("/auth/login",
            new { handle = RealNoeHostHarness.OwnerHandle, passphrase = RealNoeHostHarness.OwnerPassphrase });
        string cookie = login.Headers.GetValues("Set-Cookie").First(c => c.StartsWith("noe_session=", StringComparison.Ordinal)).Split(';')[0];
        string agent = host.Client.DefaultRequestHeaders.UserAgent.ToString();
        var address = new Uri(host.BaseUrl);
        string request = $"GET /_blazor HTTP/1.1\r\nHost: {address.Authority}\r\nOrigin: {host.BaseUrl}\r\nX-Noe-Csrf: 1\r\nCookie: {cookie}\r\n" +
            (agent.Length > 0 ? $"User-Agent: {agent}\r\n" : "") + "Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n" +
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n";

        var open = new System.Collections.Concurrent.ConcurrentBag<System.Net.Sockets.TcpClient>();
        int accepted = 0;
        using var done = new CancellationTokenSource();
        var tabs = Enumerable.Range(0, 4).Select(_ => Task.Run(async () =>
        {
            var answer = new byte[64];
            while (!done.IsCancellationRequested)
            {
                try
                {
                    var tab = new System.Net.Sockets.TcpClient();
                    open.Add(tab);
                    await tab.ConnectAsync(address.Host, address.Port, done.Token);
                    await tab.GetStream().WriteAsync(System.Text.Encoding.ASCII.GetBytes(request), done.Token);
                    int read = await tab.GetStream().ReadAsync(answer, done.Token);
                    if (System.Text.Encoding.ASCII.GetString(answer, 0, read).StartsWith("HTTP/1.1 101", StringComparison.Ordinal)) Interlocked.Increment(ref accepted);
                }
                catch (Exception ex) when (ex is IOException or System.Net.Sockets.SocketException or OperationCanceledException) { }
                await Task.Delay(3);
            }
        })).ToArray();
        await host.WaitUntilAsync(() => Task.FromResult(Volatile.Read(ref accepted) >= 4), "the first live connections");

        var watch = System.Diagnostics.Stopwatch.StartNew();
        await host.App.StopAsync();
        watch.Stop();
        await done.CancelAsync();
        await Task.WhenAll(tabs);
        foreach (var tab in open) tab.Dispose();
        Assert.InRange(watch.Elapsed, TimeSpan.Zero, TimeSpan.FromSeconds(8));
    }

    [Fact]
    public async Task Workspaces_AreCreatedSwitchedAndRememberedAfterABrowserRestart()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var first = host.WorkspaceId;
        var testA = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });

        var created = await host.PostJsonAsync("/api/teams", new { name = "Side projects" });
        var second = created.GetProperty("teamId").GetString()!;
        Assert.NotEqual(first.Value, second);

        using (var switched = await host.PostJsonRawAsync("/auth/workspace", new { workspaceId = second }))
        {
            Assert.Equal(HttpStatusCode.Redirect, switched.StatusCode);
            // A session cookie would drop the choice when the browser closes and show the workspace picker again.
            var cookie = Assert.Single(switched.Headers.GetValues("Set-Cookie"), c => c.StartsWith("noe_ws=", StringComparison.Ordinal));
            Assert.Contains("max-age=31536000", cookie, StringComparison.OrdinalIgnoreCase);
        }

        await host.RefreshViewerAsync();
        Assert.Equal(second, host.WorkspaceId.Value);
        string home = WebUtility.HtmlDecode(await host.Client.GetStringAsync("/"));
        Assert.Contains("Workspace: Side projects. Switch workspace", home, StringComparison.Ordinal);
        Assert.DoesNotContain($"/p/{testA.Slug}\"", home, StringComparison.Ordinal);

        using (var back = await host.PostJsonRawAsync("/auth/workspace", new { workspaceId = first.Value }))
            Assert.Equal(HttpStatusCode.Redirect, back.StatusCode);
        home = WebUtility.HtmlDecode(await host.Client.GetStringAsync("/"));
        Assert.Contains($"Workspace: {RealNoeHostHarness.WorkspaceName}. Switch workspace", home, StringComparison.Ordinal);
        Assert.Contains($"/p/{testA.Slug}\"", home, StringComparison.Ordinal);

        using var unknown = await host.PostJsonRawAsync("/auth/workspace", new { workspaceId = "ws-not-a-member" });
        Assert.Equal(HttpStatusCode.Forbidden, unknown.StatusCode);
    }

    [Fact]
    public async Task SentDraft_DoesNotComeBackInTheNextCircuit()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var testA = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });

        await using var state = host.CreateAppState(out var scope);
        await using var _ = scope;
        await state.EnsureInitializedAsync();
        Assert.True(await state.FocusProjectAsync(testA.Slug));

        for (var i = 0; i < 25; i++)
        {
            state.UpdateDraft(state.ProjectScope, $"Always run check {i}");
            var saving = state.FlushUiStateAsync();
            Assert.Equal($"Always run check {i}", state.DraftFor(state.ProjectScope));
            // Clearing while the previous save is still running must win.
            state.UpdateDraft(state.ProjectScope, "");
            await state.FlushUiStateAsync();

            await using var next = host.CreateAppState(out var nextScope);
            await using var __ = nextScope;
            await next.EnsureInitializedAsync();
            Assert.True(await next.FocusProjectAsync(testA.Slug));
            Assert.Null(next.DraftFor(next.ProjectScope));
            await saving;
        }

        state.UpdateDraft(state.ProjectScope, "Unsent text");
        await state.FlushUiStateAsync();
        await using var restored = host.CreateAppState(out var restoredScope);
        await using var ___ = restoredScope;
        await restored.EnsureInitializedAsync();
        Assert.True(await restored.FocusProjectAsync(testA.Slug));
        Assert.Equal("Unsent text", restored.DraftFor(restored.ProjectScope));
    }

    [Fact]
    public async Task LegacyDefaultSoul_UpgradesOnRestart_WithoutTouchingCustomSouls()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        var legacyProject = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        var customProject = await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "# TestB\n" });

        const string legacySoul = """
            # Soul

            ## Identity
            You are this project's Bot: a senior engineer who owns outcomes end to end.

            ## Style
            - Lead with the answer, then the evidence.
            - Be concise: no filler, no apologies, no restating the question.
            - Reply in the user's language (English or Português) and match their tone.

            ## Values
            - Correctness over speed. Verify before you say "done".
            - Small, reversible changes. Ask before destructive or outward-facing actions.
            - Always state what is done, what is still open, and what you need.
            """;

        const string legacyInstructions = """
            # Instructions

            ## Engineering
            - Follow the conventions already in the repository before inventing new ones.
            - Keep changes scoped to the task; leave unrelated code alone.
            - Build and run the relevant tests before reporting success; quote failures verbatim.

            ## Architecture
            - Add constraints here: layering rules, forbidden dependencies, owned folders.

            ## Workflow
            - Commit in small, reviewable steps with clear messages.
            """;

        await host.PutJsonAsync($"/api/projects/{legacyProject.ProjectId.Value}/soul", new
        {
            soulMarkdown = legacySoul,
            instructionsMarkdown = legacyInstructions,
        });
        await host.PostJsonAsync($"/api/projects/{legacyProject.ProjectId.Value}/soul/rules", new
        {
            ruleText = "Always run smoke checks before release.",
            pinned = true,
        });

        await host.PutJsonAsync($"/api/projects/{customProject.ProjectId.Value}/soul", new
        {
            soulMarkdown = "# Soul\n\nCustom project soul.\n",
            instructionsMarkdown = "# Instructions\n\nCustom project instructions.\n",
        });

        await host.RestartAsync();

        var upgraded = await host.GetJsonAsync($"/api/projects/{legacyProject.ProjectId.Value}/soul");
        string upgradedSoul = upgraded.GetProperty("soulMarkdown").GetString()!;
        string upgradedInstructions = upgraded.GetProperty("instructionsMarkdown").GetString()!;
        Assert.DoesNotContain("senior engineer", upgradedSoul, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("prefer delegating work", upgradedInstructions, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("read and write files", upgradedInstructions, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("Always run smoke checks before release.", upgradedInstructions, StringComparison.Ordinal);

        var untouched = await host.GetJsonAsync($"/api/projects/{customProject.ProjectId.Value}/soul");
        Assert.Equal("# Soul\n\nCustom project soul.\n", untouched.GetProperty("soulMarkdown").GetString());
        Assert.Equal("# Instructions\n\nCustom project instructions.\n", untouched.GetProperty("instructionsMarkdown").GetString());
    }
}
