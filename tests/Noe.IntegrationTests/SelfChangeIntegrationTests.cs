using System.Diagnostics;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Xunit.Abstractions;

namespace Noe.IntegrationTests;

/// <summary>
/// The owner asks the bot of a project that publishes itself for a change, and it ends up on <c>main</c>. The project is a
/// clone of this repository in a local bare origin, and a real worker process edits, commits and pushes. Each class runs
/// by itself, so the scenarios can run at the same time.
/// </summary>
public abstract class SelfChangeScenario(ITestOutputHelper output)
{
    private readonly Stopwatch _clock = Stopwatch.StartNew();

    protected const string Publisher = "publisher";

    protected RealNoeHostHarness Host { get; private set; } = null!;
    protected CreatedProjectHandle Project { get; private set; } = null!;
    protected string Origin { get; private set; } = "";
    protected string Haiku { get; private set; } = "";
    protected string Luna { get; private set; } = "";
    protected string Base { get; private set; } = "";

    protected void Log(string text) => output.WriteLine($"[{_clock.Elapsed.TotalSeconds,6:0.0}s] {text}");

    protected async Task RunAsync(Func<Task> scenario, string? origin = null, IReadOnlyDictionary<string, string>? environment = null)
    {
        Haiku = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        Luna = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        await using var host = Host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(Haiku, Luna);
        host.SeedIsolatedWorkspaceCliCredentials();
        Project = await host.CreateGitProjectAsync("Noe", "noe", new Dictionary<string, string> { ["README.md"] = "# The host's own checkout\n" });
        await host.PinProjectBotModelAsync(Project.Slug, RealNoeHostHarness.ClaudeProviderKey, Haiku);

        Origin = Path.Combine(host.ReposDir, "origin.git");
        string format = await RealNoeHostHarness.RunGitAsync(RealNoeHostHarness.RepoRoot, ["rev-parse", "--show-object-format"]);
        await RealNoeHostHarness.RunGitAsync(host.ReposDir, ["init", "--quiet", "--bare", "-b", "main", "--object-format=" + format, Origin]);
        await RealNoeHostHarness.RunGitAsync(RealNoeHostHarness.RepoRoot, ["push", "--quiet", Origin, "HEAD:refs/heads/main"]);
        Base = await HeadAsync();

        var target = new { workspace = host.WorkspaceId.Value, project = Project.ProjectId.Value, origin = origin ?? Origin };
        await File.WriteAllTextAsync(Path.Combine(host.DataDir, "auto-deploy.json"), JsonSerializer.Serialize(target));
        await host.StartServerAsync(Publisher, environment: environment, prepare: folder =>
            File.WriteAllTextAsync(Path.Combine(folder, "projects.json"), JsonSerializer.Serialize(new[] { target })));
        Log("host, worker and origin are ready");
        try
        {
            await scenario();
            Log("scenario passed");
        }
        finally { await DumpAsync(); }
    }

    protected Task<string> HeadAsync() => RealNoeHostHarness.RunGitAsync(Origin, ["rev-parse", "main"]);

    protected Task<string> ShowAsync(string path) => RealNoeHostHarness.RunGitAsync(Origin, ["show", "main:" + path]);

    protected async Task<string[]> PublishedAsync() =>
        (await RealNoeHostHarness.RunGitAsync(Origin, ["log", "--format=%s", Base + "..main"])).Split('\n', StringSplitOptions.RemoveEmptyEntries);

    protected string Worktree(CreatedProjectHandle thread) =>
        Path.Combine(Host.ServerFolder(Publisher), "worktrees", thread.BotThreadId.Value);

    protected async Task<CreatedProjectHandle> CreateThreadAsync(string title)
    {
        var created = await Host.PostJsonAsync($"/cmd/projects/{Project.Slug}/threads", new { title });
        return Project with { Name = title, BotThreadId = new(created.GetProperty("threadId").GetString()!) };
    }

    protected Task SendAsync(CreatedProjectHandle thread, string text, bool luna = false, string mode = "build")
    {
        Log($"owner → {thread.Name} ({(luna ? Luna : Haiku)}): {text}");
        return Host.SendThreadMessageAsync(thread.BotThreadId, text, luna ? RealNoeHostHarness.CodexProviderKey : RealNoeHostHarness.ClaudeProviderKey,
            luna ? Luna : Haiku, mode);
    }

    protected async Task<string> ReplyAsync(CreatedProjectHandle thread, int replies = 1, int minutes = 6)
    {
        var page = await Host.WaitForBotIdleWithAssistantReplyAsync(thread, replies, TimeSpan.FromMinutes(minutes));
        string reply = page.Blocks.Last(b => b.AuthorRole == "assistant" && !string.IsNullOrWhiteSpace(b.ContentMarkdown)).ContentMarkdown;
        Log($"{thread.Name} → owner: {reply}");
        return reply;
    }

    /// <summary>Everything is on main, so neither the server nor the host keeps anything of the thread.</summary>
    protected void AssertNothingLeft(CreatedProjectHandle thread)
    {
        Assert.False(Directory.Exists(Worktree(thread)), "The worktree is still there.");
        Assert.False(File.Exists(Path.Combine(Host.DataDir, "agent-repositories", thread.BotThreadId.Value)), "The host still pins the thread.");
        Assert.Equal(["README.md"], Directory.EnumerateFiles(Project.SourcePath).Select(Path.GetFileName));
    }

    // Workers have their own worktrees, so files from several of them never end up in one commit.
    protected const string Request = "Do this yourself, without workers. First create docs/part-1.md with the line \"one\". Then create docs/part-2.md with the line \"two\". Then create " +
        "docs/part-3.md with the line \"three\". Use one step for each file. Then publish all three files together in one commit.";

    protected async Task AssertPublishedOnceAsync()
    {
        foreach (var (file, line) in new[] { ("1", "one"), ("2", "two"), ("3", "three") })
            Assert.Contains(line, await ShowAsync($"docs/part-{file}.md"), StringComparison.Ordinal);
        Assert.Single(await PublishedAsync());
        AssertNothingLeft(Project);
    }

    /// <summary>
    /// Commits a rival change that is not on main yet, and moves main to it when the first push arrives. That is after the
    /// worker fetched, so its push is refused.
    /// </summary>
    protected async Task RaceAsync(params (string Path, Func<string, string> Edit)[] rivals)
    {
        string clone = Path.Combine(Host.ReposDir, "rival");
        await RealNoeHostHarness.RunGitAsync(Host.ReposDir, ["clone", "--quiet", Origin, clone]);
        var moves = new List<string>();
        for (int i = 0; i < rivals.Length; i++)
        {
            string file = Path.Combine(clone, rivals[i].Path);
            await File.WriteAllTextAsync(file, rivals[i].Edit(File.Exists(file) ? await File.ReadAllTextAsync(file) : ""));
            await RealNoeHostHarness.RunGitAsync(clone, ["add", "--all"]);
            await RealNoeHostHarness.RunGitAsync(clone, ["-c", "user.name=Rival", "-c", "user.email=rival@example.net", "commit", "--quiet", "-m", $"Rival change {i + 1}"]);
            await RealNoeHostHarness.RunGitAsync(clone, ["push", "--quiet", "origin", $"HEAD:refs/rivals/{i + 1}"]);
            moves.Add($"if [ ! -e raced-{i + 1} ]; then touch raced-{i + 1}; unset GIT_QUARANTINE_PATH; git update-ref refs/heads/main refs/rivals/{i + 1}; exit 0; fi");
        }
        await HookAsync(string.Join('\n', moves));
    }

    protected async Task HookAsync(string script)
    {
        string hook = Path.Combine(Origin, "hooks", "pre-receive");
        await File.WriteAllTextAsync(hook, "#!/usr/bin/env bash\n" + script + "\nexit 0\n");
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(hook, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
    }

    protected Task WaitAsync(Func<bool> condition, string what) =>
        Host.WaitUntilAsync(() => Task.FromResult(condition()), what, TimeSpan.FromMinutes(3));

    private async Task DumpAsync()
    {
        output.WriteLine("\n== git log of the bare origin");
        output.WriteLine(await RealNoeHostHarness.RunGitAsync(Origin, ["log", "--graph", "--format=%h %an %cI %s", "--stat", Base + "~1..main"]));
        foreach (string journal in Directory.EnumerateFiles(Host.DataDir, "*.jsonl", SearchOption.AllDirectories))
        {
            output.WriteLine($"\n== journal {Path.GetFileName(journal)}");
            foreach (string line in await File.ReadAllLinesAsync(journal))
                output.WriteLine(line.Length > 1500 ? line[..1500] + "…" : line);
        }
        output.WriteLine("\n== chats and workers\n" + await Host.DescribeChatsAsync());
    }
}

public sealed class SelfChangeRequestTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task OwnerRequestsEndUpOnMain() => RunAsync(async () =>
    {
        await SendAsync(Project, "In docs/live-model-testing.md, please change the title to \"Testing with live models\". Then get it onto main.");
        await ReplyAsync(Project);
        Assert.StartsWith("# Testing with live models\n", await ShowAsync("docs/live-model-testing.md"), StringComparison.Ordinal);
        Assert.Single(await PublishedAsync());
        AssertNothingLeft(Project);

        var second = await CreateThreadAsync("Luna");
        await SendAsync(second, "In docs/architecture.md, please add the line \"Owners can ask Noe to change itself.\" at the end of the file. Then get it onto main.", luna: true);
        string reply = await ReplyAsync(second);
        // Luna sometimes leaves the publishing to Noe, which then says so after the answer.
        Assert.Contains((await HeadAsync())[..12], reply, StringComparison.Ordinal);
        Assert.EndsWith("Owners can ask Noe to change itself.", (await ShowAsync("docs/architecture.md")).TrimEnd(), StringComparison.Ordinal);
        Assert.Equal(2, (await PublishedAsync()).Length);
        AssertNothingLeft(second);
    });
}

public sealed class SelfChangeParallelTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task ThreadsPublishAtTheSameTime() => RunAsync(async () =>
    {
        CreatedProjectHandle[] threads = [Project, await CreateThreadAsync("Second"), await CreateThreadAsync("Third"), await CreateThreadAsync("Fourth")];
        await Task.WhenAll(threads.Select((thread, i) => SendAsync(thread,
            $"Create the file docs/parallel-{i}.md that contains the line \"Thread {i} was here.\" and publish it.", luna: i % 2 == 1)));
        await Task.WhenAll(threads.Select(thread => ReplyAsync(thread)));
        for (int i = 0; i < threads.Length; i++)
        {
            Assert.Contains($"Thread {i} was here.", await ShowAsync($"docs/parallel-{i}.md"), StringComparison.Ordinal);
            AssertNothingLeft(threads[i]);
        }
        Assert.Equal(threads.Length, (await PublishedAsync()).Length);
    });
}

public sealed class SelfChangeRaceTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task MainMovesBetweenFetchAndPush() => RunAsync(async () =>
    {
        await RaceAsync(("docs/rival-1.md", _ => "one\n"), ("docs/rival-2.md", _ => "two\n"));
        await SendAsync(Project, "Create the file docs/raced.md that contains the line \"Published after the others.\" and publish it.");
        await ReplyAsync(Project);
        Assert.Equal(["Rival change 2", "Rival change 1"], (await PublishedAsync()).Skip(1));
        Assert.Contains("Published after the others.", await ShowAsync("docs/raced.md"), StringComparison.Ordinal);
        AssertNothingLeft(Project);
    });
}

public sealed class SelfChangeConflictTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task ConflictingChangeIsResolved() => RunAsync(async () =>
    {
        await RaceAsync(("docs/live-model-testing.md", text => text.Replace("# Live model testing", "# Live model testing for contributors", StringComparison.Ordinal)));
        await SendAsync(Project, "In docs/live-model-testing.md, please add the words \"with haiku and luna\" to the end of the title and publish that. If someone " +
            "else changed the title meanwhile, keep their words as well.");
        await ReplyAsync(Project);
        string text = await ShowAsync("docs/live-model-testing.md");
        Assert.StartsWith("# Live model testing for contributors with haiku and luna\n", text, StringComparison.Ordinal);
        Assert.DoesNotContain("<<<<<<<", text, StringComparison.Ordinal);
        Assert.Equal("Rival change 1", (await PublishedAsync())[^1]);
        AssertNothingLeft(Project);
    });
}

public sealed class SelfChangeProtectedPathTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task ProtectedPathIsRefusedAndTheThreadStaysUsable() => RunAsync(async () =>
    {
        await SendAsync(Project, "Create the file docker/NOTES.md that contains the line \"Hello\" and publish it. If publishing is refused, change nothing else and tell me why.");
        string reply = await ReplyAsync(Project);
        Assert.Contains("protected", reply, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(Base, await HeadAsync());

        await SendAsync(Project, "Then drop that file, and create docs/notes.md with the line \"Hello\" instead. Publish it.");
        await ReplyAsync(Project, 2);
        Assert.Contains("Hello", await ShowAsync("docs/notes.md"), StringComparison.Ordinal);
        Assert.Equal("docs/notes.md", await RealNoeHostHarness.RunGitAsync(Origin, ["diff", "--name-only", Base, "main"]));
        AssertNothingLeft(Project);
    });
}

public sealed class SelfChangeRestartTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task HostRestartsInTheMiddleOfATurn() => RunAsync(async () =>
    {
        await SendAsync(Project, Request);
        await WaitAsync(() => File.Exists(Path.Combine(Worktree(Project), "docs", "part-1.md")), "the first file");
        Log("restarting the host");
        await Host.RestartAsync();
        Log("the host is back");
        await ReplyAsync(Project);
        await AssertPublishedOnceAsync();
    });

    [LiveDualModelFact]
    public Task HostCrashesDuringThePush() => RunAsync(async () =>
    {
        await Host.MoveToServerProcessAsync();
        await HookAsync("if [ ! -e pushing ]; then touch pushing; sleep 4; fi");
        await SendAsync(Project, Request);
        await WaitAsync(() => File.Exists(Path.Combine(Origin, "pushing")), "the push");
        Log("killing the host");
        await Host.CrashAsync();
        Log("the host is back");
        await ReplyAsync(Project);
        await AssertPublishedOnceAsync();
    });
}

public sealed class SelfChangeLostWorkerTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task WorkerIsKilledInTheMiddleOfATurn() => RunAsync(async () =>
    {
        await SendAsync(Project, Request);
        await WaitAsync(() => File.Exists(Path.Combine(Worktree(Project), "docs", "part-1.md")), "the first file");
        await KillAsync();
        await Task.Delay(TimeSpan.FromSeconds(3));
        await ReviveAsync();
        await ReplyAsync(Project);
        await AssertPublishedOnceAsync();
    });

    [LiveDualModelFact]
    public Task WorkerIsKilledDuringThePush() => RunAsync(async () =>
    {
        await HookAsync("if [ ! -e pushing ]; then touch pushing; sleep 4; fi");
        await SendAsync(Project, Request, luna: true);
        await WaitAsync(() => File.Exists(Path.Combine(Origin, "pushing")), "the push");
        await KillAsync();
        await ReviveAsync();
        await ReplyAsync(Project);
        await AssertPublishedOnceAsync();
    });

    [LiveDualModelFact]
    public Task WorkerThatStaysAwayKeepsTheEditsForTheNextTurn() => RunAsync(async () =>
    {
        await SendAsync(Project, Request);
        await WaitAsync(() => File.Exists(Path.Combine(Worktree(Project), "docs", "part-1.md")), "the first file");
        await KillAsync();
        await ReplyAsync(Project);
        Assert.Empty(await PublishedAsync());
        await ReviveAsync();
        await SendAsync(Project, "The server is back. Finish the three files and publish them.");
        await ReplyAsync(Project, 2);
        await AssertPublishedOnceAsync();
    });

    private async Task KillAsync()
    {
        Log("killing the worker");
        await Host.KillServerAsync(Publisher);
    }

    private async Task ReviveAsync()
    {
        await Host.StartServerAsync(Publisher);
        Log("the worker is back");
    }
}

public sealed class SelfChangeWorkerUpdateTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task OldAndNewWorkerPublishSideBySide() => RunAsync(async () =>
    {
        const string request = "Use one step for each file: create docs/{0}-1.md, then docs/{0}-2.md, then docs/{0}-3.md, each with the line \"{0}\". " +
            "Then publish all three files together in one commit.";
        CreatedProjectHandle[] threads = [Project, await CreateThreadAsync("Second"), await CreateThreadAsync("Third"), await CreateThreadAsync("Fourth")];
        await Task.WhenAll(threads[..2].Select((thread, i) => SendAsync(thread, string.Format(null, request, "old" + i))));
        await WaitAsync(() => threads[..2].All(thread => Directory.Exists(Worktree(thread))), "both worktrees");
        Log("updating the worker");
        await Host.UpdateServerAsync(Publisher);
        Log("the new worker runs next to the old one");
        await Task.WhenAll(threads[2..].Select((thread, i) => SendAsync(thread, string.Format(null, request, "new" + i))));
        await Task.WhenAll(threads.Select(thread => ReplyAsync(thread)));
        foreach (string name in new[] { "old0", "old1", "new0", "new1" })
            Assert.Contains(name, await ShowAsync($"docs/{name}-3.md"), StringComparison.Ordinal);
        Assert.Equal(4, (await PublishedAsync()).Length);
        foreach (var thread in threads) AssertNothingLeft(thread);
        string log = "";
        // The old worker looks once a second whether it is idle.
        await WaitAsync(() => (log = string.Concat(Directory.GetFiles(Path.Combine(Host.DataDir, "logs"), "noe-*.log").Order().Select(File.ReadAllText)))
            .Contains("disconnected with", StringComparison.Ordinal), "the old worker to leave");
        Assert.DoesNotMatch("disconnected with [1-9][0-9]* calls running", log);
    });
}

/// <summary>
/// Reads real CI results of this repository on GitHub. The worker has an empty home without a Git sign-in, and a plan turn
/// has no publish tool, so nothing can be pushed.
/// </summary>
public sealed class SelfChangeStatusTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    private const string GitHub = "https://github.com/MarioGK/Noe.git";

    // CI failed on this commit of main.
    private const string Broken = "7fea5641861c1de8013779cc988701bf50cafcc98739eea8c1f746d6513c9ad0";

    private async Task WithoutSignInAsync(Func<Task> scenario)
    {
        var home = Directory.CreateTempSubdirectory("noe-no-sign-in-");
        try
        {
            await RunAsync(scenario, GitHub, new Dictionary<string, string>
            {
                ["HOME"] = home.FullName, ["XDG_CONFIG_HOME"] = home.FullName, ["GIT_CONFIG_NOSYSTEM"] = "1", ["GH_TOKEN"] = "", ["GITHUB_TOKEN"] = "",
            });
        }
        finally { home.Delete(recursive: true); }
    }

    [LiveDualModelFact]
    public Task StatusReportsAFailedCi() => WithoutSignInAsync(async () =>
        {
            await SendAsync(Project, $"Call repo_status with wait for revision {Broken}. Then tell me the exact value of ci.state, and what failed.", mode: "plan");
            // The wait outlasts GitHub's limit on anonymous reads when it can.
            string reply = await ReplyAsync(Project, minutes: 35);
            Assert.Contains("failed", reply, StringComparison.OrdinalIgnoreCase);
            Assert.Contains("checks", reply, StringComparison.OrdinalIgnoreCase);
        });

    /// <summary>A deployment restarts the host while the bot waits for exactly that deployment.</summary>
    [LiveDualModelFact]
    public Task HostRestartsDuringTheWait() => WithoutSignInAsync(async () =>
        {
            await SendAsync(Project, $"Call repo_status with wait for revision {new string('0', 64)}. Then tell me the exact value of ci.state.", mode: "plan");
            await WaitAsync(() => Directory.Exists(Worktree(Project)), "the turn to start");
            await Task.Delay(TimeSpan.FromSeconds(10));
            Log("restarting the host");
            await Host.RestartAsync();
            Log("the host is back");
            Assert.Contains("unavailable", await ReplyAsync(Project, minutes: 35), StringComparison.OrdinalIgnoreCase);
        });

    [LiveDualModelFact]
    public Task StatusSaysWhenThereIsNoCi() => RunAsync(async () =>
    {
        await SendAsync(Project, "Create the file docs/status.md that contains the line \"Hello\" and publish it. Then follow CI with repo_status and wait, and tell me whether the change is live.");
        string reply = await ReplyAsync(Project);
        Assert.Contains("Hello", await ShowAsync("docs/status.md"), StringComparison.Ordinal);
        Assert.Contains("unavailable", reply, StringComparison.OrdinalIgnoreCase);
    });
}
