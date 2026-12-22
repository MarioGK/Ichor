using Noe.Primitives;

namespace Noe.Contracts.Ui;

public enum BotRuleSource
{
    AutoCaptured,
    Manual,
    RoutineLearned
}

public enum RoutineTriggerKind
{
    Manual,
    Cron,
    OnTurnComplete,
    OnWorkerComplete,
    Idle,
    Interval,
    Once
}

/// <summary>
/// A durable behavioral rule auto-captured from user phrasing ("when...", "always...", "never...",
/// "sempre...", "nunca...", "quando...") or added manually into a Project Bot's Soul &amp; Instructions.
/// </summary>
public sealed record BotSoulRule(
    string RuleId,
    ProjectId ProjectId,
    string TriggerPhrase,
    string RuleText,
    BotRuleSource Source,
    bool Pinned,
    bool Enabled,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public sealed record BotSoulSnapshot(
    ProjectId ProjectId,
    string SoulMarkdown,
    string InstructionsMarkdown,
    IReadOnlyList<BotSoulRule> Rules,
    long Revision,
    DateTimeOffset UpdatedAt);

public sealed record BotRoutineSummary(
    string RoutineId,
    ProjectId ProjectId,
    string Name,
    string Description,
    RoutineTriggerKind TriggerKind,
    string? ScheduleExpression,
    string InstructionMarkdown,
    bool AutoLearnSkills,
    bool Enabled,
    DateTimeOffset? LastRunAt,
    string? LastOutcome,
    long Revision,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt,
    bool Builtin = false,
    bool InAgent = false,
    DateTimeOffset? NextRunAt = null);

/// <param name="State">queued, running, done, failed or stopped.</param>
/// <param name="ThreadId">Where it ran: the bot's chat or an agent of its own.</param>
public sealed record BotRoutineRun(
    string RunId,
    string RoutineId,
    string Trigger,
    string State,
    DateTimeOffset CreatedAt,
    DateTimeOffset? FinishedAt,
    string? Outcome,
    ThreadId? ThreadId);

public sealed record LearnedSkillSummary(
    string SkillId,
    ProjectId ProjectId,
    string Slug,
    string Name,
    string Description,
    string ContentMarkdown,
    string? SourceRoutineId,
    bool AutoLearned,
    bool Enabled,
    long Revision,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public sealed record AutoCaptureResult(
    IReadOnlyList<BotSoulRule> CapturedRules,
    IReadOnlyList<LearnedSkillSummary> CreatedSkills)
{
    public static readonly AutoCaptureResult Empty = new([], []);
    public bool HasCaptures => CapturedRules.Count > 0 || CreatedSkills.Count > 0;
}

public sealed record UpdateBotSoulRequest(
    string? SoulMarkdown = null,
    string? InstructionsMarkdown = null);

public sealed record CreateBotRuleRequest(
    string RuleText,
    string? TriggerPhrase = null,
    BotRuleSource Source = BotRuleSource.Manual,
    bool Pinned = false);

public sealed record CreateRoutineRequest(
    string Name,
    string Description,
    RoutineTriggerKind TriggerKind,
    string? ScheduleExpression,
    string InstructionMarkdown,
    bool AutoLearnSkills = true,
    bool Enabled = true,
    bool InAgent = false);

public sealed record SaveLearnedSkillRequest(
    string Slug,
    string Name,
    string Description,
    string ContentMarkdown,
    string? SourceRoutineId = null,
    bool AutoLearned = false,
    bool Enabled = true);
