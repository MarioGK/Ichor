using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.IntegrationTests;
using Noe.Primitives;
using Noe.Web.Blazor.State;

namespace Noe.JourneyTests;

/// <summary>
/// Full end-to-end user and multi-bot journey on a real production Noe server using projects
/// <c>TestA</c> (Claude <c>haiku</c>) and <c>TestB</c> (Codex <c>gpt-6-luna</c>).
/// Verifies onboarding, model configuration, plan mode + rule capture, real tool/file/git edits,
/// cross-project peer bot messaging (TestA Haiku ↔ TestB Luna), subagent worker delegation,
/// and full server restart durability with zero mocks.
/// </summary>
public sealed class TestATestBJourneyTests
{
    [LiveDualModelFact]
    public async Task FullJourney_TestAWithHaiku_And_TestBWithLuna_EverythingWorksEndToEnd()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string luna = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);

        await using var host = await RealNoeHostHarness.StartAsync();

        // Stage 1: Real owner onboarding, provider setup (Claude haiku + Codex gpt-6-luna), and readiness check.
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();

        var doctor = await host.GetJsonAsync("/api/doctor");
        Assert.True(doctor.GetProperty("chatConfigured").GetBoolean(), $"Host doctor chat not configured: {doctor}");

        // Stage 2: Create TestA (Haiku) and TestB (Luna) backed by real Git repositories.
        string contractNumber = "CONTRACT-" + Guid.NewGuid().ToString("N")[..10].ToUpperInvariant();
        string serviceAMarker = "SERVICE-A-" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        string serviceBMarker = "SERVICE-B-" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        string workerMarker = "WORKER-" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();

        var testA = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string>
        {
            ["README.md"] = "# TestA\nFrontend & orchestrator service.\n",
            ["notes.txt"] = "TestA does NOT have TestB's contract code.\n",
        });
        var testB = await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string>
        {
            ["README.md"] = "# TestB\nBackend contract service.\n",
            ["contract.txt"] = $"CONTRACT_NUMBER={contractNumber}\n",
        });

        await host.PinProjectBotModelAsync(testA.Slug, RealNoeHostHarness.ClaudeProviderKey, haiku, effort: "low");
        await host.PinProjectBotModelAsync(testB.Slug, RealNoeHostHarness.CodexProviderKey, luna, effort: "low");

        await host.PutJsonAsync($"/api/projects/{testA.ProjectId.Value}/soul", new
        {
            soulMarkdown = "You are TestA's project bot. Collaborate with TestB whenever you need TestB's data.",
            instructionsMarkdown = "Be concise and follow tool instructions directly.",
        });
        await host.PutJsonAsync($"/api/projects/{testB.ProjectId.Value}/soul", new
        {
            soulMarkdown = "You are TestB's project bot. Read and write files in TestB accurately when asked.",
            instructionsMarkdown = "Complete all requested file reads and writes before replying with exact values.",
        });

        // Stage 3: Plan mode + Soul rule auto-capture on TestA (Haiku). Plan mode must remain read-only.
        var planResp = await host.SendThreadMessageAsync(
            testA.BotThreadId,
            "Always keep TestA summaries concise.\nRead README.md and summarize what TestA is in one sentence. Do not modify any files.",
            interactionMode: "plan",
            reasoningEffort: "low");
        Assert.True(planResp.GetProperty("capturedRules").GetArrayLength() >= 1,
            $"Expected rule auto-capture from message: {planResp}");

        var planPage = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: 1);
        Assert.Contains("TestA",
            string.Join("\n", planPage.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown)),
            StringComparison.OrdinalIgnoreCase);

        string statusAfterPlan = await RealNoeHostHarness.RunGitAsync(host.ProjectFolder(testA), ["status", "--porcelain"]);
        Assert.True(string.IsNullOrWhiteSpace(statusAfterPlan),
            $"Plan mode must be read-only, but git status was:\n{statusAfterPlan}");

        // Stage 4: Build turn on TestA (Claude Haiku) creates a real file in TestA's Git repo.
        int aRepliesBeforeBuild = CountAssistantMessages(planPage);
        await host.SendThreadMessageAsync(
            testA.BotThreadId,
            $"Use write_file to create service-a.txt containing exactly '{serviceAMarker}', then reply with 'SERVICE_A_DONE'.",
            interactionMode: "build",
            reasoningEffort: "low");

        var afterBuildA = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: aRepliesBeforeBuild + 1);
        string serviceAPath = Path.Combine(host.ProjectFolder(testA), "service-a.txt");
        Assert.True(File.Exists(serviceAPath), "Expected TestA (Haiku) to create service-a.txt.");
        Assert.Contains(serviceAMarker, await File.ReadAllTextAsync(serviceAPath), StringComparison.Ordinal);

        // Stage 5: Build turn on TestB (Codex Luna) reads contract.txt and writes it into service-b.txt.
        await host.SendThreadMessageAsync(
            testB.BotThreadId,
            $"First call read_file on contract.txt. Next, call write_file to create service-b.txt containing both " +
            $"'{serviceBMarker}' and the exact CONTRACT_NUMBER you read from contract.txt. " +
            $"Only after write_file has succeeded, reply with the exact CONTRACT_NUMBER.",
            interactionMode: "build",
            reasoningEffort: "medium");

        var afterBuildB = await host.WaitForBotIdleWithAssistantReplyAsync(testB, minAssistantMessages: 1);
        string replyB = string.Join("\n", afterBuildB.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown));
        string serviceBPath = Path.Combine(host.ProjectFolder(testB), "service-b.txt");
        Assert.True(File.Exists(serviceBPath), $"Expected TestB (Luna) to create service-b.txt. Reply:\n{replyB}");
        string serviceBContent = await File.ReadAllTextAsync(serviceBPath);
        Assert.Contains(serviceBMarker, serviceBContent, StringComparison.Ordinal);
        Assert.Contains(contractNumber, serviceBContent, StringComparison.Ordinal);
        Assert.Contains(contractNumber, replyB, StringComparison.Ordinal);

        // Stage 6: Cross-project peer bot collaboration: TestA (Haiku) asks TestB (Luna) for contract.txt!
        int aRepliesBeforePeer = CountAssistantMessages(afterBuildA);
        await host.SendThreadMessageAsync(
            testA.BotThreadId,
            "You do not have TestB's files. Use execute_tool with name 'bots.send' and arguments " +
            "{\"project\":\"testb\",\"kind\":\"message\",\"text\":\"Please read contract.txt in TestB and reply with the exact CONTRACT_NUMBER value.\"} " +
            "to ask project testb's bot for its CONTRACT_NUMBER. Then end your turn so its reply wakes you up, and once you receive its answer, include the exact CONTRACT_NUMBER in your reply.",
            interactionMode: "build",
            reasoningEffort: "low");

        // Wait for the cross-project exchange (TestA -> TestB -> TestA) to finish end-to-end.
        await host.WaitUntilAsync(async () =>
        {
            long doneCount = Convert.ToInt64(host.QueryMainDbScalar(
                "SELECT count(*) FROM app_bot_exchanges WHERE state = 'done'") ?? 0L);
            if (doneCount < 1)
                return false;

            var reader = host.Services.GetRequiredService<INoeProjectionReader>();
            var page = await reader.GetChatPageAsync(testA.ProjectId, testA.BotThreadId);
            if (page is null || page.Status == ThreadStatus.Working)
                return false;

            string allA = string.Join("\n", page.Blocks
                .Where(b => b.AuthorRole == "assistant" && !b.IsStreaming)
                .Select(b => b.ContentMarkdown));
            return allA.Contains(contractNumber, StringComparison.Ordinal);
        }, $"peer bot exchange TestA (Haiku) <-> TestB (Luna) delivering '{contractNumber}'", TimeSpan.FromMinutes(5),
            diagnose: async () => $"exchanges: {host.QueryMainDbScalar("SELECT group_concat(state) FROM app_bot_exchanges")}\n" +
                $"{await host.DescribeBotChatAsync(testA)}\n{await host.DescribeBotChatAsync(testB)}");

        var afterPeerA = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: aRepliesBeforePeer + 1);
        Assert.Contains(contractNumber,
            string.Join("\n", afterPeerA.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown)),
            StringComparison.Ordinal);
        Assert.True(Convert.ToInt64(host.QueryMainDbScalar(
            "SELECT count(*) FROM app_bot_exchanges WHERE state = 'done'") ?? 0L) >= 1L);

        // Stage 6b: Plain-language commands in both directions. The receiving bot changes its own project and the sender reports it.
        foreach (var (from, to) in new[] { (testA, testB), (testB, testA) })
        {
            string marker = "PEER-" + Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
            long doneBefore = Convert.ToInt64(host.QueryMainDbScalar(DoneExchanges) ?? 0L);
            await host.SendThreadMessageAsync(
                from.BotThreadId,
                $"Can you send the {to.Name} project's bot a command to save a file at @bot/{marker}.md containing the single line {marker}, and then tell me what it answered?",
                interactionMode: "build",
                reasoningEffort: "low");

            await host.WaitUntilAsync(async () =>
            {
                if (Convert.ToInt64(host.QueryMainDbScalar(DoneExchanges) ?? 0L) <= doneBefore)
                    return false;
                var page = await host.Services.GetRequiredService<INoeProjectionReader>().GetChatPageAsync(from.ProjectId, from.BotThreadId);
                return page is not null && page.Status != ThreadStatus.Working;
            }, $"{from.Name} commanding {to.Name} to write {marker}.md", TimeSpan.FromMinutes(3));

            var targetPage = await host.Services.GetRequiredService<INoeProjectionReader>().GetChatPageAsync(to.ProjectId, to.BotThreadId);
            string[] files = Directory.GetFiles(host.DataDir, marker + ".md", SearchOption.AllDirectories);
            Assert.True(files.Length == 1, $"Expected {to.Name} to write {marker}.md once, found {files.Length} after {host.QueryMainDbScalar("SELECT group_concat(CASE command WHEN 1 THEN 'command' ELSE 'message' END||':'||state) FROM app_bot_exchanges")}. Its chat:\n" +
                string.Join("\n---\n", targetPage!.Blocks.TakeLast(4).Select(b => $"[{b.AuthorRole}] {b.ContentMarkdown}")));
            string written = files[0];
            Assert.Equal(marker, (await File.ReadAllTextAsync(written)).Trim());
            Assert.Equal(to.BotThreadId.Value, host.QueryMainDbScalar(
                "SELECT target_thread_id FROM app_bot_exchanges ORDER BY rowid DESC LIMIT 1"));
        }

        afterPeerA = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: 1);

        // Stage 7: Subagent worker delegation on TestA (delegate_task -> worker executes -> creates worker-output.txt).
        int aRepliesBeforeDelegation = CountAssistantMessages(afterPeerA);
        await host.SendThreadMessageAsync(
            testA.BotThreadId,
            $"Delegate this work to a worker by calling execute_tool with name 'delegate_task' and arguments " +
            $"{{\"title\":\"Create worker file\",\"task\":\"Use write_file to create worker-output.txt containing exactly '{workerMarker}' and reply with WORKER_DONE.\"}}. " +
            $"After calling delegate_task, wait for it with execute_tool 'task_wait' (empty object arguments) and summarize the result.",
            interactionMode: "build",
            reasoningEffort: "medium");

        string workerFilePath = Path.Combine(host.ProjectFolder(testA), "worker-output.txt");
        await host.WaitUntilAsync(async () =>
        {
            var board = await host.GetJsonAsync($"/api/projects/{testA.ProjectId.Value}/workboard");
            var items = board.GetProperty("items").EnumerateArray().ToArray();
            if (File.Exists(workerFilePath))
            {
                string content = await File.ReadAllTextAsync(workerFilePath);
                if (content.Contains(workerMarker, StringComparison.Ordinal) &&
                    items.Any(i => string.Equals(i.GetProperty("status").GetString(), "Done", StringComparison.OrdinalIgnoreCase)))
                {
                    return true;
                }
            }

            var reader = host.Services.GetRequiredService<INoeProjectionReader>();
            var page = await reader.GetChatPageAsync(testA.ProjectId, testA.BotThreadId);
            if (page is not null && page.Status != ThreadStatus.Working &&
                CountAssistantMessages(page) > aRepliesBeforeDelegation && items.Length == 0)
            {
                string lastReply = page.Blocks
                    .LastOrDefault(b => b.AuthorRole == "assistant")?.ContentMarkdown ?? "";
                throw new InvalidOperationException(
                    $"TestA finished delegation turn without spawning any worker. Last reply:\n{lastReply}");
            }

            return false;
        }, $"delegated worker creating {workerFilePath} and settling on workboard", TimeSpan.FromMinutes(3));

        var afterDelegationA = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: aRepliesBeforeDelegation + 1);
        Assert.Contains(workerMarker, await File.ReadAllTextAsync(workerFilePath), StringComparison.Ordinal);

        // Stage 8: Full server restart and durability verification across both TestA and TestB.
        await host.RestartAsync();

        var persistedReader = host.Services.GetRequiredService<INoeProjectionReader>();
        var persistedA = await persistedReader.GetChatPageAsync(testA.ProjectId, testA.BotThreadId);
        var persistedB = await persistedReader.GetChatPageAsync(testB.ProjectId, testB.BotThreadId);
        Assert.NotNull(persistedA);
        Assert.NotNull(persistedB);
        Assert.Contains(contractNumber,
            string.Join("\n", persistedA!.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown)),
            StringComparison.Ordinal);
        Assert.Contains(contractNumber,
            string.Join("\n", persistedB!.Blocks.Where(b => b.AuthorRole == "assistant").Select(b => b.ContentMarkdown)),
            StringComparison.Ordinal);

        await using (var state = host.CreateAppState(out var scope))
        await using (scope)
        {
            await state.EnsureInitializedAsync();
            Assert.True(await state.FocusProjectAsync(testA.Slug));
            Assert.Equal(haiku, state.ActiveModel?.ModelId);
            Assert.True(await state.FocusProjectAsync(testB.Slug));
            Assert.Equal(luna, state.ActiveModel?.ModelId);

            var git = scope.ServiceProvider.GetRequiredService<INoeProjectGitService>();
            var gitA = await git.GetStatusAsync(host.Viewer, testA.ProjectId, new NoeGitTarget(RealNoeHostHarness.PrimaryRepository));
            var gitB = await git.GetStatusAsync(host.Viewer, testB.ProjectId, new NoeGitTarget(RealNoeHostHarness.PrimaryRepository));
            Assert.Contains(gitA!.Changes, c => c.Path == "service-a.txt");
            Assert.Contains(gitA.Changes, c => c.Path == "worker-output.txt");
            Assert.Contains(gitB!.Changes, c => c.Path == "service-b.txt");
        }
    }

    private const string DoneExchanges = "SELECT count(*) FROM app_bot_exchanges WHERE state = 'done'";

    private static int CountAssistantMessages(ChatPageProjection page) =>
        page.Blocks.Count(b =>
            string.Equals(b.AuthorRole, "assistant", StringComparison.OrdinalIgnoreCase)
            && !b.IsStreaming
            && !string.IsNullOrWhiteSpace(b.ContentMarkdown));
}
