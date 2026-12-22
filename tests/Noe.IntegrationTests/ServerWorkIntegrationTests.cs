using System.Net;
using System.Net.Http.Headers;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Projections.Live;

namespace Noe.IntegrationTests;

/// <summary>
/// The host only queues work. These tests run it on real <c>noe worker</c> processes connected to the real host.
/// </summary>
public sealed class ServerWorkIntegrationTests
{
    [Fact]
    public async Task PairedServersConnectAppearOnFleetAndLeave()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.StartServerAsync("server-2");
        Assert.Equal(["server-1", "server-2"], host.ConnectedServers().Select(s => s.Hostname).Order());

        var snapshot = await host.GetJsonAsync("/api/fleet/snapshot");
        foreach (string name in new[] { "server-1", "server-2" })
            Assert.Contains(snapshot.GetProperty("nodes").EnumerateArray(), n => n.GetProperty("hostname").GetString() == name);

        // Only a paired key gets the worker or a connection.
        using var stranger = new HttpClient { BaseAddress = new(host.BaseUrl) };
        stranger.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", new string('0', 64));
        foreach (string path in new[] { "/api/fleet/worker", "/api/fleet/worker/package" })
            Assert.Equal(HttpStatusCode.Unauthorized, (await stranger.GetAsync(path)).StatusCode);

        await host.KillServerAsync("server-2");
        await host.WaitUntilAsync(() => Task.FromResult(host.ConnectedServers().Count == 1), "the killed server to disappear", TimeSpan.FromSeconds(60));
        await host.RestartAsync();
        Assert.Equal("server-1", Assert.Single(host.ConnectedServers()).Hostname);
    }

    [LiveDualModelFact]
    public async Task ThreadsSpreadOverServersAndMoveWhenOneIsLost()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string luna = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        await using var host = await RealNoeHostHarness.StartAsync(serverPatienceSeconds: 15);
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();
        await host.StartServerAsync("server-2");

        var projects = new List<CreatedProjectHandle>();
        for (int i = 1; i <= 4; i++)
        {
            var project = await host.CreateGitProjectAsync("Spread" + i, "spread" + i, new Dictionary<string, string>
            {
                ["value.txt"] = $"VALUE={i * 1111}\nSTATE=old\n",
                ["remove-me.txt"] = "obsolete\n",
            });
            await host.PinProjectBotModelAsync(project.Slug, i % 2 == 0 ? RealNoeHostHarness.CodexProviderKey : RealNoeHostHarness.ClaudeProviderKey,
                i % 2 == 0 ? luna : haiku);
            projects.Add(project);
        }

        foreach (var project in projects)
            await host.SendThreadMessageAsync(project.BotThreadId,
                "First call read_file on value.txt. Next, call edit_file on value.txt to replace 'STATE=old' with 'STATE=new'. " +
                "Next, call delete_file on remove-me.txt. Do not return mode=\"text\" until delete_file has succeeded; " +
                "then reply with the exact VALUE from value.txt.");

        var servers = host.Services.GetRequiredService<IThreadServers>();
        string[] Used() => [.. projects.Select(p => servers.ServerOf(p.BotThreadId)).OfType<string>().Distinct().Order()];
        await host.WaitUntilAsync(() => Task.FromResult(Used().Length == 2), "both servers to run threads", TimeSpan.FromMinutes(2));

        // The Fleet page counts each running thread once, on the server that runs it.
        var fleet = await host.GetJsonAsync("/api/fleet/snapshot");
        int total = fleet.GetProperty("totalRunningThreads").GetInt32();
        Assert.InRange(total, 2, projects.Count);
        Assert.Equal(total, fleet.GetProperty("nodes").EnumerateArray().Sum(n => n.GetProperty("runningThreads").GetInt32()));

        // One server disappears in the middle of the work. Its threads continue on the other one.
        await host.KillServerAsync("server-2");
        for (int i = 0; i < projects.Count; i++)
        {
            var page = await host.WaitForBotIdleWithAssistantReplyAsync(projects[i], minAssistantMessages: 1);
            Assert.Contains(((i + 1) * 1111).ToString(System.Globalization.CultureInfo.InvariantCulture),
                string.Join("\n", page.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown)), StringComparison.Ordinal);
            Assert.Contains("STATE=new", await File.ReadAllTextAsync(Path.Combine(host.ProjectFolder(projects[i]), "value.txt")), StringComparison.Ordinal);
            Assert.False(File.Exists(Path.Combine(host.ProjectFolder(projects[i]), "remove-me.txt")),
                "remove-me.txt is still there:\n" + string.Join("\n---\n", page.Blocks.Select(b => $"[{b.AuthorRole}] {b.ContentMarkdown}")));
        }

        // No sign-in stays behind on a server that finished its calls.
        Assert.DoesNotContain(Directory.EnumerateFiles(host.ServerFolder("server-1"), "*", SearchOption.AllDirectories),
            f => Path.GetFileName(f) is "auth.json" or ".credentials.json");
    }

    /// <summary>
    /// A project that publishes itself. One server holds its clone, and the bot edits, commits and pushes there. The host's
    /// own checkout never changes.
    /// </summary>
    [LiveDualModelFact]
    public async Task BotPublishesFromTheServerThatHoldsTheRepository()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string luna = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.PinProjectBotModelAsync(project.Slug, RealNoeHostHarness.ClaudeProviderKey, haiku);

        string origin = Path.Combine(host.ReposDir, "origin.git");
        await RealNoeHostHarness.RunGitAsync(host.ReposDir, ["clone", "--quiet", "--bare", project.SourcePath, origin]);
        await WriteJsonAsync(Path.Combine(host.DataDir, "auto-deploy.json"), new { workspace = host.WorkspaceId.Value, project = project.ProjectId.Value });

        // A server says which projects it publishes when it connects. server-1 publishes none.
        await host.StartServerAsync("server-2");
        await host.KillServerAsync("server-2");
        string folder = host.ServerFolder("server-2");
        await WriteJsonAsync(Path.Combine(folder, "projects.json"),
            new[] { new { workspace = host.WorkspaceId.Value, project = project.ProjectId.Value, origin } });
        await host.WaitUntilAsync(() => Task.FromResult(host.ConnectedServers().Count == 1), "the stopped server to disappear", TimeSpan.FromSeconds(60));
        await host.StartServerAsync("server-2");

        string token = "PUBLISHED_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        await host.SendThreadMessageAsync(project.BotThreadId,
            $"First call write_file to create published.txt containing '{token}'. When it has succeeded, call repo_publish with the " +
            "message 'Add published.txt'. Do not return mode=\"text\" until repo_publish has succeeded; then reply with DONE.");
        var page = await host.WaitForBotIdleWithAssistantReplyAsync(project, minAssistantMessages: 1);
        string transcript = string.Join("\n---\n", page.Blocks.Select(b => $"[{b.AuthorRole}] {b.ContentMarkdown}"));

        Assert.True((await RealNoeHostHarness.RunGitAsync(origin, ["ls-tree", "--name-only", "main"])).Contains("published.txt", StringComparison.Ordinal),
            "Nothing was pushed:\n" + transcript);
        Assert.Contains(token, await RealNoeHostHarness.RunGitAsync(origin, ["show", "main:published.txt"]), StringComparison.Ordinal);
        Assert.False(File.Exists(Path.Combine(project.SourcePath, "published.txt")), "The host's own checkout was edited.");

        // Everything is on main, so no worktree remains and the next turn may use any server.
        Assert.False(Directory.Exists(Path.Combine(folder, "worktrees", project.BotThreadId.Value)));
        Assert.False(File.Exists(Path.Combine(host.DataDir, "agent-repositories", project.BotThreadId.Value)));
    }

    private static Task WriteJsonAsync(string path, object value) =>
        File.WriteAllTextAsync(path, System.Text.Json.JsonSerializer.Serialize(value));
}
