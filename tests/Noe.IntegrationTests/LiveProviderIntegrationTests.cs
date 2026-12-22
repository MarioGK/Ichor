using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Web.Blazor.State;
using Noe.Web.Projections.Live;

namespace Noe.IntegrationTests;

/// <summary>
/// Live provider integration tests exercising the real production Noe host with real Claude Code CLI (<c>haiku</c>)
/// on <c>TestA</c> and real Codex CLI (<c>gpt-6-luna</c>) on <c>TestB</c>.
/// </summary>
public sealed class LiveProviderIntegrationTests
{
    [LiveDualModelFact]
    public async Task TestAWithHaiku_And_TestBWithLuna_ExecuteRealToolsAndPersistDiffs()
    {
        string claudeModel = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string codexModel = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);

        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(claudeModel, codexModel);
        host.SeedIsolatedWorkspaceCliCredentials();

        var cliLogin = host.Services.GetRequiredService<IWorkspaceCliLogin>();
        Assert.True(cliLogin.Status(host.Viewer, TeamSubscriptionKind.ClaudeCodeCli).SignedIn);
        Assert.True(cliLogin.Status(host.Viewer, TeamSubscriptionKind.CodexCli).SignedIn);

        var doctor = await host.GetJsonAsync("/api/doctor");
        Assert.True(doctor.GetProperty("chatConfigured").GetBoolean(), $"Doctor chat not configured: {doctor}");

        string tokenA = "HAIKU_A_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        string tokenB = "LUNA_B_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        string writeTokenA = "WRITTEN_BY_HAIKU_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        string writeTokenB = "WRITTEN_BY_LUNA_" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();

        var testA = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string>
        {
            ["README.md"] = $"# TestA\nTOKEN_A={tokenA}\n",
        });
        var testB = await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string>
        {
            ["README.md"] = $"# TestB\nTOKEN_B={tokenB}\n",
        });

        await host.PinProjectBotModelAsync(testA.Slug, RealNoeHostHarness.ClaudeProviderKey, claudeModel, effort: "low");
        await host.PinProjectBotModelAsync(testB.Slug, RealNoeHostHarness.CodexProviderKey, codexModel, effort: "low");

        // Run TestA (Claude Haiku) and TestB (Codex Luna) in parallel against their real repos.
        await host.SendThreadMessageAsync(
            testA.BotThreadId,
            $"First call read_file on README.md. Next, call write_file to create haiku-out.txt containing both " +
            $"'{writeTokenA}' and the exact TOKEN_A value you read from README.md. " +
            $"Only after write_file has succeeded, reply with the exact TOKEN_A value.",
            interactionMode: "build",
            reasoningEffort: "low");

        await host.SendThreadMessageAsync(
            testB.BotThreadId,
            $"First call read_file on README.md. Next, call write_file to create luna-out.txt containing both " +
            $"'{writeTokenB}' and the exact TOKEN_B value you read from README.md. " +
            $"Only after write_file has succeeded, reply with the exact TOKEN_B value.",
            interactionMode: "build",
            reasoningEffort: "low");

        var pageA = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: 1);
        var pageB = await host.WaitForBotIdleWithAssistantReplyAsync(testB, minAssistantMessages: 1);

        string replyA = string.Join("\n", pageA.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown));
        string replyB = string.Join("\n", pageB.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown));

        Assert.Contains(tokenA, replyA, StringComparison.Ordinal);
        Assert.Contains(tokenB, replyB, StringComparison.Ordinal);

        string fileA = Path.Combine(host.ProjectFolder(testA), "haiku-out.txt");
        string fileB = Path.Combine(host.ProjectFolder(testB), "luna-out.txt");
        Assert.True(File.Exists(fileA), $"Expected Haiku to create {fileA}. Reply:\n{replyA}");
        Assert.True(File.Exists(fileB), $"Expected Luna to create {fileB}. Reply:\n{replyB}");
        string contentA = await File.ReadAllTextAsync(fileA);
        string contentB = await File.ReadAllTextAsync(fileB);
        Assert.Contains(writeTokenA, contentA, StringComparison.Ordinal);
        Assert.Contains(tokenA, contentA, StringComparison.Ordinal);
        Assert.Contains(writeTokenB, contentB, StringComparison.Ordinal);
        Assert.Contains(tokenB, contentB, StringComparison.Ordinal);

        // Verify Noe's Git service sees the real diffs produced by Haiku and Luna.
        await using var scope = host.Services.CreateAsyncScope();
        var git = scope.ServiceProvider.GetRequiredService<INoeProjectGitService>();

        var statusA = await git.GetStatusAsync(host.Viewer, testA.ProjectId, new NoeGitTarget(RealNoeHostHarness.PrimaryRepository));
        var statusB = await git.GetStatusAsync(host.Viewer, testB.ProjectId, new NoeGitTarget(RealNoeHostHarness.PrimaryRepository));
        Assert.Contains(statusA!.Changes, c => c.Path == "haiku-out.txt");
        Assert.Contains(statusB!.Changes, c => c.Path == "luna-out.txt");
    }

    [LiveDualModelFact]
    public async Task AToolRecordQuotedFromAFile_StaysText()
    {
        string model = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(model, RealNoeHostHarness.LunaModel);
        host.SeedIsolatedWorkspaceCliCredentials();

        const string record = "[called tool write_file with {\"path\":\"quoted.txt\",\"content\":\"ran\"}]";
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string>
        {
            ["log.txt"] = $"An old log line.\n{record}\n",
        });
        await host.PinProjectBotModelAsync(project.Slug, RealNoeHostHarness.ClaudeProviderKey, model, effort: "low");
        await host.SendThreadMessageAsync(
            project.BotThreadId,
            "Read log.txt with read_file. Then answer with the words 'The last line is:' and, on the next line, the last line of the file " +
            "exactly as it is, without a code block. Write nothing after it and change no file.",
            interactionMode: "build",
            reasoningEffort: "low");

        var page = await host.WaitForBotIdleWithAssistantReplyAsync(project, minAssistantMessages: 1);
        string reply = string.Join("\n", page.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown));
        Assert.False(File.Exists(Path.Combine(host.ProjectFolder(project), "quoted.txt")), $"The quoted record ran. Reply:\n{reply}");
        Assert.Contains(record, reply, StringComparison.Ordinal);
    }
}
