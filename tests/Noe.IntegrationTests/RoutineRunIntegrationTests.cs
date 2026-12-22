using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Blazor.State;
using Xunit.Abstractions;

namespace Noe.IntegrationTests;

/// <summary>A routine's instruction starts a real turn, in the bot's chat or in an agent of its own.</summary>
public abstract class RoutineScenario(ITestOutputHelper output) : UserRequestScenario(output)
{
    protected INoeBotIntelligenceService Routines => Host.Services.GetRequiredService<INoeBotIntelligenceService>();

    protected async Task<BotRoutineSummary> RoutineAsync(string name)
    {
        var all = await Routines.ListRoutinesAsync(Host.Viewer, Project.ProjectId);
        foreach (var r in all) Log($"routine “{r.Name}”: {r.TriggerKind} {r.ScheduleExpression}, next {r.NextRunAt:u}");
        return Assert.Single(all, r => r.Name == name);
    }

    protected Task<IReadOnlyList<BotRoutineRun>> RunsAsync(BotRoutineSummary routine) =>
        Routines.ListRoutineRunsAsync(Host.Viewer, Project.ProjectId, routine.RoutineId);

    protected async Task<BotRoutineRun> FinishedAsync(BotRoutineSummary routine)
    {
        BotRoutineRun? run = null;
        await Host.WaitUntilAsync(async () => (run = (await RunsAsync(routine)).SingleOrDefault())?.FinishedAt is not null, $"“{routine.Name}” to run", TimeSpan.FromMinutes(5));
        Log($"“{routine.Name}” ({run!.Trigger}) {run.State}: {run.Outcome}");
        Assert.Equal("done", run.State);
        return run;
    }
}

public sealed class RoutineOnceTests(ITestOutputHelper output) : RoutineScenario(output)
{
    [LiveDualModelFact]
    public Task ABotRemindsTheUserLater() => RunAsync(() => WithChatAsync(Project, async chat =>
    {
        chat.TimeZoneId = "America/New_York";
        string file = TempFile("reminded.txt");
        Assert.True((await chat.SendMessageAsync("Create two routines with the operation routines.save. The first has the name Water, runs once in 1 minute, and has exactly this instruction: " +
            $"Use run_command to run exactly this command: date > {file} && echo $((7919*104729))\nThen reply with only the number that it prints. " +
            "The second has the name Standup, runs every day at 9, and has the instruction: Say hello.\nThen reply with only: saved")).Accepted);
        await ReplyAsync(Project);

        var standup = await RoutineAsync("Standup");
        Assert.Equal("TZ=America/New_York 0 9 * * *", standup.ScheduleExpression);
        Assert.True(standup.NextRunAt > DateTimeOffset.UtcNow);
        var water = await RoutineAsync("Water");
        Assert.Equal((RoutineTriggerKind.Once, false), (water.TriggerKind, water.InAgent));
        var run = await FinishedAsync(water);
        Assert.Equal((Project.BotThreadId, "schedule"), (run.ThreadId!.Value, run.Trigger));
        Assert.Contains("829348951", run.Outcome!.Replace(",", "", StringComparison.Ordinal), StringComparison.Ordinal);
        Assert.True(File.Exists(file), "The routine ran no command.");

        // The open chat shows why the bot spoke, the page has the result, and a single run turns the routine off.
        await WaitAsync(() => chat.Routines.Any(r => r is { Name: "Water", Enabled: false, NextRunAt: null } && r.LastOutcome == run.Outcome), "the open page to show the result");
        Assert.Contains(chat.Stream, e => e.AuthorLabel == "Routine: Water" && e.AuthorRole != "user");
        Assert.Contains(chat.Stream, e => e.AuthorRole == "assistant" && e.ContentMarkdown == run.Outcome);
    }));
}

public sealed class RoutineEventTests(ITestOutputHelper output) : RoutineScenario(output)
{
    /// <summary>Routines that run after a reply must not start each other with their own replies.</summary>
    [LiveDualModelFact]
    public Task RoutinesRunOnceAfterAReply() => RunAsync(async () =>
    {
        await Host.PinProjectBotModelAsync(Project.Slug, RealNoeHostHarness.CodexProviderKey, Luna);
        async Task<BotRoutineSummary> Create(string name, bool inAgent) => await Routines.SaveRoutineAsync(Host.Viewer, Project.ProjectId,
            new(name, "", RoutineTriggerKind.OnTurnComplete, null, $"Reply with only: done-{name}", AutoLearnSkills: false, InAgent: inAgent));
        var inChat = await Create("chat", false);
        var inAgent = await Create("agent", true);

        await SendAsync(Project, "Reply with only: hello", luna: true);
        var runs = await Task.WhenAll(FinishedAsync(inChat), FinishedAsync(inAgent));
        Assert.All(runs, r => Assert.Equal(nameof(RoutineTriggerKind.OnTurnComplete), r.Trigger));
        Assert.Contains("done-chat", runs[0].Outcome, StringComparison.Ordinal);
        Assert.Contains("done-agent", runs[1].Outcome, StringComparison.Ordinal);
        Assert.Equal(Project.BotThreadId, runs[0].ThreadId);
        Assert.NotEqual(Project.BotThreadId, runs[1].ThreadId);

        await Task.Delay(TimeSpan.FromSeconds(8));
        Assert.Single(await RunsAsync(inChat));
        Assert.Single(await RunsAsync(inAgent));
        // One reply to the owner and one to the routine in the chat. The agent keeps its result to itself.
        Assert.Equal(2L, Host.QueryMainDbScalar($"SELECT count(*) FROM app_messages WHERE thread_id='{Project.BotThreadId.Value}' AND role='assistant'"));
    });
}
