using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class SoulAndMissionSynergyTests : IDisposable
{
    private const string English = "Always run dotnet test before finishing.";
    private const string Portuguese = "Sempre responder em bullets curtos.";
    private const string Outcome = "Fixed auth by refreshing expired API sessions before retrying. All login tests passed.";
    // Triage treats the first line ending in a colon as the shared mission heading.
    private const string BrainDump = $"""
        {English} {Portuguese} Today's tasks:
        1. Fix auth in api
        2. Add Monaco editor in web
        3. Deploy production release in infra
        """;

    private static readonly ViewerContext Owner = new(new("ana"), "Ana", "ana", new("ws"), WorkspaceRole.Owner);
    private static readonly ProjectId Project = new("portal");
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-synergy-");
    private readonly INoeLiveChatDispatcher _dispatcher = Substitute.For<INoeLiveChatDispatcher>();
    private readonly TaskCompletionSource<ProjectBotDigest> _compacted = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly ServiceProvider _provider;
    private readonly WorkboardOrchestrationService _board;
    private readonly BotIntelligenceService _bot;
    private readonly INoeRealtimeBroker _broker;
    private string Database => Path.Combine(_directory.FullName, "live.db");

    public SoulAndMissionSynergyTests()
    {
        _dispatcher.IsConfigured.Returns(true);
        _dispatcher.DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>())
            .Returns(new LiveChatDispatchResult(true));

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(Database);
        services.AddSingleton(_dispatcher);
        services.AddSingleton<INoeRealtimeBroker, NoeRealtimeBroker>();
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<WorkboardOrchestrationService>();
        services.AddSingleton<WorkboardCompactionHook>((_, _, _, refresh, _) =>
        {
            _compacted.SetResult(refresh());
            return Task.CompletedTask;
        });
        _provider = services.BuildServiceProvider();
        _board = _provider.GetRequiredService<WorkboardOrchestrationService>();
        _broker = _provider.GetRequiredService<INoeRealtimeBroker>();
        _bot = BotIntelligenceService.Create(_provider.GetRequiredService<SqliteLiveWorkspaceStore>(), _broker);

        Sql("""
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES('ws','portal','portal','Portal',NULL,'#123456','active',1,1);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('bot','ws','portal','bot','Portal Bot','Bot','Idle',1,1);
            """);
    }

    [Fact]
    public async Task BotMissionIsIdempotentAndRecordsDirectWorkWithoutStartingAWorker()
    {
        var steps = await _board.EnsureChatMissionAsync(Owner, Project, new("bot"), "request-one",
            "Release:\n1. Verify build\n2. Verify health", default);
        Assert.Equal(2, steps.Count);
        var retry = await _board.EnsureChatMissionAsync(Owner, Project, new("bot"), "request-one",
            "A repeated plan", default);
        Assert.Equal(steps.Select(step => step.WorkItemId), retry.Select(step => step.WorkItemId));

        var stepId = steps[0].WorkItemId;
        var running = await _board.UpdateBotStepAsync(Owner, Project, stepId,
            new(Status: WorkItemStatus.Running, ProofSummary: "Running the build"), default);
        Assert.Null(running!.WorkerThreadId);
        var done = new UpdateWorkItemRequest(Status: WorkItemStatus.Done, ProofSummary: "Build passed");
        var completed = await _board.UpdateBotStepAsync(Owner, Project, stepId, done, default);
        var repeated = await _board.UpdateBotStepAsync(Owner, Project, stepId, done, default);
        Assert.Equal("Build passed", completed!.ProofSummary);
        Assert.Equal(completed.Revision, repeated!.Revision);
        await Assert.ThrowsAsync<LiveCommandException>(() => _board.UpdateBotStepAsync(Owner,
            new("unrelated"), stepId, done, default));
    }

    private object? Sql(string sql, string? target = null)
    {
        using var connection = new SqliteConnection($"Data Source={Database};Pooling=False");
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        if (target is not null) command.Parameters.AddWithValue("$target", target);
        return command.ExecuteScalar();
    }

    public void Dispose()
    {
        _provider.Dispose();
        _directory.Delete(recursive: true);
    }

    private async Task<(AutoCaptureResult Capture, IReadOnlyList<WorkItemSummary> Steps)> StartMissionAsync()
    {
        foreach (string alias in new[] { "api", "web", "infra" })
            await _board.AttachRepositoryAsync(Owner, Project, new(alias, $"/repos/{alias}"));

        var capture = await _bot.InspectAndCaptureFromMessageAsync(Owner, Project, BrainDump);
        var steps = await _board.TriageBrainDumpAsync(Owner, Project, BrainDump);
        return (capture, steps);
    }

    [Fact]
    public async Task OneMessageCapturesBothRulesAndDispatchesAllStepsOfOneMission()
    {
        var (capture, steps) = await StartMissionAsync();

        Assert.Equal([English, Portuguese], capture.CapturedRules.Select(r => r.RuleText));
        Assert.All(capture.CapturedRules, rule =>
        {
            Assert.True(rule.Enabled);
            Assert.Equal(BotRuleSource.AutoCaptured, rule.Source);
        });
        var soul = await _bot.GetSoulAsync(Owner, Project);
        Assert.Contains(English, soul.InstructionsMarkdown);
        Assert.Contains(Portuguese, soul.InstructionsMarkdown);

        Assert.NotNull(Assert.Single(steps.Select(s => s.MissionId).Distinct()));
        Assert.Equal([1, 2, 3], steps.Select(s => s.StepOrder));
        Assert.Equal(["Fix auth in api", "Add Monaco editor in web", "Deploy production release in infra"],
            steps.Select(s => s.Title));
        Assert.Equal(["api", "web", "infra"], steps.Select(s => Assert.Single(s.TargetRepoAliases)));
        foreach (var step in steps)
        {
            Assert.Equal(WorkItemStatus.Running, step.Status);
            Assert.False(step.RequiresApproval);
            Assert.NotNull(step.WorkerThreadId);
            Assert.False(string.IsNullOrWhiteSpace(step.LiveStatusLine));
            await _dispatcher.Received(1).DispatchUserMessageAsync(Arg.Is<LiveChatTurnRequest>(request =>
                request.ThreadId == step.WorkerThreadId.Value.Value && request.ClientCommandId == step.WorkItemId),
                Arg.Any<CancellationToken>());
        }
        Assert.NotEqual(steps[0].WorkerThreadId, steps[1].WorkerThreadId);
        await _dispatcher.Received(3).DispatchUserMessageAsync(Arg.Any<LiveChatTurnRequest>(), Arg.Any<CancellationToken>());

        Assert.Equal(0L, Sql("SELECT count(*) FROM app_needs_you WHERE thread_id='bot' AND kind='Approval' AND status='Open'"));
    }

    [Fact]
    public async Task UndoSurvivesRepeatedLearningEvenWhenBothWorkerPromptsRepeatTheRule()
    {
        var (capture, _) = await StartMissionAsync();
        var undone = Assert.Single(capture.CapturedRules, r => r.RuleText == Portuguese);
        Assert.True(await _bot.DeleteRuleAsync(Owner, Project, undone.RuleId));
        Assert.Equal(English, Assert.Single((await _bot.GetSoulAsync(Owner, Project)).Rules).RuleText);

        // Two matching messages reach the routine's threshold for learning a repeated rule.
        var history = _bot.RoutineStore.RecentUserMessages(Owner.WorkspaceId, Project);
        Assert.True(history.Count(m => RuleIntentDetector.DetectRules(m).Any(r => r.RuleText == Portuguese)) >= 2);
        var routine = Assert.Single(await _bot.ListRoutinesAsync(Owner, Project));
        for (int run = 0; run < 2; run++)
        {
            var result = await _bot.RunRoutineNowAsync(Owner, Project, routine.RoutineId);
            Assert.NotNull(result);
            Assert.DoesNotContain("Failed", result.LastOutcome);
            var soul = await _bot.GetSoulAsync(Owner, Project);
            Assert.Equal(English, Assert.Single(soul.Rules).RuleText);
            Assert.DoesNotContain(Portuguese, soul.InstructionsMarkdown);
        }
        var conventions = Assert.Single(await _bot.ListSkillsAsync(Owner, Project), s => s.Slug == "project-conventions");
        Assert.Contains(English, conventions.ContentMarkdown);
        Assert.DoesNotContain(Portuguese, conventions.ContentMarkdown);
        Assert.DoesNotContain(Portuguese, await _bot.BuildPromptContextAsync(Owner, Project));
    }

    [Fact]
    public async Task EachHeartbeatReachesTheLiveWorkerSubscriptionWithItsExactStatusAndRevision()
    {
        var (_, steps) = await StartMissionAsync();
        var api = steps[0];
        await using var subscription = await _broker.SubscribeAsync(new(Owner.WorkspaceId, Owner.UserId, Project, api.WorkerThreadId));
        using var timeout = new CancellationTokenSource();
        await using var events = subscription.ReadAllAsync(timeout.Token).GetAsyncEnumerator();
        const int pulses = 12;
        long lastSequence = 0;
        for (int i = 1; i <= pulses; i++)
        {
            string line = $"Validando sessão — auth test {i}/{pulses}";
            timeout.CancelAfter(TimeSpan.FromMilliseconds(500));
            var updated = await _board.UpdateHeartbeatAsync(Owner, api.WorkItemId, line, timeout.Token);
            Assert.True(await events.MoveNextAsync());
            timeout.CancelAfter(Timeout.InfiniteTimeSpan);

            Assert.NotNull(updated);
            Assert.NotNull(updated.LastHeartbeatAt);
            Assert.Equal(api.Revision + i, updated.Revision);
            var evt = events.Current;
            Assert.Equal("work_item.updated", evt.EventName);
            Assert.Equal(Owner.WorkspaceId, evt.WorkspaceId);
            Assert.Equal(Project, evt.ProjectId);
            Assert.Equal(api.WorkerThreadId, evt.ThreadId);
            Assert.True(evt.Sequence > lastSequence);
            lastSequence = evt.Sequence;
            var item = JsonSerializer.Deserialize<WorkItemSummary>(evt.PayloadJson, NoeJsonConventions.Options);
            Assert.NotNull(item);
            Assert.Equal(api.WorkItemId, item.WorkItemId);
            Assert.Equal(updated.Revision, item.Revision);
            Assert.Equal(line, item.LiveStatusLine);
        }

        // The heartbeat has a distinct audit action, while the broker publishes the updated work item.
        Assert.Equal((long)pulses, Sql("""
            SELECT count(*) FROM app_audit_log WHERE action='work_item.heartbeat' AND target=$target
            """, api.WorkItemId));
    }

    [Fact]
    public async Task WorkerCompletionLearnsSkillsAndCompactionPreservesOpenStepsRepoMapAndBotContext()
    {
        var (_, steps) = await StartMissionAsync();
        Assert.Empty(await _bot.ListSkillsAsync(Owner, Project));
        var done = await _board.UpdateWorkItemAsync(Owner, steps[0].WorkItemId, new(WorkItemStatus.Done, ProofSummary: Outcome));
        Assert.NotNull(done);
        Assert.Equal(WorkItemStatus.Done, done.Status);
        var run = Assert.Single(await _bot.NotifyWorkerCompletedAsync(Owner.WorkspaceId, Project, done.ProofSummary));
        Assert.Equal("Auto-Learn Skills & Rules", run.Name);
        Assert.Equal(RoutineTriggerKind.OnWorkerComplete, run.TriggerKind);
        Assert.True(run.AutoLearnSkills);
        Assert.NotNull(run.LastRunAt);
        Assert.Contains("worker-lessons", run.LastOutcome);

        var skills = await _bot.ListSkillsAsync(Owner, Project);
        var lessons = Assert.Single(skills, s => s.Slug == "worker-lessons");
        Assert.Contains(Outcome, lessons.ContentMarkdown);
        var conventions = Assert.Single(skills, s => s.Slug == "project-conventions");
        Assert.Contains(English, conventions.ContentMarkdown);
        Assert.Contains(Portuguese, conventions.ContentMarkdown);
        Assert.All(skills, skill =>
        {
            Assert.True(skill.AutoLearned);
            Assert.True(skill.Enabled);
            Assert.Equal(run.RoutineId, skill.SourceRoutineId);
            Assert.StartsWith("---\n", skill.ContentMarkdown);
            var (name, description) = LiveLearnedSkillStore.ReadFrontmatter(skill.ContentMarkdown);
            Assert.Equal(skill.Slug, name);
            Assert.Equal(skill.Description, description);
        });

        const string progress = "Wiring Monaco keyboard shortcuts";
        await _board.UpdateHeartbeatAsync(Owner, steps[1].WorkItemId, progress);
        await _board.TriggerBackgroundCompactionIfNeededAsync(Project, new("bot"), 200);
        var adopted = await _compacted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var digest = await _board.BuildBotDigestAsync(Owner, Project);
        Assert.NotNull(digest);
        Assert.Equal(adopted.DigestMarkdown, digest.DigestMarkdown);
        Assert.Equal((3, 2, 2, 0), (digest.RepositoryCount, digest.ActiveWorkItemCount, digest.RunningWorkerCount, digest.NeedsYouCount));
        var markdown = digest.DigestMarkdown;
        Assert.Contains("- api (primary): /repos/api", markdown);
        Assert.Contains("- web: /repos/web", markdown);
        Assert.Contains("- infra: /repos/infra", markdown);
        Assert.Contains("(1/3)", markdown);
        Assert.DoesNotContain(done.WorkItemId, markdown);
        Assert.Contains($"- [ ] 2. {steps[1].Goal} ({steps[1].WorkItemId}) [web]", markdown);
        Assert.Contains(progress, markdown);
        Assert.Contains($"- [ ] 3. {steps[2].Goal} ({steps[2].WorkItemId}) [infra]", markdown);

        string context = await _bot.BuildPromptContextAsync(Owner, Project);
        Assert.Contains("<learned_rules>", context);
        Assert.Contains(English, context);
        Assert.Contains(Portuguese, context);
        Assert.Contains("<skills>", context);
        Assert.All(skills, skill => Assert.Contains($"- `{skill.Slug}`: {skill.Description}", context));
    }
}
