using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Host.Agents.Providers;
using Noe.Primitives;
using Noe.Web.Projections;

namespace Noe.IntegrationTests;

/// <summary>A failed turn tells the user what to do, and its cause is still on disk after a restart. Calls no model.</summary>
public sealed class FailureLogIntegrationTests
{
    [Fact]
    public async Task FailedTurns_NameTheirCauseAndLeaveALogThatSurvivesARestart()
    {
        const string prompt = "private-prompt-marker";
        const string token = "expired-token-marker-0123456789";
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        var homes = host.Services.GetRequiredService<NativeCliAccountHomes>();
        var home = Directory.CreateDirectory(homes.Home(host.WorkspaceId, NativeCliKind.ClaudeCode)).FullName;
        await File.WriteAllTextAsync(Path.Combine(home, NativeCliAccountHomes.LoginFileName(NativeCliKind.ClaudeCode)),
            JsonSerializer.Serialize(new { claudeAiOauth = new { accessToken = token, refreshToken = "", expiresAt = 1_700_000_000_000, scopes = new[] { "user:inference" } } }));

        await FailAsync(RealNoeHostHarness.CodexProviderKey, RealNoeHostHarness.LunaModel, "No account is signed in for Codex CLI");
        await FailAsync(RealNoeHostHarness.ClaudeProviderKey, RealNoeHostHarness.HaikuModel, "The sign-in for Claude Code CLI has expired");

        using (var version = await host.Client.GetAsync("/_noe/version")) version.EnsureSuccessStatusCode();
        await host.RestartAsync();
        var entries = (await host.GetJsonAsync("/api/diagnostics/logs")).EnumerateArray().Select(e => e.GetProperty("message").GetString()!).ToArray();
        foreach (string cause in new[] { "signed_out", "sign_in_expired" })
            Assert.Contains(entries, m => m.StartsWith("Turn failed", StringComparison.Ordinal) && m.Contains(cause, StringComparison.Ordinal) &&
                m.Contains(project.BotThreadId.Value, StringComparison.Ordinal));

        string log = string.Concat(Directory.GetFiles(Path.Combine(host.DataDir, "logs"), "noe-*.log").Order().Select(File.ReadAllText));
        Assert.Contains("is ready", log);
        Assert.Contains("Server server-1 connected", log);
        Assert.DoesNotContain(prompt, log);
        Assert.DoesNotContain(token, log);
        Assert.DoesNotContain("Request starting", log);

        // The log covers every workspace, so owning one is not enough.
        var reader = host.Services.GetRequiredService<INoeLogReader>();
        Assert.NotNull(await reader.ReadAsync(host.Viewer, all: true, 10, default));
        Assert.Null(await reader.ReadAsync(host.Viewer with { UserId = new UserId("somebody-else") }, all: true, 10, default));
        using var stranger = new HttpClient();
        Assert.Equal(System.Net.HttpStatusCode.Unauthorized, (await stranger.GetAsync(host.BaseUrl + "/api/diagnostics/logs")).StatusCode);

        async Task FailAsync(string provider, string model, string expected)
        {
            await host.SendThreadMessageAsync(project.BotThreadId, prompt, provider, model);
            await host.WaitUntilAsync(async () => (await host.DescribeBotChatAsync(project)).Contains(expected, StringComparison.Ordinal),
                expected, TimeSpan.FromSeconds(60));
        }
    }
}
