using Noe.Web.Blazor.State;
using Noe.Web.Blazor;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>What a routine run hands to an optional model-backed executor (Wave 2: the Bot chat dispatcher).</summary>
public sealed record BotRoutineExecution(
    WorkspaceId WorkspaceId,
    ProjectId ProjectId,
    BotRoutineSummary Routine,
    string Trigger,
    string PromptContext,
    string? OutcomeSummary);

/// <summary>Optional executor for a routine's free-form instruction. Without one, only auto-learning runs.</summary>
public interface IBotRoutineExecutor
{
    /// <returns>A short, viewer-safe outcome line, or null for none.</returns>
    Task<string?> ExecuteAsync(BotRoutineExecution execution, CancellationToken ct);
}

/// <summary>
/// <see cref="INoeBotIntelligenceService"/> over the live SQLite stores: Soul &amp; Instructions, EN + PT-BR rule
/// auto-capture, routines with deterministic skill learning, and the prompt context injected into every Bot turn and
/// spawned worker. Reads need membership of the viewer's workspace (the project must belong to it); writes also need
/// a non-<see cref="WorkspaceRole.Viewer"/> role. Changes publish <see cref="UpdatedEventName"/> when a broker exists.
/// </summary>
public sealed partial class BotIntelligenceService(
    LiveBotSoulStore soul,
    LiveRoutineStore routines,
    LiveLearnedSkillStore skills,
    TimeProvider? clock = null,
    INoeRealtimeBroker? broker = null,
    IBotRoutineExecutor? executor = null,
    ILogger<BotIntelligenceService>? logger = null) : INoeBotIntelligenceService
{
    public const string UpdatedEventName = "bot.intelligence.updated";
    public const int PromptContextMaxChars = 12_000;
    public const int MinPatternOccurrences = 3;
    public const int MaxPatternSkillsPerRun = 3;
    public const string ConventionsSkillSlug = "project-conventions";
    public const string WorkerLessonsSkillSlug = "worker-lessons";
    private const int MaxLessons = 20;

    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private readonly ILogger _logger = logger ?? NullLogger<BotIntelligenceService>.Instance;

    public static BotIntelligenceService Create(SqliteLiveWorkspaceStore store, INoeRealtimeBroker? broker = null,
        IBotRoutineExecutor? executor = null, TimeProvider? clock = null) =>
        new(new LiveBotSoulStore(store), new LiveRoutineStore(store), new LiveLearnedSkillStore(store), clock, broker, executor);

    public LiveBotSoulStore SoulStore => soul;
    public LiveRoutineStore RoutineStore => routines;
    public LiveLearnedSkillStore SkillStore => skills;

    // ---- Soul & rules --------------------------------------------------------------------------------------------

    public Task<BotSoulSnapshot> GetSoulAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Read(viewer);
        return Task.FromResult(soul.Get(viewer.WorkspaceId, projectId));
    }

    public Task<BotSoulSnapshot> UpdateSoulAsync(ViewerContext viewer, ProjectId projectId, UpdateBotSoulRequest request, CancellationToken ct = default) =>
        UpdateSoulAsync(viewer, projectId, request, expectedRevision: null, ct);

    internal async Task<BotSoulSnapshot> UpdateSoulAsync(ViewerContext viewer, ProjectId projectId, UpdateBotSoulRequest request,
        long? expectedRevision, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        var snapshot = soul.Update(viewer.WorkspaceId, projectId, request.SoulMarkdown, request.InstructionsMarkdown, viewer.UserId.Value, expectedRevision);
        await PublishAsync(viewer.WorkspaceId, projectId, "soul.updated", w => w.WriteNumber("revision", snapshot.Revision), ct);
        return snapshot;
    }

    public async Task<BotSoulRule> AddRuleAsync(ViewerContext viewer, ProjectId projectId, CreateBotRuleRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        string trigger = string.IsNullOrWhiteSpace(request.TriggerPhrase) ? "" : request.TriggerPhrase.Trim().ToLowerInvariant();
        var (rule, created) = soul.AddRule(viewer.WorkspaceId, projectId, trigger, request.RuleText, request.Source, request.Pinned, viewer.UserId.Value);
        if (created)
            await PublishAsync(viewer.WorkspaceId, projectId, "rule.added", w => w.WriteString("ruleId", rule.RuleId), ct);
        return rule;
    }

    public async Task<bool> DeleteRuleAsync(ViewerContext viewer, ProjectId projectId, string ruleId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        if (string.IsNullOrWhiteSpace(ruleId) || !soul.DeleteRule(viewer.WorkspaceId, projectId, ruleId, viewer.UserId.Value))
            return false;
        await PublishAsync(viewer.WorkspaceId, projectId, "rule.deleted", w => w.WriteString("ruleId", ruleId), ct);
        return true;
    }

    /// <summary>Pins/unpins or enables/disables a rule. Null when the rule does not exist in the project.</summary>
    public async Task<BotSoulRule?> SetRuleStateAsync(ViewerContext viewer, ProjectId projectId, string ruleId, bool? pinned, bool? enabled,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        var rule = soul.SetRuleState(viewer.WorkspaceId, projectId, ruleId, pinned, enabled, viewer.UserId.Value);
        if (rule is not null)
            await PublishAsync(viewer.WorkspaceId, projectId, "rule.updated", w => w.WriteString("ruleId", rule.RuleId), ct);
        return rule;
    }

    /// <summary>
    /// Scans a user message for standing rules, routine requests and skill requests (EN + PT-BR) and saves them.
    /// Returns only what is new, so the UI can show "Saved to Bot Soul" with Undo (<see cref="DeleteRuleAsync"/>).
    /// Read-only viewers capture nothing.
    /// </summary>
    public async Task<AutoCaptureResult> InspectAndCaptureFromMessageAsync(ViewerContext viewer, ProjectId projectId, string userText,
        CancellationToken ct = default, string? timeZoneId = null)
    {
        ct.ThrowIfCancellationRequested();
        Read(viewer);
        if (viewer.Role == WorkspaceRole.Viewer || string.IsNullOrWhiteSpace(userText))
            return AutoCaptureResult.Empty;
        var scan = RuleIntentDetector.Scan(userText);
        if (scan.IsEmpty)
            return AutoCaptureResult.Empty;

        WorkspaceId ws = viewer.WorkspaceId;
        var rules = soul.AddDetected(ws, projectId, scan.Rules, BotRuleSource.AutoCaptured, viewer.UserId.Value);

        List<BotRoutineSummary> createdRoutines = [];
        if (scan.Routines.Count > 0)
        {
            var existing = routines.List(ws, projectId);
            HashSet<string> existingKeys = new(StringComparer.Ordinal);
            foreach (var r in existing)
                existingKeys.Add(RuleIntentDetector.Fold(r.InstructionMarkdown));

            foreach (var detected in scan.Routines)
            {
                string key = RuleIntentDetector.Fold(detected.Instruction);
                if (existingKeys.Contains(key))
                    continue;
                bool learns = LearnIntent().IsMatch(detected.Instruction);
                string description = detected.Explicit ? "Captured from chat." : "Draft captured from chat; enable it to run.";
                // "Every day at 9" means 9 o'clock where the user is. The scheduler runs in UTC.
                string? schedule = detected.ScheduleExpression;
                if (detected.TriggerKind == RoutineTriggerKind.Cron && timeZoneId is not null &&
                    RoutineSchedule.Parse(schedule, BrowserTime.FromId(timeZoneId), DateTimeOffset.UtcNow, starter: true).ToCron() is { Length: > 0 } utc)
                    schedule = utc;
                var saved = routines.Save(ws, projectId, new CreateRoutineRequest(detected.Name, description, detected.TriggerKind,
                    schedule, detected.Instruction, AutoLearnSkills: learns, Enabled: detected.Explicit), routineId: null);
                if (saved is not null)
                {
                    existingKeys.Add(key);
                    createdRoutines.Add(saved);
                }
            }
        }

        List<LearnedSkillSummary> createdSkills = [];
        if (scan.Skills.Count > 0)
        {
            var activeRules = soul.ListRules(ws, projectId, activeOnly: true);
            foreach (var detected in scan.Skills)
            {
                if (skills.GetBySlug(ws, projectId, detected.Slug) is not null) continue;
                var (skill, changed) = skills.SaveLearned(ws, projectId, new SaveLearnedSkillRequest(detected.Slug, detected.Name,
                    detected.Description, DraftSkillBody(detected, activeRules)));
                if (changed && skill is not null) createdSkills.Add(skill);
            }
        }

        var result = new AutoCaptureResult(rules, createdSkills, createdRoutines);
        if (result.HasCaptures)
        {
            await PublishAsync(ws, projectId, "captured", w =>
            {
                w.WriteNumber("rules", rules.Count);
                w.WriteNumber("routines", createdRoutines.Count);
                w.WriteNumber("skills", createdSkills.Count);
            }, ct);
        }
        return result;
    }

    // ---- Routines ------------------------------------------------------------------------------------------------

    public Task<IReadOnlyList<BotRoutineSummary>> ListRoutinesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Read(viewer);
        return Task.FromResult(routines.List(viewer.WorkspaceId, projectId));
    }

    public async Task<BotRoutineSummary> SaveRoutineAsync(ViewerContext viewer, ProjectId projectId, CreateRoutineRequest request,
        string? routineId = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        if (routineId is null) routines.EnsureSeed(viewer.WorkspaceId, projectId);
        var saved = routines.Save(viewer.WorkspaceId, projectId, request, routineId)
            ?? throw new BotIntelligenceException("routine_not_found", 404);
        await PublishAsync(viewer.WorkspaceId, projectId, "routine.saved", w => w.WriteString("routineId", saved.RoutineId), ct);
        return saved;
    }

    public async Task<bool> DeleteRoutineAsync(ViewerContext viewer, ProjectId projectId, string routineId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        if (string.IsNullOrWhiteSpace(routineId) || !routines.Delete(viewer.WorkspaceId, projectId, routineId))
            return false;
        await PublishAsync(viewer.WorkspaceId, projectId, "routine.deleted", w => w.WriteString("routineId", routineId), ct);
        return true;
    }

    public async Task<BotRoutineSummary?> RunRoutineNowAsync(ViewerContext viewer, ProjectId projectId, string routineId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        routines.EnsureSeed(viewer.WorkspaceId, projectId);
        if (string.IsNullOrWhiteSpace(routineId) || routines.Get(viewer.WorkspaceId, projectId, routineId) is not { } routine)
            return null;
        return await ExecuteRoutineAsync(viewer.WorkspaceId, projectId, routine, "manual", null, ct);
    }

    /// <summary>Event hook (Wave 2: after each completed Bot turn) — runs enabled <see cref="RoutineTriggerKind.OnTurnComplete"/> routines.</summary>
    public Task<IReadOnlyList<BotRoutineSummary>> NotifyTurnCompletedAsync(WorkspaceId workspace, ProjectId projectId, CancellationToken ct = default) =>
        RunTriggeredRoutinesAsync(workspace, projectId, RoutineTriggerKind.OnTurnComplete, null, ct);

    /// <summary>Event hook (Wave 2: worker/mission completion) — runs enabled <see cref="RoutineTriggerKind.OnWorkerComplete"/> routines.</summary>
    public Task<IReadOnlyList<BotRoutineSummary>> NotifyWorkerCompletedAsync(WorkspaceId workspace, ProjectId projectId, string? outcomeSummary,
        CancellationToken ct = default) =>
        RunTriggeredRoutinesAsync(workspace, projectId, RoutineTriggerKind.OnWorkerComplete, outcomeSummary, ct);

    public async Task<IReadOnlyList<BotRoutineSummary>> RunTriggeredRoutinesAsync(WorkspaceId workspace, ProjectId projectId,
        RoutineTriggerKind kind, string? outcomeSummary, CancellationToken ct = default)
    {
        List<BotRoutineSummary> ran = [];
        foreach (var routine in routines.ListEnabled(workspace, projectId, kind))
        {
            ct.ThrowIfCancellationRequested();
            if (await ExecuteRoutineAsync(workspace, projectId, routine, kind.ToString(), outcomeSummary, ct) is { } done)
                ran.Add(done);
        }
        return ran;
    }

    /// <summary>
    /// Runs one routine: auto-learning (when enabled) distills rules, recurring request patterns and worker outcomes into
    /// SKILL.md skills; then the optional <see cref="IBotRoutineExecutor"/> runs the instruction. Records the outcome.
    /// </summary>
    public async Task<BotRoutineSummary?> ExecuteRoutineAsync(WorkspaceId workspace, ProjectId projectId, BotRoutineSummary routine,
        string trigger, string? outcomeSummary, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(routine);
        DateTimeOffset startedAt = _clock.GetUtcNow();
        List<LearnedSkillSummary> learned = [];
        List<string> parts = [];
        try
        {
            if (routine.AutoLearnSkills)
            {
                learned = LearnSkills(workspace, projectId, routine, outcomeSummary);
                parts.Add(learned.Count == 0
                    ? "No new patterns to learn."
                    : $"Learned {learned.Count} skill(s): {string.Join(", ", learned.Select(s => s.Slug))}.");
            }
            if (executor is not null)
            {
                string context = BuildPromptContext(workspace, projectId);
                string? result = await executor.ExecuteAsync(new BotRoutineExecution(workspace, projectId, routine, trigger, context, outcomeSummary), ct);
                if (!string.IsNullOrWhiteSpace(result)) parts.Add(result.Trim());
            }
            else if (!routine.AutoLearnSkills)
                parts.Add("Recorded; no routine executor is configured yet.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Bot routine {RoutineId} failed", routine.RoutineId);
            parts.Add("Failed: " + RuleIntentDetector.Truncate(ex is BotIntelligenceException b ? b.Code : ex.GetType().Name, 200));
        }

        string outcome = string.Join(' ', parts);
        var recorded = routines.RecordRun(workspace, projectId, routine.RoutineId, startedAt, outcome);
        await PublishAsync(workspace, projectId, "routine.run", w =>
        {
            w.WriteString("routineId", routine.RoutineId);
            w.WriteString("trigger", trigger);
            w.WriteString("outcome", outcome);
            w.WriteStartArray("skills");
            foreach (var skill in learned) w.WriteStringValue(skill.Slug);
            w.WriteEndArray();
        }, ct);
        return recorded;
    }

    // ---- Skills --------------------------------------------------------------------------------------------------

    public Task<IReadOnlyList<LearnedSkillSummary>> ListSkillsAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Read(viewer);
        return Task.FromResult(skills.List(viewer.WorkspaceId, projectId));
    }

    public async Task<LearnedSkillSummary> SaveSkillAsync(ViewerContext viewer, ProjectId projectId, SaveLearnedSkillRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        // Editors may echo the skill's old AutoLearned flag. Only SaveLearned can retain routine ownership.
        var saved = skills.Save(viewer.WorkspaceId, projectId, request);
        await PublishAsync(viewer.WorkspaceId, projectId, "skill.saved", w => w.WriteString("skillId", saved.SkillId), ct);
        return saved;
    }

    public async Task<bool> DeleteSkillAsync(ViewerContext viewer, ProjectId projectId, string skillId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Write(viewer);
        if (string.IsNullOrWhiteSpace(skillId) || !skills.Delete(viewer.WorkspaceId, projectId, skillId))
            return false;
        await PublishAsync(viewer.WorkspaceId, projectId, "skill.deleted", w => w.WriteString("skillId", skillId), ct);
        return true;
    }

    // ---- Prompt context ------------------------------------------------------------------------------------------

    public Task<string> BuildPromptContextAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Read(viewer);
        return Task.FromResult(BuildPromptContext(viewer.WorkspaceId, projectId));
    }

    /// <summary>How much of SOUL.md and INSTRUCTIONS.md every prompt carries; the rest is cut.</summary>
    public const int MaxSoulPromptChars = 3_000;
    public const int MaxInstructionsPromptChars = 4_000;

    /// <summary>
    /// System-prompt block (≤ <see cref="PromptContextMaxChars"/> chars, about 3k tokens): Soul, Instructions (without the
    /// managed rules block), pinned then active Learned Rules, and the enabled skills index. Server-side callers (worker
    /// spawn) use this overload directly; it does not check a viewer.
    /// </summary>
    public string BuildPromptContext(WorkspaceId workspace, ProjectId projectId)
    {
        var snapshot = soul.Get(workspace, projectId);
        var enabledSkills = skills.List(workspace, projectId, enabledOnly: true);
        var active = snapshot.Rules.Where(r => r.Enabled).OrderByDescending(r => r.Pinned).ThenBy(r => r.CreatedAt).ToList();

        StringBuilder sb = new();
        sb.Append("<project_bot_context project=\"").Append(projectId.Value).Append("\" revision=\"").Append(snapshot.Revision).Append("\">\n");
        AppendBlock(sb, "soul", Bound(snapshot.SoulMarkdown, MaxSoulPromptChars));
        AppendBlock(sb, "instructions", Bound(LiveBotSoulStore.WithoutLearnedSection(snapshot.InstructionsMarkdown), MaxInstructionsPromptChars));

        if (active.Count > 0)
        {
            StringBuilder rules = new("Follow these standing rules unless the user overrides one in the current turn. [pinned] rules win conflicts.\n");
            int shown = 0;
            foreach (var rule in active)
            {
                string line = "- " + LiveBotSoulStore.FormatRule(rule) + "\n";
                if (rules.Length + line.Length > 2_500) break;
                rules.Append(line);
                shown++;
            }
            if (shown < active.Count) rules.Append("- …and ").Append(active.Count - shown).Append(" more rule(s) in Bot Soul.\n");
            AppendBlock(sb, "learned_rules", rules.ToString());
        }

        if (enabledSkills.Count > 0)
        {
            StringBuilder index = new("Project skills. When a task matches a description, read that skill with the skills.read operation and follow it.\n");
            int shown = 0;
            foreach (var skill in enabledSkills)
            {
                string line = $"- `{skill.Slug}`: {RuleIntentDetector.Truncate(skill.Description.Replace('\n', ' '), 200)}\n";
                if (index.Length + line.Length > 2_000) break;
                index.Append(line);
                shown++;
            }
            if (shown < enabledSkills.Count) index.Append("- …and ").Append(enabledSkills.Count - shown).Append(" more skill(s).\n");
            AppendBlock(sb, "skills", index.ToString());
        }
        const string close = "</project_bot_context>\n";
        if (sb.Length + close.Length > PromptContextMaxChars)
            sb.Length = PromptContextMaxChars - close.Length - 2;
        sb.Append(close);
        return sb.ToString();
    }

    // ---- learning ------------------------------------------------------------------------------------------------

    private List<LearnedSkillSummary> LearnSkills(WorkspaceId workspace, ProjectId projectId, BotRoutineSummary routine, string? outcomeSummary)
    {
        List<LearnedSkillSummary> changed = [];
        void Save(string slug, string name, string description, string body)
        {
            var (skill, didChange) = skills.SaveLearned(workspace, projectId,
                new SaveLearnedSkillRequest(slug, name, description, body, routine.RoutineId, AutoLearned: true));
            if (didChange && skill is not null) changed.Add(skill);
        }

        var messages = routines.RecentUserMessages(workspace, projectId);

        // 1. Rules restated in several requests become RoutineLearned rules (never resurrecting an undone rule).
        Dictionary<string, (DetectedRule Rule, int Count)> ruleCounts = new(StringComparer.Ordinal);
        foreach (string message in messages)
        {
            foreach (var detected in RuleIntentDetector.DetectRules(message))
            {
                if (ruleCounts.TryGetValue(detected.DedupKey, out var entry))
                    ruleCounts[detected.DedupKey] = (entry.Rule, entry.Count + 1);
                else
                    ruleCounts[detected.DedupKey] = (detected, 1);
            }
        }
        List<DetectedRule> repeated = [];
        foreach (var (_, entry) in ruleCounts)
        {
            if (entry.Count >= 2)
                repeated.Add(entry.Rule);
        }
        if (repeated.Count > 0)
            soul.AddDetected(workspace, projectId, repeated, BotRuleSource.RoutineLearned, null);

        var snapshot = soul.Get(workspace, projectId);
        var active = snapshot.Rules.Where(r => r.Enabled).ToList();

        // 2. Project conventions: the active rules and instruction bullets as one always-applicable skill.
        if (active.Count > 0)
            Save(ConventionsSkillSlug, "Project Conventions",
                $"Use for any task in this project: its always/never rules, conditional rules and preferences ({active.Count} rule(s)).",
                ConventionsBody(active, snapshot.InstructionsMarkdown));

        // 3. Recurring request patterns (bigrams seen in at least MinPatternOccurrences distinct requests).
        var patterns = RecurringPatterns(messages);
        if (patterns.Count > 0)
        {
            var activeTokens = active
                .Select(static r => (Rule: r, Tokens: new HashSet<string>(
                    RuleIntentDetector.Fold(r.RuleText + " " + r.TriggerPhrase).Split(' ', StringSplitOptions.RemoveEmptyEntries),
                    StringComparer.Ordinal)))
                .ToArray();

            foreach (var (phrase, examples) in patterns)
            {
                string[] phraseTokens = phrase.Split(' ');
                var related = activeTokens
                    .Where(entry => phraseTokens.Any(entry.Tokens.Contains))
                    .Select(static entry => entry.Rule)
                    .ToList();
                Save("workflow-" + RuleIntentDetector.Slugify(phrase, 48), "Workflow: " + phrase,
                    $"Use when a request involves \"{phrase}\", a recurring task in this project.",
                    WorkflowBody(phrase, examples, related));
            }
        }

        // 4. Worker / mission lessons.
        if (!string.IsNullOrWhiteSpace(outcomeSummary))
        {
            string lesson = RuleIntentDetector.Truncate(RuleIntentDetector.CollapseWhitespace(outcomeSummary.Trim()), 240);
            string foldedLesson = RuleIntentDetector.Fold(lesson);
            List<string> lessons = [lesson];
            if (skills.GetBySlug(workspace, projectId, WorkerLessonsSkillSlug) is { } existing)
                lessons.AddRange(existing.ContentMarkdown.Split('\n')
                    .Where(l => l.StartsWith("- ", StringComparison.Ordinal))
                    .Select(l => l[2..].Trim())
                    .Where(l => RuleIntentDetector.Fold(l) != foldedLesson));
            Save(WorkerLessonsSkillSlug, "Worker Lessons",
                "Use before starting a worker or mission in this project: lessons from recent worker and mission outcomes.",
                "# Worker Lessons\n\nLessons from completed workers and missions in this project, newest first. Check them before starting similar work.\n\n## Lessons\n\n"
                + string.Concat(lessons.Take(MaxLessons).Select(l => "- " + l + "\n")));
        }
        return changed;
    }

    private static string ConventionsBody(IReadOnlyList<BotSoulRule> rules, string instructions)
    {
        List<string> always = [], never = [], when = [], prefer = [], other = [];
        foreach (var rule in rules.OrderByDescending(r => r.Pinned).ThenBy(r => r.CreatedAt))
        {
            string folded = RuleIntentDetector.Fold(rule.RuleText);
            string line = LiveBotSoulStore.FormatRule(rule);
            if (RuleIntentDetector.IsConditionalTrigger(rule.TriggerPhrase)) when.Add(line);
            else if (StartsWithAny(folded, "never", "nunca", "jamais", "dont", "do not", "nao")) never.Add(line);
            else if (StartsWithAny(folded, "always", "sempre")) always.Add(line);
            else if (StartsWithAny(folded, "prefer", "prefira")) prefer.Add(line);
            else other.Add(line);
        }
        StringBuilder sb = new("# Project Conventions\n\nDistilled from this project's Learned Rules and Instructions. Apply them on every task.\n");
        Section(sb, "Always", always);
        Section(sb, "Never", never);
        Section(sb, "Conditional rules", when);
        Section(sb, "Preferences", prefer);
        Section(sb, "Other rules", other);
        var bullets = LiveBotSoulStore.WithoutLearnedSection(instructions).Split('\n')
            .Select(l => l.Trim())
            .Where(l => l.StartsWith("- ", StringComparison.Ordinal))
            .Select(l => l[2..])
            .Take(12)
            .ToList();
        Section(sb, "Engineering instructions", bullets);
        return sb.ToString();
    }

    private static string WorkflowBody(string phrase, IReadOnlyList<string> examples, IReadOnlyList<BotSoulRule> related)
    {
        StringBuilder sb = new();
        sb.Append("# Workflow: ").Append(phrase).Append("\n\n")
          .Append("Recurring request pattern learned from ").Append(examples.Count).Append(" recent requests in this project.\n\n")
          .Append("## When to use\n\nRequests that mention \"").Append(phrase).Append("\".\n\n")
          .Append("## Observed requests\n\n");
        foreach (string example in examples.Take(5))
            sb.Append("- \"").Append(RuleIntentDetector.Truncate(RuleIntentDetector.CollapseWhitespace(example).Replace("\"", "'", StringComparison.Ordinal), 160)).Append("\"\n");
        sb.Append("\n## Procedure\n\n")
          .Append("1. Restate the goal and the inputs the request gives; ask only for what is missing.\n")
          .Append("2. Apply the related project rules below and the conventions already in the repository.\n")
          .Append("3. Reuse the approach that worked for the earlier requests; prefer existing scripts and commands.\n")
          .Append("4. Verify with the relevant build and tests, then report what changed, how it was verified, and what is open.\n");
        Section(sb, "Related rules", related.Select(LiveBotSoulStore.FormatRule).ToList(), "None yet.");
        return sb.ToString();
    }

    /// <summary>Content bigrams appearing in at least <see cref="MinPatternOccurrences"/> distinct requests, most frequent first.</summary>
    internal static List<(string Phrase, List<string> Examples)> RecurringPatterns(IReadOnlyList<string> messages)
    {
        Dictionary<string, List<string>> hits = new(StringComparer.Ordinal);
        foreach (string message in messages.Distinct(StringComparer.Ordinal))
        {
            string[] tokens = RuleIntentDetector.Fold(message).Split(' ', StringSplitOptions.RemoveEmptyEntries)
                .Where(t => t.Length >= 3 && !StopWords.Contains(t) && !t.All(char.IsDigit)).ToArray();
            HashSet<string> seen = new(StringComparer.Ordinal);
            for (int i = 0; i + 1 < tokens.Length; i++)
            {
                if (tokens[i] == tokens[i + 1]) continue;
                string bigram = tokens[i] + " " + tokens[i + 1];
                if (!seen.Add(bigram)) continue;
                if (!hits.TryGetValue(bigram, out var list)) hits[bigram] = list = [];
                list.Add(message);
            }
        }
        List<(string, List<string>)> picked = [];
        HashSet<string> used = new(StringComparer.Ordinal);
        foreach (var (phrase, examples) in hits.Where(h => h.Value.Count >= MinPatternOccurrences)
                     .OrderByDescending(h => h.Value.Count).ThenBy(h => h.Key, StringComparer.Ordinal).Select(h => (h.Key, h.Value)))
        {
            string[] words = phrase.Split(' ');
            if (words.Any(used.Contains)) continue;
            foreach (string w in words) used.Add(w);
            picked.Add((phrase, examples));
            if (picked.Count >= MaxPatternSkillsPerRun) break;
        }
        return picked;
    }

    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal)
    {
        // English
        "the", "and", "for", "with", "that", "this", "from", "you", "your", "are", "was", "were", "can", "could", "would", "should",
        "please", "pls", "will", "have", "has", "had", "not", "but", "all", "any", "our", "out", "into", "about", "what", "when",
        "where", "which", "who", "why", "how", "then", "than", "them", "they", "there", "here", "just", "also", "make", "sure",
        "need", "want", "let", "lets", "get", "got", "use", "using", "now", "new", "some", "more", "very", "its", "it's", "too",
        "does", "did", "doing", "done", "don", "dont", "yes", "okay", "thanks", "thank", "again", "every", "each", "always", "never",
        "after", "before", "over", "under", "only", "still", "same", "other", "one", "two", "time", "times", "today", "tomorrow",
        // Português
        "que", "para", "pra", "com", "uma", "por", "favor", "voce", "isso", "isto", "esse", "essa", "este", "esta", "como", "mais",
        "mas", "nao", "sim", "dos", "das", "nos", "nas", "tem", "ter", "ser", "estar", "vai", "vou", "faz", "fazer", "quando",
        "sempre", "nunca", "depois", "antes", "agora", "tambem", "aqui", "ali", "muito", "pouco", "todo", "toda", "todos", "todas",
        "obrigado", "obrigada", "valeu", "ok", "entao", "pode", "poderia", "preciso", "quero", "seu", "sua", "meu", "minha"
    };

    private static string DraftSkillBody(DetectedSkill detected, IReadOnlyList<BotSoulRule> rules)
    {
        HashSet<string> wordSet = RuleIntentDetector.Fold(detected.Name)
            .Split(' ', StringSplitOptions.RemoveEmptyEntries)
            .Where(w => w.Length >= 4 && !StopWords.Contains(w))
            .ToHashSet(StringComparer.Ordinal);
        List<string> related = [];
        if (wordSet.Count > 0)
        {
            foreach (var r in rules)
            {
                if (RuleIntentDetector.Fold(r.RuleText).Split(' ', StringSplitOptions.RemoveEmptyEntries).Any(wordSet.Contains))
                {
                    related.Add(LiveBotSoulStore.FormatRule(r));
                    if (related.Count >= 8) break;
                }
            }
        }
        bool pt = detected.Language == RuleIntentLanguage.Portuguese;
        StringBuilder sb = new();
        sb.Append("# ").Append(detected.Name).Append("\n\n")
          .Append(pt ? "## Quando usar\n\n" : "## When to use\n\n").Append(detected.Description).Append("\n\n")
          .Append(pt ? "## Procedimento\n\n" : "## Procedure\n\n")
          .Append(pt
              ? "1. Reformule o objetivo e confirme as entradas.\n2. Aplique as regras do projeto abaixo e as convenções do repositório.\n3. Execute em passos pequenos e verificáveis; rode o build e os testes relevantes.\n4. Informe o que mudou, como foi verificado e o que ficou em aberto.\n"
              : "1. Restate the goal and confirm the inputs.\n2. Apply the project rules below and the repository's conventions.\n3. Work in small, verifiable steps; run the relevant build and tests.\n4. Report what changed, how it was verified, and what is still open.\n");
        Section(sb, pt ? "Regras do projeto relacionadas" : "Related project rules", related, pt ? "Nenhuma ainda." : "None yet.");
        sb.Append(pt
            ? "\n_Rascunho capturado do chat. Edite à vontade; a rotina Auto-Learn refina skills aprendidas quando padrões se repetem._\n"
            : "\n_Draft captured from chat. Edit freely; the Auto-Learn routine refines learned skills as patterns repeat._\n");
        return sb.ToString();
    }

    // ---- helpers -------------------------------------------------------------------------------------------------

    private static void Section(StringBuilder sb, string title, IReadOnlyList<string> lines, string? empty = null)
    {
        if (lines.Count == 0 && empty is null) return;
        sb.Append("\n## ").Append(title).Append("\n\n");
        if (lines.Count == 0) sb.Append(empty).Append('\n');
        foreach (string line in lines) sb.Append("- ").Append(line).Append('\n');
    }

    private static bool StartsWithAny(string folded, params string[] prefixes) =>
        prefixes.Any(p => folded == p || folded.StartsWith(p + " ", StringComparison.Ordinal));

    private static void AppendBlock(StringBuilder sb, string tag, string content)
    {
        string body = content.Trim();
        if (body.Length == 0) return;
        sb.Append('<').Append(tag).Append(">\n").Append(body).Append("\n</").Append(tag).Append(">\n");
    }

    private static string Bound(string markdown, int max)
    {
        string text = (markdown ?? "").Trim();
        if (text.Length <= max) return text;
        int cut = text.LastIndexOf('\n', max - 20);
        return text[..(cut > max / 2 ? cut : max - 20)].TrimEnd() + "\n…(truncated)";
    }

    private static void Read(ViewerContext viewer)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        if (string.IsNullOrEmpty(viewer.WorkspaceId.Value) || string.IsNullOrEmpty(viewer.UserId.Value))
            throw new BotIntelligenceException("unauthenticated", 401);
    }

    private static void Write(ViewerContext viewer)
    {
        Read(viewer);
        if (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator))
            throw new BotIntelligenceException("forbidden", 403);
    }

    private async Task PublishAsync(WorkspaceId workspace, ProjectId projectId, string kind, Action<Utf8JsonWriter> write, CancellationToken ct)
    {
        if (broker is null) return;
        try
        {
            using MemoryStream buffer = new();
            using (Utf8JsonWriter w = new(buffer))
            {
                w.WriteStartObject();
                w.WriteString("kind", kind);
                w.WriteString("projectId", projectId.Value);
                write(w);
                w.WriteEndObject();
            }
            string payload = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
            // Sequence 0: the broker assigns the stream sequence when it fans the event out.
            await broker.PublishLocalAsync(new NoeRealtimeEvent(0, UpdatedEventName, workspace, projectId, null, payload, _clock.GetUtcNow()), ct);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "Publishing {Event} for project {ProjectId} failed", UpdatedEventName, projectId.Value);
        }
    }

    [GeneratedRegex(@"\b(?:learn|skill|skills|aprend\w*|habilidade\w*)\b", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LearnIntent();
}
