using Noe.IntegrationTests;

namespace Noe.JourneyTests;

/// <summary>Running turns of <c>TestA</c> (Claude <c>haiku</c>) and <c>TestB</c> (Codex <c>gpt-6-luna</c>) outlive the server.</summary>
public sealed class RestartJourneyTests
{
    private const int Notes = 8;

    [LiveDualModelFact]
    public async Task RunningTurnsContinueByThemselvesAfterACrashAndAPlannedRestart()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string luna = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);

        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();

        // Every note names the next one and only the last holds the code, so nobody can guess it.
        string code = "CODE-" + Id();
        string[] names = [.. Enumerable.Range(0, Notes).Select(_ => $"note-{Id()}.txt")];
        var files = names.Select((name, i) => (name, text: i == Notes - 1 ? $"The code is {code}.\n" : $"Continue with {names[i + 1]}.\n"))
            .ToDictionary(f => f.name, f => f.text);
        var testA = await host.CreateGitProjectAsync("TestA", "testa", files);
        var testB = await host.CreateGitProjectAsync("TestB", "testb", files);
        await host.PinProjectBotModelAsync(testA.Slug, RealNoeHostHarness.ClaudeProviderKey, haiku, effort: "low");
        await host.PinProjectBotModelAsync(testB.Slug, RealNoeHostHarness.CodexProviderKey, luna, effort: "low");

        await host.MoveToServerProcessAsync();
        CreatedProjectHandle[] projects = [testA, testB];
        foreach (var project in projects)
        {
            await host.SendThreadMessageAsync(project.BotThreadId,
                $"Read {names[0]} with read_file. Each note names the next note to read, and the last one contains a code. Follow them " +
                "one by one with read_file and no other reading tool. Then use write_file to create result.txt with exactly that code, " +
                "and reply with the code.", reasoningEffort: project == testB ? "medium" : "low");
        }

        // Luna sometimes gives up on a chain of tool calls, also without a restart. Only Haiku sets the pace.
        await WaitForHaikuStepsAsync(1);
        Assert.Empty(host.ProgramsOfHost());
        await host.CrashAsync();

        // Nobody touches the threads from here on.
        await WaitForHaikuStepsAsync(3);
        await host.RestartAsync();

        foreach (var project in projects)
        {
            var page = await host.WaitForBotIdleWithAssistantReplyAsync(project, minAssistantMessages: 1);
            Assert.Single(page.Blocks, b => b.AuthorRole == "user");
            var answer = Assert.Single(page.Blocks, b => b.AuthorRole == "assistant" && !string.IsNullOrWhiteSpace(b.ContentMarkdown));
            if (project == testB) continue;
            Assert.True(answer.ContentMarkdown.Contains(code, StringComparison.Ordinal), $"{project.Name} answered: {answer.ContentMarkdown}");
            Assert.Equal(code, (await File.ReadAllTextAsync(Path.Combine(host.ProjectFolder(project), "result.txt"))).Trim());
        }

        // Only the crash used up a delivery attempt.
        Assert.Equal(2L, host.QueryMainDbScalar("SELECT max(attempts) FROM queue_items WHERE queue_name = 'effects'"));

        static string Id() => Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();

        async Task WaitForHaikuStepsAsync(int steps)
        {
            await host.WaitUntilAsync(() => Task.FromResult(Convert.ToInt32(host.QueryMainDbScalar(
                $"SELECT count(*) FROM app_messages WHERE thread_id = '{testA.BotThreadId.Value}' AND kind = 'tool' AND markdown = 'Completed'")) >= steps),
                $"{steps} finished tool calls in TestA", TimeSpan.FromMinutes(2));
            Assert.Equal("Working", host.QueryMainDbScalar($"SELECT status FROM app_threads WHERE thread_id = '{testA.BotThreadId.Value}'"));
        }
    }

    [LiveDualModelFact]
    public async Task ADelegatedWorkerOutlivesACrashAndReportsOnce()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string luna = LiveDualModelFactAttribute.ValidateApprovedModel(
            RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);

        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();

        string code = "CODE-" + Id();
        string[] names = [.. Enumerable.Range(0, Notes).Select(_ => $"note-{Id()}.txt")];
        var testA = await host.CreateGitProjectAsync("TestA", "testa", names
            .Select((name, i) => (name, text: i == Notes - 1 ? $"The code is {code}.\n" : $"Continue with {names[i + 1]}.\n"))
            .ToDictionary(f => f.name, f => f.text));
        await host.PinProjectBotModelAsync(testA.Slug, RealNoeHostHarness.ClaudeProviderKey, haiku, effort: "low");

        await host.MoveToServerProcessAsync();
        await host.SendThreadMessageAsync(testA.BotThreadId,
            "Delegate this work to exactly one worker by calling execute_tool with name 'delegate_task' and arguments " +
            $"{{\"title\":\"Follow the notes\",\"task\":\"Read {names[0]} with read_file. Each note names the next note to read, and the last " +
            "one contains a code. Follow them one by one with read_file and no other reading tool. Then reply with exactly that code.\"}. " +
            "Do not read the notes yourself. Then wait for the worker with execute_tool 'task_wait' (empty object arguments) and reply with the code.",
            reasoningEffort: "low");

        const string worker = "(SELECT worker_thread_id FROM app_work_items WHERE worker_thread_id IS NOT NULL)";
        await host.WaitUntilAsync(() => Task.FromResult(Count(
            $"SELECT count(*) FROM app_messages WHERE thread_id IN {worker} AND kind = 'tool' AND markdown = 'Completed'") >= 2),
            "two finished tool calls in the worker", TimeSpan.FromMinutes(2));
        // Haiku sometimes calls delegate_task twice. The restart must not add another worker.
        int workers = Count("SELECT count(*) FROM app_work_items");
        Assert.Equal(workers + 1, Count("SELECT count(*) FROM app_threads WHERE status = 'Working'"));
        await host.CrashAsync();

        // Nobody touches the threads from here on.
        await host.WaitUntilAsync(() => Task.FromResult(Count("SELECT count(*) FROM app_messages WHERE role = 'assistant' AND kind = 'assistant' " +
            $"AND status = 'complete' AND thread_id = '{testA.BotThreadId.Value}'") > 0 && Count(Unsettled) == 0),
            "the bot to answer and all work to settle", TimeSpan.FromMinutes(4),
            diagnose: () => Task.FromResult($"{Count(Unsettled)} unsettled rows"));

        Assert.Equal(workers, Count("SELECT count(*) FROM app_work_items WHERE status = 'Done'"));
        Assert.Equal(workers, Count("SELECT count(*) FROM app_work_items"));
        Assert.Equal(workers, Count("SELECT count(*) FROM app_threads WHERE kind = 'Subagent'"));
        Assert.Equal(workers, Count($"SELECT count(*) FROM app_messages WHERE thread_id IN {worker} AND kind = 'assistant' AND status = 'complete' AND markdown LIKE '%{code}%'"));
        Assert.Equal(1, Count($"SELECT count(*) FROM app_messages WHERE thread_id = '{testA.BotThreadId.Value}' AND role = 'user'"));
        var page = await host.WaitForBotIdleWithAssistantReplyAsync(testA, minAssistantMessages: 1);
        Assert.Contains(page.Blocks, b => b.AuthorRole == "assistant" && b.ContentMarkdown.Contains(code, StringComparison.Ordinal));

        static string Id() => Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
        int Count(string sql) => Convert.ToInt32(host.QueryMainDbScalar(sql));
    }

    private const string Unsettled = """
        SELECT (SELECT count(*) FROM app_threads WHERE status = 'Working')
          + (SELECT count(*) FROM app_work_items WHERE status IN ('Queued', 'Running'))
          + (SELECT count(*) FROM app_worker_resumes WHERE claimed < 2)
          + (SELECT count(*) FROM app_pending_dispatches)
          + (SELECT count(*) FROM queue_items WHERE queue_name = 'effects' AND status IN ('ready', 'leased', 'dead'))
        """;
}
