using System.Globalization;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Host.Agents;
using Xunit.Abstractions;

namespace Noe.IntegrationTests;

/// <summary>What a turn of many steps costs with the real CLIs, and how a turn that does not end is stopped.</summary>
public sealed class TokenUseIntegrationTests(ITestOutputHelper output)
{
    private const int Files = 6;

    [LiveDualModelFact]
    public async Task ALongToolTurn_ReadsItsHistoryFromTheProviderCache()
    {
        await using var host = await StartAsync();
        var haiku = await CreateChainAsync(host, "TestA", RealNoeHostHarness.ClaudeProviderKey, RealNoeHostHarness.HaikuModel);
        var luna = await CreateChainAsync(host, "TestB", RealNoeHostHarness.CodexProviderKey, RealNoeHostHarness.LunaModel);
        await Task.WhenAll(host.WaitForBotIdleWithAssistantReplyAsync(haiku.Project, minAssistantMessages: 1),
            host.WaitForBotIdleWithAssistantReplyAsync(luna.Project, minAssistantMessages: 1));

        foreach (var (project, _) in new[] { haiku, luna }) await PrintAsync(host, project);
        foreach (var (project, code) in new[] { haiku, luna })
        {
            var steps = await UsageAsync(host, project);
            var page = await host.WaitForBotIdleWithAssistantReplyAsync(project, minAssistantMessages: 1);
            Assert.Contains(page.Blocks, b => b.AuthorRole == "assistant" && b.ContentMarkdown.Contains(code, StringComparison.Ordinal));
            var answer = page.Blocks.Last(b => b.AuthorRole == "assistant").ContentMarkdown;
            // A model may name the code twice in one answer. The same paragraph twice means that the answer came twice.
            var paragraphs = answer.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            Assert.True(paragraphs.Distinct(StringComparer.Ordinal).Count() == paragraphs.Length && !Regex.IsMatch(answer.Trim(), @"^(.+)\s*\1$", RegexOptions.Singleline),
                $"The answer came more than once:\n{answer}");
            Assert.True(steps.Count >= Files, $"Expected one step per file, got {steps.Count}.");
            Assert.All(steps, s => Assert.InRange(s.Cached, 0, s.Input));
            // A provider may miss its cache now and then, so allow one missed step in the turn. Two mean that the prompt of a
            // step does not start with the prompt of the step before it.
            var later = steps.Skip(2).ToArray();
            Assert.True(later.Sum(s => s.Cached) > later.Sum(s => s.Input) * 0.7, $"{project.Name} hardly used the prompt cache.");
        }
    }

    [LiveDualModelFact]
    public async Task ATurnWithoutProgress_StopsWithItsLimitAndUsage_AndContinuesOnAMessage()
    {
        await using var host = await StartAsync();
        var engine = host.Services.GetRequiredService<NoeAgentEngine>();
        engine.DefaultLimits = new(MaxStepsWithoutProgress: 3);
        var (project, code) = await CreateChainAsync(host, "TestB", RealNoeHostHarness.CodexProviderKey, RealNoeHostHarness.LunaModel);
        string? stopped = null;
        await host.WaitUntilAsync(async () =>
            (stopped = await ScalarAsync(host, project, "SELECT markdown FROM app_messages WHERE thread_id=$t AND kind='error'")) is not null,
            "the turn to stop", TimeSpan.FromMinutes(3), CancellationToken.None);
        output.WriteLine(stopped);
        Assert.Contains("3 steps in a row without a new change", stopped, StringComparison.Ordinal);
        Assert.Contains("input tokens", stopped, StringComparison.Ordinal);
        Assert.Contains("continue", stopped, StringComparison.Ordinal);

        engine.DefaultLimits = new();
        await host.SendThreadMessageAsync(project.BotThreadId, "continue", interactionMode: "build", reasoningEffort: "low");
        await host.WaitUntilAsync(async () =>
            await ScalarAsync(host, project, $"SELECT markdown FROM app_messages WHERE thread_id=$t AND role='assistant' AND markdown LIKE '%{code}%'") is not null,
            "the continued turn to finish the work", TimeSpan.FromMinutes(3), CancellationToken.None);
    }

    [LiveDualModelFact]
    public async Task TwoOldResultsInARow_DoNotEndATurnThatStillHasWork()
    {
        await using var host = await StartAsync();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["one.txt"] = "1\n", ["two.txt"] = "2\n" });
        await host.PinProjectBotModelAsync(project.Slug, RealNoeHostHarness.ClaudeProviderKey, RealNoeHostHarness.HaikuModel, effort: "low");
        await host.SendThreadMessageAsync(project.BotThreadId,
            "This checks how tools behave. Make exactly these calls, one per step, also when a result is the same as before or says that you should not " +
            "repeat it: read_file one.txt, read_file two.txt, read_file one.txt, read_file two.txt, read_file one.txt, read_file two.txt. Pass only the path. " +
            "Then create result.txt with the line \"finished\" with write_file, and reply with DONE.", interactionMode: "build", reasoningEffort: "low");
        await host.WaitForBotIdleWithAssistantReplyAsync(project, minAssistantMessages: 1);
        output.WriteLine(await host.DescribeBotChatAsync(project));
        foreach (string journal in Directory.EnumerateFiles(host.DataDir, project.BotThreadId.Value + ".jsonl", SearchOption.AllDirectories))
            output.WriteLine($"refused repeats: {Regex.Count(await File.ReadAllTextAsync(journal), "This is the same result as before")}");
        Assert.True(File.Exists(Path.Combine(host.ProjectFolder(project), "result.txt")), "The turn ended before its work was done.");
    }

    private async Task PrintAsync(RealNoeHostHarness host, CreatedProjectHandle project)
    {
        output.WriteLine($"{project.Name}: step | input | cached");
        foreach (var (step, i) in (await UsageAsync(host, project)).Select((s, i) => (s, i)))
            output.WriteLine(string.Create(CultureInfo.InvariantCulture, $"{i + 1} | {step.Input} | {step.Cached} | {100.0 * step.Cached / step.Input:0}%"));
    }

    private static async Task<RealNoeHostHarness> StartAsync()
    {
        LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync();
        host.SeedIsolatedWorkspaceCliCredentials();
        return host;
    }

    /// <summary>Each file names the next one, so the model needs one step per file. Codex reuses little of a small prompt, so the first is large.</summary>
    private static async Task<(CreatedProjectHandle Project, string Code)> CreateChainAsync(RealNoeHostHarness host, string name, string provider, string model,
        int firstLines = 1_500, int otherLines = 150)
    {
        var names = Enumerable.Range(0, Files).Select(i => i == 0 ? "start.txt" : Guid.NewGuid().ToString("N")[..8] + ".txt").ToArray();
        var code = "CODE_" + Guid.NewGuid().ToString("N")[..10].ToUpperInvariant();
        var files = new Dictionary<string, string>();
        for (var i = 0; i < Files; i++)
        {
            var text = new StringBuilder();
            for (var line = 0; line < (i == 0 ? firstLines : otherLines); line++) text.Append(CultureInfo.InvariantCulture, $"Reading {line} of station {i}: {(line * 7919 + i * 104729) % 100003}\n");
            text.Append(i == Files - 1 ? $"The final code is {code}.\n" : $"The next file is {names[i + 1]}.\n");
            files[names[i]] = text.ToString();
        }
        var project = await host.CreateGitProjectAsync(name, name.ToLowerInvariant(), files);
        await host.PinProjectBotModelAsync(project.Slug, provider, model, effort: "low");
        await host.SendThreadMessageAsync(project.BotThreadId,
            "Read start.txt completely with read_file. Its last line names the next file. Read that one completely too, and go on file by file " +
            "until a file gives you the final code. Then reply with the final code.", interactionMode: "build", reasoningEffort: "low");
        return (project, code);
    }

    private static async Task<List<(long Input, long Cached)>> UsageAsync(RealNoeHostHarness host, CreatedProjectHandle project)
    {
        await using var db = Open(host);
        await using var command = db.CreateCommand();
        command.CommandText = "SELECT input, cached FROM app_usage WHERE thread_id=$t ORDER BY rowid";
        command.Parameters.AddWithValue("$t", project.BotThreadId.Value);
        await using var reader = await command.ExecuteReaderAsync();
        var steps = new List<(long, long)>();
        while (await reader.ReadAsync()) steps.Add((reader.GetInt64(0), reader.GetInt64(1)));
        return steps;
    }

    private static async Task<string?> ScalarAsync(RealNoeHostHarness host, CreatedProjectHandle project, string sql)
    {
        await using var db = Open(host);
        await using var command = db.CreateCommand();
        command.CommandText = sql;
        command.Parameters.AddWithValue("$t", project.BotThreadId.Value);
        return await command.ExecuteScalarAsync() as string;
    }

    private static SqliteConnection Open(RealNoeHostHarness host)
    {
        var db = new SqliteConnection($"Data Source={Path.Combine(host.DataDir, "noe.db")};Mode=ReadOnly;Pooling=False");
        db.Open();
        return db;
    }
}
