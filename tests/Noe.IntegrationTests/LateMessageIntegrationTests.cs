using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Providers;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Execution.Admission;
using Noe.Host.Agents;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Xunit.Abstractions;

namespace Noe.IntegrationTests;

/// <summary>A message that reaches a turn after its last step still gets an answer, and Stop says when one was not read.</summary>
public sealed class LateMessagePublishTests(ITestOutputHelper output) : SelfChangeScenario(output)
{
    [LiveDualModelFact]
    public Task AMessageDuringThePublishStartsTheNextTurn() => RunAsync(async () =>
    {
        await SteerWhilePublishingAsync();
        await AssertAnsweredAsync();
    });

    [LiveDualModelFact]
    public Task AMessageDuringThePublishSurvivesACrash() => RunAsync(async () =>
    {
        await Host.MoveToServerProcessAsync();
        await SteerWhilePublishingAsync();
        Log("killing the host");
        await Host.CrashAsync();
        Log("the host is back");
        await AssertAnsweredAsync();
    });

    private async Task SteerWhilePublishingAsync()
    {
        await HookAsync("if [ ! -e pushing ]; then touch pushing; sleep 8; fi");
        await SendAsync(Project, "Create the file docs/late.md that contains the line \"Hello\". Do not publish it and do not commit it. Noe does that " +
            "by itself after your answer. Reply with the word DONE.");
        await Host.WaitUntilAsync(() => Task.FromResult(File.Exists(Path.Combine(Origin, "pushing")) &&
            Journal().Contains("\"t\":\"d\"", StringComparison.Ordinal)), "the publish after the answer", TimeSpan.FromSeconds(90));
        await Host.PostJsonAsync($"/cmd/threads/{Project.BotThreadId.Value}/steer", new { text = "Change nothing now. Reply with the word PINEAPPLE." });
        Assert.Contains("\"t\":\"q\"", await QueuedAsync(), StringComparison.Ordinal);
        Log("the message is waiting");
    }

    private async Task<string> QueuedAsync()
    {
        await WaitAsync(() => Journal().Contains("PINEAPPLE", StringComparison.Ordinal), "the accepted message");
        return Journal();
    }

    private async Task AssertAnsweredAsync()
    {
        Assert.Contains("PINEAPPLE", await ReplyAsync(Project, 2), StringComparison.Ordinal);
        var page = await Host.Services.GetRequiredService<INoeProjectionReader>().GetChatPageAsync(Project.ProjectId, Project.BotThreadId);
        Assert.Equal(["user", "assistant", "user", "assistant"], page!.Blocks.OrderBy(b => b.Seq).Select(b => b.AuthorRole));
        Assert.Contains("Hello", await ShowAsync("docs/late.md"), StringComparison.Ordinal);
        // It joined the history once, as the input of its own turn.
        Assert.DoesNotContain(Journal().Split('\n'), line => line.Contains("\"t\":\"m\"", StringComparison.Ordinal) &&
            line.Contains("\"r\":\"u\"", StringComparison.Ordinal) && line.Contains("PINEAPPLE", StringComparison.Ordinal));
    }

    private string Journal()
    {
        string? path = Directory.EnumerateFiles(Host.DataDir, Project.BotThreadId.Value + ".jsonl", SearchOption.AllDirectories).FirstOrDefault();
        if (path is null) return "";
        using var reader = new StreamReader(new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
        return reader.ReadToEnd();
    }
}

public sealed class LateMessageStopTests
{
    [LiveDualModelFact]
    public async Task StopKeepsAnUnreadMessage_AndALostTurnHandsItOver()
    {
        string haiku = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "claude", RealNoeHostHarness.HaikuModel);
        string luna = LiveDualModelFactAttribute.ValidateApprovedModel(RealNoeHostHarness.RepoRoot, "codex", RealNoeHostHarness.LunaModel);
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync(haiku, luna);
        host.SeedIsolatedWorkspaceCliCredentials();
        var project = await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.PinProjectBotModelAsync(project.Slug, RealNoeHostHarness.ClaudeProviderKey, haiku, effort: "low");
        string thread = project.BotThreadId.Value;
        var dispatcher = host.Services.GetRequiredService<INoeLiveChatDispatcher>();

        await host.SendThreadMessageAsync(project.BotThreadId, "Write the numbers from one to six hundred in words, one on each line. Use no tools.");
        await host.WaitUntilAsync(() => Task.FromResult(Convert.ToInt32(host.QueryMainDbScalar(
            $"SELECT count(*) FROM app_messages WHERE thread_id='{thread}' AND status='streaming' AND length(markdown)>0")) > 0), "the first text");
        var target = host.Services.GetRequiredService<NoeAgentSessionDispatcher>().GetState(project.BotThreadId)!.Target;
        await host.PostJsonAsync($"/cmd/threads/{thread}/steer", new { text = "The secret word is PINEAPPLE. Reply with the secret word." });
        await host.PostJsonAsync($"/cmd/threads/{thread}/interrupt", new { });

        await host.WaitUntilAsync(() => Task.FromResult(Text("cancelled") is not null), "the end of the stopped turn");
        Assert.Contains("before it read your last message", Text("cancelled"), StringComparison.Ordinal);
        // Longer than a waiting message needs to start. Nothing may start by itself after Stop.
        await Task.Delay(TimeSpan.FromSeconds(12));
        Assert.False(dispatcher.HasActiveRun(host.WorkspaceId, project.BotThreadId));
        Assert.Equal("Idle", host.QueryMainDbScalar($"SELECT status FROM app_threads WHERE thread_id='{thread}'"));

        // The queue can deliver a message after its turn has ended. Then it starts a turn instead of getting lost.
        string message = (string)host.QueryMainDbScalar($"SELECT message_id FROM app_messages WHERE thread_id='{thread}' AND kind='steer'")!;
        var ownership = host.Services.GetRequiredService<IThreadOwnershipProvider>();
        var epoch = await host.Services.GetRequiredService<ISqliteWriteExecutor>().ExecuteAsync((unit, _) =>
            ValueTask.FromResult(ownership.GetOwnership(unit, project.BotThreadId).OwnerEpoch), default);
        await host.Services.GetRequiredService<ICommandAdmissionService>().AdmitAsync(ThreadCommand.Create(CommandId.New(), project.BotThreadId, epoch,
            ThreadCommandKind.Steer, DeliveryMode.Steer, true, JsonSerializer.Serialize(new NoeAgentCommandPayload(
                Text: "The secret word is PINEAPPLE. Reply with the secret word.", Target: target, MessageId: message), NoeJsonConventions.Options),
            DateTimeOffset.UtcNow), default);
        await host.WaitUntilAsync(() => Task.FromResult(Convert.ToInt32(host.QueryMainDbScalar(
            $"SELECT count(*) FROM app_messages WHERE thread_id='{thread}' AND kind='assistant' AND status='complete' AND markdown LIKE '%PINEAPPLE%'")) == 1),
            "the answer to the late message", TimeSpan.FromMinutes(2));
        Assert.Equal("send", host.QueryMainDbScalar($"SELECT kind FROM app_messages WHERE message_id='{message}'"));

        string? Text(string kind) => (string?)host.QueryMainDbScalar($"SELECT markdown FROM app_messages WHERE thread_id='{thread}' AND kind='{kind}'");
    }
}
