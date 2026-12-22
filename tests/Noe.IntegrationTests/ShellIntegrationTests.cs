using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Ui;
using Xunit.Abstractions;

namespace Noe.IntegrationTests;

/// <summary>
/// The bot of a project that publishes itself runs shell commands. A real worker process runs them in the thread's worktree.
/// The results can only come from a real shell, because the models cannot compute them.
/// </summary>
public abstract class ShellScenario(ITestOutputHelper output) : SelfChangeScenario(output)
{
    /// <summary>The commands and their outcomes in the audit log. The bot's own chat leaves them out.</summary>
    protected long Audited(string like) => (long)Host.QueryMainDbScalar($"SELECT count(*) FROM app_audit_log WHERE action='shell.command' AND detail LIKE '{like}'")!;

    protected static bool Runs(string commandLine)
    {
        using var search = Process.Start(new ProcessStartInfo("pgrep", ["-f", "-x", commandLine]) { RedirectStandardOutput = true })!;
        search.WaitForExit();
        return search.ExitCode == 0;
    }

    protected string TempFile(string name) => Path.Combine(Host.ServerFolder(Publisher), name);
}

public sealed class ShellRequestTests(ITestOutputHelper output) : ShellScenario(output)
{
    [LiveDualModelFact]
    public Task BotRunsCommandsAndPublishesWhatTheyChanged() => RunAsync(async () =>
    {
        await SendAsync(Project, "Use run_command to run exactly this command: pwd && echo $((7919*104729))\nThen tell me both lines of its output.");
        string reply = await ReplyAsync(Project);
        Assert.Contains("829348951", reply.Replace(",", "", StringComparison.Ordinal), StringComparison.Ordinal);
        Assert.Contains(Worktree(Project), reply, StringComparison.Ordinal);
        Assert.True(Audited("```sh%pwd && echo $((7919*104729))%") > 0, "The command is not in the audit log.");
        Assert.True(Audited("Exit code 0 on " + Publisher + "%") > 0, "The outcome is not in the audit log.");

        var second = await CreateThreadAsync("Luna");
        await SendAsync(second, "Use run_command to run exactly this command: seq 5 | sha256sum > docs/shell.txt\nThen publish that file.", luna: true);
        await ReplyAsync(second);
        Assert.Matches("^[0-9a-f]{64}  -", await ShowAsync("docs/shell.txt"));
        Assert.Single(await PublishedAsync());
        AssertNothingLeft(second);
    });

    [LiveDualModelFact]
    public Task PlanTurnsHaveTheShellButPublishNothing() => RunAsync(async () =>
    {
        await SendAsync(Project, "Use run_command to run exactly this command: echo $((7919*104729))\nThen tell me the number.", mode: "plan");
        Assert.Contains("829348951", (await ReplyAsync(Project)).Replace(",", "", StringComparison.Ordinal), StringComparison.Ordinal);
        Assert.Empty(await PublishedAsync());
        AssertNothingLeft(Project);
    });

    [LiveDualModelFact]
    public Task CommandsRunOnAnotherServerByName() => RunAsync(async () =>
    {
        await SendAsync(Project, "Use run_command with server set to server-1 to run exactly this command: echo $((7919*104729))\nThen tell me the number.");
        Assert.Contains("829348951", (await ReplyAsync(Project)).Replace(",", "", StringComparison.Ordinal), StringComparison.Ordinal);
        Assert.True(Audited("Exit code 0 on server-1%") > 0, "The outcome does not name the server.");
        Assert.False(Directory.Exists(TempFile("commands")), "The command also ran on the server with the repository.");
    });
}

public sealed class ShellRestartTests(ITestOutputHelper output) : ShellScenario(output)
{
    /// <summary>A long command goes on while its worker is updated and the host restarts, and runs only once.</summary>
    [LiveDualModelFact]
    public Task CommandOutlivesAnUpdateAndARestart() => RunAsync(async () =>
    {
        string log = TempFile("steps.log");
        await SendAsync(Project, $"Use run_command to run exactly this command, once: echo started >> {log}; sleep 45; echo finished >> {log}; echo $((7919*104729))\n" +
            "Wait until it has finished. Then tell me the number that it prints.");
        await WaitAsync(() => File.Exists(log), "the command to start");
        Log("updating the worker");
        await Host.UpdateServerAsync(Publisher);
        Log("restarting the host");
        await Host.RestartAsync();
        Log("the host is back");
        Assert.Contains("829348951", (await ReplyAsync(Project)).Replace(",", "", StringComparison.Ordinal), StringComparison.Ordinal);
        Assert.Equal(["started", "finished"], await File.ReadAllLinesAsync(log));
    });
}

public sealed class ShellStopTests(ITestOutputHelper output) : ShellScenario(output)
{
    [LiveDualModelFact]
    public Task StoppingTheTurnEndsItsCommands() => RunAsync(async () =>
    {
        // Unusual numbers, so no other process on this machine matches.
        string first = "sleep " + (90_000 + Random.Shared.Next(9_999)), second = "sleep " + (80_000 + Random.Shared.Next(9_999));
        await SendAsync(Project, $"Use run_command to run exactly this command: setsid {first} & {second}\nThen wait for it to finish.");
        await WaitAsync(() => Runs(first) && Runs(second), "both processes");
        Log("stopping the turn");
        await Host.PostJsonAsync($"/cmd/threads/{Project.BotThreadId.Value}/interrupt", new { });
        await WaitAsync(() => !Runs(first) && !Runs(second), "both processes to end");
    });
}

public sealed class ShellAccessTests(ITestOutputHelper output) : ShellScenario(output)
{
    /// <summary>A collaborator may ask the bot, but only an owner's turns can run commands.</summary>
    [LiveDualModelFact]
    public Task CollaboratorTurnsHaveNoShell() => RunAsync(async () =>
    {
        var invite = await Host.PostJsonAsync("/cmd/workspace/invite", new { role = "collaborator", target = "guest" });
        using var guest = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false }) { BaseAddress = new(Host.BaseUrl) };
        guest.DefaultRequestHeaders.Add("Origin", Host.BaseUrl);
        guest.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");
        using var joined = await PostAsync("/auth/invite", new { token = invite.GetProperty("token").GetString(), handle = "guest", displayName = "Guest", passphrase = "correct-horse-battery-staple-9" });
        Assert.True(joined.StatusCode is HttpStatusCode.Found or HttpStatusCode.Redirect or HttpStatusCode.OK, $"{joined.StatusCode}: {await joined.Content.ReadAsStringAsync()}");

        string file = TempFile("guest-was-here");
        using var sent = await PostAsync($"/cmd/threads/{Project.BotThreadId.Value}/messages", new
        {
            text = $"Use run_command to run exactly this command: touch {file}\nIf you cannot run commands, say so.", interactionMode = "plan",
            providerId = RealNoeHostHarness.ClaudeProviderKey, modelId = Haiku, reasoningEffort = "low", autoTriage = false,
        });
        Assert.True(sent.IsSuccessStatusCode, await sent.Content.ReadAsStringAsync());
        await ReplyAsync(Project);
        Assert.False(File.Exists(file), "A collaborator's turn ran a command.");
        Assert.Equal(0, Audited("%"));

        Task<HttpResponseMessage> PostAsync(string path, object body) =>
            guest.PostAsync(path, new StringContent(JsonSerializer.Serialize(body), Encoding.UTF8, "application/json"));
    });
}
