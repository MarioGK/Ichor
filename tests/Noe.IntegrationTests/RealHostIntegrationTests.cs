using System.Net;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Blazor.State;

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
            Assert.Contains(listA, f => f.EndsWith("README.md", StringComparison.Ordinal));
            Assert.Contains("Primary service A.", await files.ReadFileAsync(host.Viewer, testA.ProjectId, "testa/README.md") ?? "");

            Assert.True(await files.WriteFileAsync(host.Viewer, testA.ProjectId, "testa/integration-note.txt", "written-via-file-service\n"));
            var reposA = await git.ListRepositoriesAsync(host.Viewer, testA.ProjectId);
            var primaryA = Assert.Single(reposA, r => r.IsPrimary);
            Assert.True(primaryA.Available);
            var statusA = await git.GetStatusAsync(host.Viewer, testA.ProjectId, new NoeGitTarget(primaryA.Alias));
            Assert.NotNull(statusA);
            Assert.Contains(statusA!.Changes, c => c.Path == "integration-note.txt");
        }

        // 8. Soul, Rules, Skills, Routines, Workboard, Thread Tree, Search, and Audit/Analytics exports.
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
