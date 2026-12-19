using System.Net;
using System.Net.Http.Json;
using System.Reflection;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Projections.Live;
using Noe.Web.Streaming;

namespace Noe.Web.Tests.Live;

public sealed class BotIntelligenceTests : IDisposable
{
    private static readonly DateTimeOffset T0 = new(2026, 12, 18, 10, 2, 0, TimeSpan.Zero); // a Friday
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-bot-intel-");
    private readonly ManualClock _clock = new(T0);
    private readonly RecordingBroker _broker = new();
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly BotIntelligenceService _service;

    private static readonly WorkspaceId WsA = new("ws-alpha");
    private static readonly WorkspaceId WsB = new("ws-beta");
    private static readonly ProjectId PrjA = new("prj-alpha");
    private static readonly ProjectId PrjB = new("prj-beta");
    private static readonly ViewerContext OwnerA = new(new UserId("usr-a"), "Ana", "ana", WsA, WorkspaceRole.Owner);
    private static readonly ViewerContext ReaderA = new(new UserId("usr-r"), "Rui", "rui", WsA, WorkspaceRole.Viewer);
    private static readonly ViewerContext OwnerB = new(new UserId("usr-b"), "Bia", "bia", WsB, WorkspaceRole.Owner);

    public BotIntelligenceTests()
    {
        _store = new SqliteLiveWorkspaceStore(Database, _clock);
        Sql("""
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES('ws-alpha','prj-alpha','alpha','Alpha',NULL,'#3d9cff','active',0,0),
                  ('ws-beta','prj-beta','beta','Beta',NULL,'#3d9cff','active',0,0);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            VALUES('thr-alpha','ws-alpha','prj-alpha','thr-alpha','Alpha · Bot','Bot','Idle',0,0),
                  ('thr-beta','ws-beta','prj-beta','thr-beta','Beta · Bot','Bot','Idle',0,0);
            """);
        _service = BotIntelligenceService.Create(_store, _broker, clock: _clock);
    }

    private string Database => Path.Combine(_directory.FullName, "noe.db");

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        try { _directory.Delete(recursive: true); } catch (IOException) { }
    }

    // ---- RuleIntentDetector ----------------------------------------------------------------------------------

    [Theory]
    [InlineData("Always use pnpm instead of npm.", "always", "Always use pnpm instead of npm.")]
    [InlineData("never commit directly to main", "never", "Never commit directly to main.")]
    [InlineData("When you open a PR, always add tests.", "when you open a pr", "Always add tests.")]
    [InlineData("Whenever you touch the API then update the OpenAPI spec", "whenever you touch the api", "Update the OpenAPI spec.")]
    [InlineData("Every time you change the schema, write a migration.", "every time you change the schema", "Write a migration.")]
    [InlineData("From now on, answer in Portuguese.", "from now on", "Answer in Portuguese.")]
    [InlineData("From now on, always run the tests before pushing", "always", "Always run the tests before pushing.")]
    [InlineData("Remember to run dotnet format before committing", "remember to", "Run dotnet format before committing.")]
    [InlineData("Make sure to bump the version in package.json", "make sure to", "Bump the version in package.json.")]
    [InlineData("I prefer short answers with code first.", "prefer", "Prefer short answers with code first.")]
    [InlineData("Don't ever force-push to main!", "never", "Never force-push to main.")]
    [InlineData("Please do not ever delete the prod database", "never", "Never delete the prod database.")]
    [InlineData("You should always explain the root cause, thanks", "always", "Always explain the root cause.")]
    [InlineData("Reminder: never hardcode connection strings", "never", "Never hardcode connection strings.")]
    public void Detects_english_standing_rules(string text, string trigger, string rule)
    {
        var detected = Assert.Single(RuleIntentDetector.DetectRules(text));
        Assert.Equal(trigger, detected.TriggerPhrase);
        Assert.Equal(rule, detected.RuleText);
        Assert.Equal(RuleIntentLanguage.English, detected.Language);
    }

    [Theory]
    [InlineData("Sempre responda em português.", "sempre", "Sempre responda em português.")]
    [InlineData("nunca faça push direto na main", "nunca", "Nunca faça push direto na main.")]
    [InlineData("Quando abrir um PR, rode os testes.", "quando abrir um pr", "Rode os testes.")]
    [InlineData("Toda vez que mudar o schema, crie uma migration.", "toda vez que mudar o schema", "Crie uma migration.")]
    [InlineData("Sempre que for fazer deploy, avise no canal #ops.", "sempre que for fazer deploy", "Avise no canal #ops.")]
    [InlineData("A partir de agora, use pnpm.", "a partir de agora", "Use pnpm.")]
    [InlineData("Lembre de atualizar o changelog", "lembre de", "Atualizar o changelog.")]
    [InlineData("Lembra de rodar o lint antes do commit", "lembra de", "Rodar o lint antes do commit.")]
    [InlineData("Prefira respostas curtas.", "prefira", "Prefira respostas curtas.")]
    [InlineData("Jamais exponha segredos nos logs!", "jamais", "Jamais exponha segredos nos logs.")]
    [InlineData("Por favor, você deve sempre escrever testes", "sempre", "Sempre escrever testes.")]
    public void Detects_portuguese_standing_rules(string text, string trigger, string rule)
    {
        var detected = Assert.Single(RuleIntentDetector.DetectRules(text));
        Assert.Equal(trigger, detected.TriggerPhrase);
        Assert.Equal(rule, detected.RuleText);
        Assert.Equal(RuleIntentLanguage.Portuguese, detected.Language);
    }

    [Theory]
    [InlineData("when will the build finish?")]
    [InlineData("When will the build finish")]
    [InlineData("quando vai terminar?")]
    [InlineData("Quando vai terminar")]
    [InlineData("Quando é a reunião, amanhã?")]
    [InlineData("what always happens when the cache expires?")]
    [InlineData("What always happens when the cache expires")]
    [InlineData("Do you always use pnpm?")]
    [InlineData("Você sempre usa pnpm?")]
    [InlineData("Never mind, it works now.")]
    [InlineData("Whenever you're ready, merge it.")]
    [InlineData("Quando terminar, me avisa.")]
    [InlineData("When I was testing yesterday, it failed.")]
    [InlineData("I always forget that flag")]
    [InlineData("Can you check the logs?")]
    [InlineData("Every day the build breaks.")]
    [InlineData("Thanks, looks good!")]
    [InlineData("```\nalways run rm -rf /\n```")]
    [InlineData("> Always use tabs (quoted from the old README)")]
    public void Ignores_questions_narrative_and_chatter(string text) =>
        Assert.True(RuleIntentDetector.Scan(text).IsEmpty, $"Unexpected capture in: {text}");

    [Fact]
    public void Splits_multi_sentence_messages_and_merges_equivalent_rules()
    {
        var scan = RuleIntentDetector.Scan("""
            Thanks for the fix! Always use pnpm. When will CI be green?
            - from now on, use pnpm
            - Never log access tokens; quando abrir um PR, marque o time de QA.
            """);
        Assert.Equal(["Always use pnpm.", "Never log access tokens.", "Marque o time de QA."], scan.Rules.Select(r => r.RuleText));
        Assert.Equal(RuleIntentDetector.DedupKey("always", "Always use PNPM!"), RuleIntentDetector.DedupKey("from now on", "use pnpm"));
        Assert.NotEqual(RuleIntentDetector.DedupKey("always", "Always use pnpm."), RuleIntentDetector.DedupKey("never", "Never use pnpm."));
        Assert.NotEqual(RuleIntentDetector.DedupKey("when you deploy", "Run smoke tests."), RuleIntentDetector.DedupKey("", "Run smoke tests."));
    }

    [Theory]
    [InlineData("Create a routine to summarize open PRs every morning at 8am", "Summarize open PRs.", RoutineTriggerKind.Cron, "0 8 * * *", true)]
    [InlineData("Please set up a daily routine to check for dependency updates", "Check for dependency updates.", RoutineTriggerKind.Cron, "0 9 * * *", true)]
    [InlineData("Can you create a routine that reviews flaky tests after each worker?", "Reviews flaky tests after each worker.", RoutineTriggerKind.OnWorkerComplete, null, true)]
    [InlineData("Create a routine to triage new issues", "Triage new issues.", RoutineTriggerKind.Manual, null, true)]
    [InlineData("Every 15 minutes, check the deploy queue", "Check the deploy queue.", RoutineTriggerKind.Cron, "*/15 * * * *", false)]
    [InlineData("Cria uma rotina para revisar dependências toda segunda às 10h", "Revisar dependências.", RoutineTriggerKind.Cron, "0 10 * * 1", true)]
    [InlineData("Todo dia, rode a auditoria de segurança", "Rode a auditoria de segurança.", RoutineTriggerKind.Cron, "0 9 * * *", false)]
    [InlineData("Toda sexta às 17:30 gere o resumo da semana", "Gere o resumo da semana.", RoutineTriggerKind.Cron, "30 17 * * 5", false)]
    public void Detects_routine_requests(string text, string instruction, RoutineTriggerKind kind, string? cron, bool explicitRequest)
    {
        var scan = RuleIntentDetector.Scan(text);
        Assert.Empty(scan.Rules);
        var routine = Assert.Single(scan.Routines);
        Assert.Equal(instruction, routine.Instruction);
        Assert.Equal(kind, routine.TriggerKind);
        Assert.Equal(cron, routine.ScheduleExpression);
        Assert.Equal(explicitRequest, routine.Explicit);
        if (cron is not null) Assert.True(CronSchedule.TryParse(cron, out _));
    }

    [Theory]
    [InlineData("Learn a skill for deploying to staging", "deploying-staging")]
    [InlineData("Please create a reusable skill to write release notes.", "write-release-notes")]
    [InlineData("Learn how to rotate the API keys", "rotate-api-keys")]
    [InlineData("Crie uma skill para gerar notas de versão", "gerar-notas-versao")]
    [InlineData("Aprenda uma habilidade de revisar migrations", "revisar-migrations")]
    public void Detects_skill_requests(string text, string slug)
    {
        var scan = RuleIntentDetector.Scan(text);
        var skill = Assert.Single(scan.Skills);
        Assert.Equal(slug, skill.Slug);
        Assert.Empty(scan.Rules);
        Assert.Empty(scan.Routines);
    }

    // ---- Capture, dedup, undo ------------------------------------------------------------------------------------

    [Fact]
    public async Task Captures_english_and_portuguese_rules_into_the_soul()
    {
        var result = await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA,
            "Nice work. From now on, always run the tests before pushing. Quando abrir um PR, adicione o link da issue.");

        Assert.True(result.HasCaptures);
        Assert.Equal(["Always run the tests before pushing.", "Adicione o link da issue."], result.CapturedRules.Select(r => r.RuleText));
        Assert.All(result.CapturedRules, r => Assert.Equal(BotRuleSource.AutoCaptured, r.Source));
        Assert.All(result.CapturedRules, r => Assert.True(r.Enabled));

        var soul = await _service.GetSoulAsync(OwnerA, PrjA);
        Assert.Equal(2, soul.Rules.Count);
        Assert.Contains("## Learned Rules", soul.InstructionsMarkdown);
        Assert.Contains("- Always run the tests before pushing.", soul.InstructionsMarkdown);
        Assert.Contains("- **Quando abrir um pr:** Adicione o link da issue.", soul.InstructionsMarkdown);
        Assert.StartsWith("# Instructions", soul.InstructionsMarkdown);
        Assert.Contains(_broker.Events, e => e.EventName == BotIntelligenceService.UpdatedEventName && e.PayloadJson.Contains("\"captured\""));
    }

    [Fact]
    public async Task Deduplicates_rules_case_and_phrasing_insensitively()
    {
        var first = await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "Always use pnpm.");
        var rule = Assert.Single(first.CapturedRules);

        Assert.False((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "ALWAYS use PNPM!!")).HasCaptures);
        Assert.False((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "from now on, use pnpm")).HasCaptures);
        Assert.False((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "Sempre use pnpm")).HasCaptures);
        var manual = await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("always use pnpm", "always"));
        Assert.Equal(rule.RuleId, manual.RuleId);

        // A distinct rule is still captured, and the same rule in another project is independent.
        Assert.Single((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "Never use npm.")).CapturedRules);
        Assert.Single((await _service.InspectAndCaptureFromMessageAsync(OwnerB, PrjB, "Always use pnpm.")).CapturedRules);
        Assert.Equal(2, (await _service.GetSoulAsync(OwnerA, PrjA)).Rules.Count);
    }

    [Fact]
    public async Task Undo_deletes_the_rule_and_its_learned_section()
    {
        var captured = Assert.Single((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "Never push on Fridays.")).CapturedRules);
        Assert.Contains("Never push on Fridays.", (await _service.GetSoulAsync(OwnerA, PrjA)).InstructionsMarkdown);

        Assert.True(await _service.DeleteRuleAsync(OwnerA, PrjA, captured.RuleId));
        Assert.False(await _service.DeleteRuleAsync(OwnerA, PrjA, captured.RuleId));

        var soul = await _service.GetSoulAsync(OwnerA, PrjA);
        Assert.Empty(soul.Rules);
        Assert.DoesNotContain(LiveBotSoulStore.LearnedRulesStart, soul.InstructionsMarkdown);
        Assert.DoesNotContain("Never push on Fridays.", soul.InstructionsMarkdown);

        // Saying it again explicitly brings it back.
        Assert.Single((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "never push on fridays")).CapturedRules);
    }

    [Fact]
    public async Task Rules_can_be_pinned_and_disabled()
    {
        var a = await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Prefer small PRs."));
        var b = await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Never skip CI.", "never"));
        Assert.Equal(BotRuleSource.Manual, a.Source);

        var pinned = await _service.SetRuleStateAsync(OwnerA, PrjA, b.RuleId, pinned: true, enabled: null);
        Assert.True(pinned!.Pinned);
        await _service.SetRuleStateAsync(OwnerA, PrjA, a.RuleId, pinned: null, enabled: false);

        var soul = await _service.GetSoulAsync(OwnerA, PrjA);
        Assert.Equal(b.RuleId, soul.Rules[0].RuleId);
        Assert.Contains("- [pinned] Never skip CI.", soul.InstructionsMarkdown);
        Assert.DoesNotContain("Prefer small PRs.", soul.InstructionsMarkdown);
        Assert.Null(await _service.SetRuleStateAsync(OwnerA, PrjA, "rule-missing", true, null));
    }

    // ---- Soul markdown -------------------------------------------------------------------------------------------

    [Fact]
    public async Task Soul_has_editable_defaults_and_keeps_the_learned_block_in_sync()
    {
        var initial = await _service.GetSoulAsync(OwnerA, PrjA);
        Assert.StartsWith("# Soul", initial.SoulMarkdown);
        Assert.Contains("## Identity", initial.SoulMarkdown);
        Assert.StartsWith("# Instructions", initial.InstructionsMarkdown);
        Assert.Equal(1, initial.Revision);
        Assert.Equal(initial.Revision, (await _service.GetSoulAsync(OwnerA, PrjA)).Revision);

        await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Always write ADRs for new services.", "always"));
        var edited = await _service.UpdateSoulAsync(OwnerA, PrjA, new UpdateBotSoulRequest(
            SoulMarkdown: "# Soul\r\n\r\nYou are terse.",
            InstructionsMarkdown: "# Instructions\n\n- Use Clean Architecture.\n\n<!-- noe:learned-rules:start -->\nstale edits\n<!-- noe:learned-rules:end -->\n"));

        Assert.Equal("# Soul\n\nYou are terse.\n", edited.SoulMarkdown);
        Assert.StartsWith("# Instructions\n\n- Use Clean Architecture.\n\n<!-- noe:learned-rules:start -->", edited.InstructionsMarkdown);
        Assert.DoesNotContain("stale edits", edited.InstructionsMarkdown);
        Assert.Contains("- Always write ADRs for new services.", edited.InstructionsMarkdown);
        Assert.True(edited.Revision > initial.Revision);

        var soulOnly = await _service.UpdateSoulAsync(OwnerA, PrjA, new UpdateBotSoulRequest(SoulMarkdown: "# Soul\n\nWarm and direct."));
        Assert.Equal(edited.InstructionsMarkdown, soulOnly.InstructionsMarkdown);

        var denied = await Assert.ThrowsAsync<BotIntelligenceException>(() =>
            _service.UpdateSoulAsync(ReaderA, PrjA, new UpdateBotSoulRequest("# hacked")));
        Assert.Equal(403, denied.Status);
        Assert.False((await _service.InspectAndCaptureFromMessageAsync(ReaderA, PrjA, "Always use tabs.")).HasCaptures);
        var tooLarge = await Assert.ThrowsAsync<BotIntelligenceException>(() =>
            _service.UpdateSoulAsync(OwnerA, PrjA, new UpdateBotSoulRequest(new string('x', LiveBotSoulStore.MaxMarkdownChars + 1))));
        Assert.Equal(413, tooLarge.Status);
    }

    // ---- Cron ----------------------------------------------------------------------------------------------------

    [Theory]
    [InlineData("*/15 * * * *", "2026-12-18T10:07:00Z", "2026-12-18T10:15:00Z")]
    [InlineData("*/15 * * * *", "2026-12-18T10:15:00Z", "2026-12-18T10:30:00Z")]
    [InlineData("0 9 * * 1-5", "2026-12-18T10:00:00Z", "2026-12-21T09:00:00Z")]
    [InlineData("30 2 1,15 * *", "2026-12-01T03:00:00Z", "2026-12-15T02:30:00Z")]
    [InlineData("0 0 * * 7", "2026-12-18T10:00:00Z", "2026-12-20T00:00:00Z")]
    [InlineData("0 0 * * sun", "2026-12-18T10:00:00Z", "2026-12-20T00:00:00Z")]
    [InlineData("0 12 1 jan *", "2026-12-18T10:00:00Z", "2027-01-01T12:00:00Z")]
    [InlineData("0 0 13 * 5", "2026-12-18T10:00:00Z", "2026-12-25T00:00:00Z")]
    [InlineData("5-10/5 8-9 * * *", "2026-12-18T08:06:00Z", "2026-12-18T08:10:00Z")]
    [InlineData("@hourly", "2026-12-18T10:59:59Z", "2026-12-18T11:00:00Z")]
    [InlineData("0 0 29 2 *", "2026-12-18T10:00:00Z", "2028-02-29T00:00:00Z")]
    public void Cron_computes_next_occurrence(string expression, string after, string expected)
    {
        var cron = CronSchedule.Parse(expression);
        var next = cron.GetNextOccurrence(DateTimeOffset.Parse(after, System.Globalization.CultureInfo.InvariantCulture));
        Assert.Equal(DateTimeOffset.Parse(expected, System.Globalization.CultureInfo.InvariantCulture), next);
        Assert.True(cron.Matches(next!.Value));
    }

    [Theory]
    [InlineData("60 * * * *")]
    [InlineData("* * *")]
    [InlineData("*/0 * * * *")]
    [InlineData("5-1 * * * *")]
    [InlineData("* * 0 * *")]
    [InlineData("* 24 * * *")]
    [InlineData("abc")]
    [InlineData("")]
    [InlineData("1,,2 * * * *")]
    public void Cron_rejects_invalid_expressions(string expression) =>
        Assert.False(CronSchedule.TryParse(expression, out _));

    [Fact]
    public void Cron_with_impossible_date_has_no_occurrence() =>
        Assert.Null(CronSchedule.Parse("0 0 30 2 *").GetNextOccurrence(T0));

    // ---- Routines ------------------------------------------------------------------------------------------------

    [Fact]
    public async Task Builtin_auto_learn_routine_is_seeded_once_and_stays_deleted()
    {
        var routines = await _service.ListRoutinesAsync(OwnerA, PrjA);
        var builtin = Assert.Single(routines);
        Assert.Equal(LiveRoutineStore.AutoLearnName, builtin.Name);
        Assert.Equal(RoutineTriggerKind.OnWorkerComplete, builtin.TriggerKind);
        Assert.True(builtin.AutoLearnSkills);
        Assert.True(builtin.Enabled);
        Assert.Single(await _service.ListRoutinesAsync(OwnerA, PrjA));

        Assert.True(await _service.DeleteRoutineAsync(OwnerA, PrjA, builtin.RoutineId));
        Assert.Empty(await _service.ListRoutinesAsync(OwnerA, PrjA));
        Assert.False(await _service.DeleteRoutineAsync(OwnerA, PrjA, builtin.RoutineId));
    }

    [Fact]
    public async Task Routine_crud_validates_schedules()
    {
        var invalid = await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.SaveRoutineAsync(OwnerA, PrjA,
            new CreateRoutineRequest("Bad", "", RoutineTriggerKind.Cron, "61 * * * *", "x")));
        Assert.Equal("invalid_schedule", invalid.Code);

        var created = await _service.SaveRoutineAsync(OwnerA, PrjA,
            new CreateRoutineRequest("Nightly audit", "Audit deps", RoutineTriggerKind.Cron, "0 2 * * *", "Run the dependency audit.", AutoLearnSkills: false));
        Assert.Equal(1, created.Revision);
        var updated = await _service.SaveRoutineAsync(OwnerA, PrjA,
            created.ToRequest() with { ScheduleExpression = "@daily", Enabled = false }, created.RoutineId);
        Assert.Equal("0 0 * * *", updated.ScheduleExpression);
        Assert.False(updated.Enabled);
        Assert.Equal(2, updated.Revision);

        var idle = await _service.SaveRoutineAsync(OwnerA, PrjA, new CreateRoutineRequest("Tidy", "", RoutineTriggerKind.Idle, null, "Tidy up."));
        Assert.Equal("30", idle.ScheduleExpression);

        var missing = await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.SaveRoutineAsync(OwnerA, PrjA, created.ToRequest(), "rtn-missing"));
        Assert.Equal(404, missing.Status);
        Assert.True(await _service.DeleteRoutineAsync(OwnerA, PrjA, created.RoutineId));
        Assert.Equal(2, (await _service.ListRoutinesAsync(OwnerA, PrjA)).Count); // builtin + idle
    }

    [Fact]
    public async Task Runner_fires_due_cron_routines_once_per_slot()
    {
        var routine = await _service.SaveRoutineAsync(OwnerA, PrjA,
            new CreateRoutineRequest("Queue check", "", RoutineTriggerKind.Cron, "*/5 * * * *", "Check the deploy queue.", AutoLearnSkills: false));
        await _service.SaveRoutineAsync(OwnerA, PrjA,
            new CreateRoutineRequest("Disabled", "", RoutineTriggerKind.Cron, "* * * * *", "Never runs.", AutoLearnSkills: false, Enabled: false));
        var runner = new BotRoutineRunnerService(_service, _clock);

        Assert.Empty(await runner.RunDueAsync(T0.AddMinutes(1)));          // 10:03
        var ran = Assert.Single(await runner.RunDueAsync(T0.AddMinutes(3))); // 10:05
        Assert.Equal(routine.RoutineId, ran.RoutineId);
        Assert.NotNull(ran.LastRunAt);
        Assert.Contains("no routine executor", ran.LastOutcome);
        Assert.Empty(await runner.RunDueAsync(T0.AddMinutes(3).AddSeconds(30)));
        Assert.Single(await runner.RunDueAsync(T0.AddMinutes(8)));            // 10:10
        Assert.Empty(await runner.RunDueAsync(T0.AddMinutes(9)));

        // Downtime: missed slots are not backfilled, one catch-up run only.
        Assert.Single(await runner.RunDueAsync(T0.AddHours(3)));
        Assert.Empty(await runner.RunDueAsync(T0.AddHours(3).AddMinutes(1)));
    }

    [Fact]
    public async Task Runner_fires_idle_routines_once_per_quiet_period()
    {
        await _service.SaveRoutineAsync(OwnerA, PrjA,
            new CreateRoutineRequest("Idle tidy", "", RoutineTriggerKind.Idle, "10", "Summarize the day.", AutoLearnSkills: false));
        var runner = new BotRoutineRunnerService(_service, _clock);
        Assert.Empty(await runner.RunDueAsync(T0.AddHours(1))); // no activity yet

        AddUserMessage("Please look at the failing build", T0.AddMinutes(1));
        Assert.Empty(await runner.RunDueAsync(T0.AddMinutes(5)));
        Assert.Single(await runner.RunDueAsync(T0.AddMinutes(12)));
        Assert.Empty(await runner.RunDueAsync(T0.AddMinutes(30)));

        AddUserMessage("Another request", T0.AddMinutes(40));
        Assert.Single(await runner.RunDueAsync(T0.AddMinutes(55)));
    }

    [Fact]
    public async Task Running_auto_learn_routine_writes_skill_md_files()
    {
        AddUserMessage("Generate the release notes for v1.2", T0.AddMinutes(-30));
        AddUserMessage("Please update release notes with the auth fix", T0.AddMinutes(-20));
        AddUserMessage("Can you draft release notes for the mobile app?", T0.AddMinutes(-10));
        AddUserMessage("Always use conventional commits.", T0.AddMinutes(-9));
        AddUserMessage("Reminder: always use conventional commits", T0.AddMinutes(-8));
        await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Never push to main.", "never"));
        var builtin = Assert.Single(await _service.ListRoutinesAsync(OwnerA, PrjA));
        _broker.Events.Clear();

        var ran = await _service.RunRoutineNowAsync(OwnerA, PrjA, builtin.RoutineId);

        Assert.NotNull(ran);
        Assert.Equal("Learned 2 skill(s): project-conventions, workflow-release-notes.", ran.LastOutcome);
        Assert.Equal(T0, ran.LastRunAt);
        var skills = await _service.ListSkillsAsync(OwnerA, PrjA);
        Assert.Equal(["project-conventions", "workflow-release-notes"], skills.Select(s => s.Slug));
        Assert.All(skills, s =>
        {
            Assert.True(s.AutoLearned);
            Assert.Equal(builtin.RoutineId, s.SourceRoutineId);
            Assert.StartsWith("---\nname: " + s.Slug + "\ndescription: \"", s.ContentMarkdown);
            var (name, description) = LiveLearnedSkillStore.ReadFrontmatter(s.ContentMarkdown);
            Assert.Equal(s.Slug, name);
            Assert.Equal(s.Description, description);
        });
        var conventions = skills[0].ContentMarkdown;
        Assert.Contains("## Never\n\n- Never push to main.", conventions);
        Assert.Contains("- Always use conventional commits.", conventions); // restated twice → RoutineLearned rule
        Assert.Contains((await _service.GetSoulAsync(OwnerA, PrjA)).Rules, r => r.Source == BotRuleSource.RoutineLearned);
        var workflow = skills[1].ContentMarkdown;
        Assert.Contains("# Workflow: release notes", workflow);
        Assert.Contains("- \"Please update release notes with the auth fix\"", workflow);
        var evt = Assert.Single(_broker.Events, e => e.PayloadJson.Contains("\"routine.run\""));
        Assert.Equal(BotIntelligenceService.UpdatedEventName, evt.EventName);
        Assert.Equal(WsA, evt.WorkspaceId);
        Assert.Contains("workflow-release-notes", evt.PayloadJson);

        // Idempotent: nothing new to learn on a second run.
        var again = await _service.RunRoutineNowAsync(OwnerA, PrjA, builtin.RoutineId);
        Assert.Equal("No new patterns to learn.", again!.LastOutcome);
        Assert.Equal(skills.Select(s => s.Revision), (await _service.ListSkillsAsync(OwnerA, PrjA)).Select(s => s.Revision));

        // Worker outcomes become lessons via the OnWorkerComplete trigger.
        var triggered = await _service.NotifyWorkerCompletedAsync(WsA, PrjA, "Fixed the flaky login test by awaiting the DB migration.");
        Assert.Single(triggered);
        var lessons = (await _service.ListSkillsAsync(OwnerA, PrjA)).Single(s => s.Slug == BotIntelligenceService.WorkerLessonsSkillSlug);
        Assert.Contains("- Fixed the flaky login test by awaiting the DB migration.", lessons.ContentMarkdown);
        Assert.Null(await _service.RunRoutineNowAsync(OwnerA, PrjA, "rtn-missing"));
    }

    [Fact]
    public async Task Auto_learning_never_overwrites_a_person_owned_skill()
    {
        await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Always pair on migrations.", "always"));
        var mine = await _service.SaveSkillAsync(OwnerA, PrjA, new SaveLearnedSkillRequest(
            "Project-Conventions", "My conventions", "Hand written.", "# Mine\n\nDo it my way."));
        Assert.Equal("project-conventions", mine.Slug);
        Assert.False(mine.AutoLearned);
        Assert.StartsWith("---\nname: project-conventions\ndescription: \"Hand written.\"\n---\n\n# Mine", mine.ContentMarkdown);

        var builtin = Assert.Single(await _service.ListRoutinesAsync(OwnerA, PrjA));
        await _service.RunRoutineNowAsync(OwnerA, PrjA, builtin.RoutineId);
        var after = Assert.Single(await _service.ListSkillsAsync(OwnerA, PrjA));
        Assert.Equal(mine.ContentMarkdown, after.ContentMarkdown);
        Assert.Equal(mine.Revision, after.Revision);

        Assert.True(await _service.DeleteSkillAsync(OwnerA, PrjA, mine.SkillId));
        Assert.False(await _service.DeleteSkillAsync(OwnerA, PrjA, mine.SkillId));
    }

    [Fact]
    public async Task Capture_creates_routines_and_skill_drafts()
    {
        var result = await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA,
            "Create a routine to summarize open PRs every morning at 8am. Every day, run the dependency audit. Learn a skill for deploying to staging. Always tag releases.");

        Assert.Single(result.CapturedRules);
        Assert.Equal(2, result.CreatedRoutines.Count);
        var explicitRoutine = result.CreatedRoutines[0];
        Assert.Equal(RoutineTriggerKind.Cron, explicitRoutine.TriggerKind);
        Assert.Equal("0 8 * * *", explicitRoutine.ScheduleExpression);
        Assert.True(explicitRoutine.Enabled);
        Assert.False(result.CreatedRoutines[1].Enabled); // implicit schedule phrasing → disabled draft
        var skill = Assert.Single(result.CreatedSkills);
        Assert.Equal("deploying-staging", skill.Slug);
        Assert.StartsWith("---\nname: deploying-staging\n", skill.ContentMarkdown);
        Assert.Contains("## Procedure", skill.ContentMarkdown);

        var repeat = await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA,
            "Create a routine to summarize open PRs every morning at 8am. Learn a skill for deploying to staging.");
        Assert.False(repeat.HasCaptures);
    }

    // ---- Prompt context ------------------------------------------------------------------------------------------

    [Fact]
    public async Task Prompt_context_combines_soul_instructions_rules_and_skills_within_budget()
    {
        await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Use pnpm.", "always"));
        await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Never print secrets.", "never", Pinned: true));
        var off = await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest("Use tabs."));
        await _service.SetRuleStateAsync(OwnerA, PrjA, off.RuleId, null, enabled: false);
        await _service.SaveSkillAsync(OwnerA, PrjA, new SaveLearnedSkillRequest("deploy", "Deploy", "Use when deploying to staging.", "Steps"));
        await _service.SaveSkillAsync(OwnerA, PrjA, new SaveLearnedSkillRequest("old", "Old", "Retired.", "Steps", Enabled: false));

        string context = await _service.BuildPromptContextAsync(OwnerA, PrjA);

        Assert.StartsWith("<project_bot_context project=\"prj-alpha\"", context);
        Assert.Contains("<soul>\n# Soul", context);
        Assert.Contains("<instructions>\n# Instructions", context);
        Assert.DoesNotContain(LiveBotSoulStore.LearnedRulesStart, context);
        int pinned = context.IndexOf("- [pinned] Never print secrets.", StringComparison.Ordinal);
        int normal = context.IndexOf("- Use pnpm.", StringComparison.Ordinal);
        Assert.True(pinned > 0 && normal > pinned, context);
        Assert.DoesNotContain("Use tabs.", context);
        Assert.Contains("- `deploy`: Use when deploying to staging.", context);
        Assert.DoesNotContain("`old`", context);
        Assert.EndsWith("</project_bot_context>\n", context);

        await _service.UpdateSoulAsync(OwnerA, PrjA, new UpdateBotSoulRequest(
            string.Join('\n', Enumerable.Repeat("- Be precise and keep answers grounded in the repository.", 900)),
            string.Join('\n', Enumerable.Repeat("- Never bypass the review gate for production changes.", 900))));
        for (int i = 0; i < 80; i++)
            await _service.AddRuleAsync(OwnerA, PrjA, new CreateBotRuleRequest($"Rule number {i} keeps the build reproducible and fast."));
        string bounded = _service.BuildPromptContext(WsA, PrjA);
        Assert.True(bounded.Length <= BotIntelligenceService.PromptContextMaxChars, bounded.Length.ToString(System.Globalization.CultureInfo.InvariantCulture));
        Assert.Contains("…(truncated)", bounded);
        Assert.Contains("more rule(s) in Bot Soul", bounded);
        Assert.EndsWith("</project_bot_context>\n", bounded);
    }

    // ---- Isolation -----------------------------------------------------------------------------------------------

    [Fact]
    public async Task Workspaces_and_projects_are_isolated()
    {
        var ruleA = Assert.Single((await _service.InspectAndCaptureFromMessageAsync(OwnerA, PrjA, "Always deploy with blue/green.")).CapturedRules);
        var skillA = await _service.SaveSkillAsync(OwnerA, PrjA, new SaveLearnedSkillRequest("secret-skill", "Secret", "Alpha only.", "Alpha"));

        var notFound = await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.GetSoulAsync(OwnerB, PrjA));
        Assert.Equal(404, notFound.Status);
        await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.ListSkillsAsync(OwnerB, PrjA));
        await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.ListRoutinesAsync(OwnerB, PrjA));
        await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.InspectAndCaptureFromMessageAsync(OwnerB, PrjA, "Always leak."));
        await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.BuildPromptContextAsync(OwnerB, PrjA));
        await Assert.ThrowsAsync<BotIntelligenceException>(() => _service.GetSoulAsync(OwnerA, new ProjectId("prj-missing")));

        Assert.False(await _service.DeleteRuleAsync(OwnerB, PrjB, ruleA.RuleId));
        Assert.False(await _service.DeleteSkillAsync(OwnerB, PrjB, skillA.SkillId));
        Assert.Empty((await _service.GetSoulAsync(OwnerB, PrjB)).Rules);
        Assert.Empty(await _service.ListSkillsAsync(OwnerB, PrjB));
        Assert.DoesNotContain("blue/green", await _service.BuildPromptContextAsync(OwnerB, PrjB));
        Assert.Single((await _service.GetSoulAsync(OwnerA, PrjA)).Rules);
    }

    // ---- HTTP endpoints ------------------------------------------------------------------------------------------

    [Fact]
    public async Task Http_endpoints_round_trip_with_workspace_scoping()
    {
        await using var app = await StartHostAsync();
        var client = app.GetTestClient();
        client.DefaultRequestHeaders.Add("X-Noe-Csrf", "1");

        var soul = await client.GetFromJsonAsync<JsonElement>("/api/projects/prj-alpha/soul");
        Assert.StartsWith("# Soul", soul.GetProperty("soulMarkdown").GetString());

        var capture = await client.PostAsJsonAsync("/api/projects/prj-alpha/soul/capture", new { text = "Sempre escreva testes. When will it finish?" });
        Assert.Equal(HttpStatusCode.OK, capture.StatusCode);
        var captured = await capture.Content.ReadFromJsonAsync<JsonElement>();
        var rule = Assert.Single(captured.GetProperty("capturedRules").EnumerateArray());
        Assert.Equal("AutoCaptured", rule.GetProperty("source").GetString());
        Assert.Equal("prj-alpha", rule.GetProperty("projectId").GetString());

        var undo = await client.DeleteAsync("/api/projects/prj-alpha/soul/rules/" + rule.GetProperty("ruleId").GetString());
        Assert.Equal(HttpStatusCode.NoContent, undo.StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.DeleteAsync("/api/projects/prj-alpha/soul/rules/rule-nope")).StatusCode);

        var put = await client.PutAsJsonAsync("/api/projects/prj-alpha/soul", new { soulMarkdown = "# Soul\n\nTerse." });
        Assert.Equal("# Soul\n\nTerse.\n", (await put.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("soulMarkdown").GetString());

        var created = await client.PostAsJsonAsync("/api/projects/prj-alpha/routines",
            new { name = "Audit", description = "", triggerKind = "Cron", scheduleExpression = "0 3 * * *", instructionMarkdown = "Audit.", autoLearnSkills = false });
        Assert.Equal(HttpStatusCode.Created, created.StatusCode);
        string routineId = (await created.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("routineId").GetString()!;
        var routines = await client.GetFromJsonAsync<JsonElement>("/api/projects/prj-alpha/routines");
        Assert.Equal(2, routines.GetArrayLength());
        var run = await client.PostAsync($"/api/projects/prj-alpha/routines/{routineId}/run", null);
        Assert.Equal(HttpStatusCode.OK, run.StatusCode);
        var bad = await client.PutAsJsonAsync($"/api/projects/prj-alpha/routines/{routineId}",
            new { name = "Audit", description = "", triggerKind = "Cron", scheduleExpression = "nope", instructionMarkdown = "Audit." });
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        Assert.Contains("invalid_schedule", await bad.Content.ReadAsStringAsync());

        var skill = await client.PostAsJsonAsync("/api/projects/prj-alpha/skills",
            new { slug = "deploy", name = "Deploy", description = "Use when deploying.", contentMarkdown = "# Deploy" });
        string skillId = (await skill.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("skillId").GetString()!;
        Assert.Equal(1, (await client.GetFromJsonAsync<JsonElement>("/api/projects/prj-alpha/skills")).GetArrayLength());
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync($"/api/projects/prj-alpha/skills/{skillId}")).StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await client.DeleteAsync($"/api/projects/prj-alpha/routines/{routineId}")).StatusCode);

        // Another workspace's project is invisible; bad JSON and missing auth are rejected.
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("/api/projects/prj-beta/soul")).StatusCode);
        var badJson = await client.PostAsync("/api/projects/prj-alpha/soul/rules", new StringContent("{", Encoding.UTF8, "application/json"));
        Assert.Equal(HttpStatusCode.BadRequest, badJson.StatusCode);
        var anonymous = new HttpRequestMessage(HttpMethod.Get, "/api/projects/prj-alpha/soul");
        anonymous.Headers.Add("X-Test-Anonymous", "1");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.SendAsync(anonymous)).StatusCode);
        var readOnly = new HttpRequestMessage(HttpMethod.Put, "/api/projects/prj-alpha/soul") { Content = JsonContent.Create(new { soulMarkdown = "x" }) };
        readOnly.Headers.Add("X-Test-Viewer", "1");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.SendAsync(readOnly)).StatusCode);
    }

    private static readonly object PrincipalKey = typeof(NoeHostGuards)
        .GetField("PrincipalKey", BindingFlags.NonPublic | BindingFlags.Static)!.GetValue(null)!;

    private async Task<WebApplication> StartHostAsync()
    {
        var builder = WebApplication.CreateBuilder();
        builder.WebHost.UseTestServer();
        builder.Logging.ClearProviders();
        builder.Services.AddRazorComponents();
        builder.Services.AddNoeWebCore(o => o.AllowAnonymousLocalViewer = false);
        builder.Services.AddNoeInMemoryEventStream();
        builder.Services.AddNoeWebStreaming();
        builder.Services.Configure<NoeWebStreamingOptions>(o => o.ResolveSurface = _ => NoeRequestSurface.Loopback);
        builder.Services.AddNoeLiveProjections(Database);
        builder.Services.AddSingleton<INoeBotIntelligenceService>(sp => BotIntelligenceService.Create(sp.GetRequiredService<SqliteLiveWorkspaceStore>()));
        var app = builder.Build();
        app.Use((context, next) =>
        {
            if (!context.Request.Headers.ContainsKey("X-Test-Anonymous"))
            {
                bool viewer = context.Request.Headers.ContainsKey("X-Test-Viewer");
                context.Items[PrincipalKey] = new Principal(PrincipalKind.User, new UserId("usr-a"),
                    viewer ? WorkspaceRole.Viewer : WorkspaceRole.Owner, new SessionId("ses-bot"), DateTimeOffset.UtcNow.AddMinutes(-1), WorkspaceId: WsA);
            }
            return next(context);
        });
        app.MapNoeBotIntelligenceEndpoints();
        await app.StartAsync();
        return app;
    }

    // ---- helpers -------------------------------------------------------------------------------------------------

    private int _seq;

    private void AddUserMessage(string markdown, DateTimeOffset at)
    {
        long ms = at.ToUnixTimeMilliseconds();
        Sql($"""
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES('msg-{++_seq}','thr-alpha','ws-alpha','user','usr-a','Ana',$text,'message','complete',{ms},{ms})
            """, markdown);
    }

    private void Sql(string sql, string? text = null)
    {
        using var connection = new SqliteConnection($"Data Source={Database};Pooling=False");
        connection.Open();
        using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        if (text is not null) cmd.Parameters.AddWithValue("$text", text);
        cmd.ExecuteNonQuery();
    }

    private sealed class ManualClock(DateTimeOffset now) : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = now;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private sealed class RecordingBroker : INoeRealtimeBroker
    {
        public List<NoeRealtimeEvent> Events { get; } = [];
        public long CurrentHeadSequence => Events.Count;

        public ValueTask PublishLocalAsync(NoeRealtimeEvent evt, CancellationToken ct = default)
        {
            Events.Add(evt);
            return ValueTask.CompletedTask;
        }

        public ValueTask<INoeRealtimeSubscription> SubscribeAsync(NoeRealtimeSubscriptionFilter filter, CancellationToken ct = default) =>
            throw new NotSupportedException();
    }
}

internal static class BotRoutineTestExtensions
{
    public static CreateRoutineRequest ToRequest(this BotRoutineSummary routine) =>
        new(routine.Name, routine.Description, routine.TriggerKind, routine.ScheduleExpression, routine.InstructionMarkdown,
            routine.AutoLearnSkills, routine.Enabled);
}
