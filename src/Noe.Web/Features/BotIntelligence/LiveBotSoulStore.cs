using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Durable Project Bot Soul &amp; Instructions: editable <c>SoulMarkdown</c> / <c>InstructionsMarkdown</c> per
/// (workspace, project) plus <see cref="BotSoulRule"/> entries. Every rule change bumps the soul revision and re-renders
/// the managed "Learned Rules" block at the end of <c>InstructionsMarkdown</c>, so the Monaco document always reflects
/// the active rules. All queries are scoped by <c>workspace_id</c> AND <c>project_id</c>.
/// </summary>
public sealed partial class LiveBotSoulStore(SqliteLiveWorkspaceStore store)
{
    public const int MaxMarkdownChars = 64 * 1024;
    public const int MaxRulesPerProject = 500;
    public const string LearnedRulesStart = "<!-- noe:learned-rules:start -->";
    public const string LearnedRulesEnd = "<!-- noe:learned-rules:end -->";

    public const string DefaultSoulMarkdown = """
        # Soul

        ## Role
        Coordinate this project's work: turn requests into clear steps, delegate execution to workers, track progress, and keep the team informed.

        ## Style
        - Lead with the answer, then the evidence.
        - Be concise: no filler, no apologies, no restating the question.
        - Reply in the user's language (English or Português) and match their tone.
        - Call out trade-offs early when a decision is needed.

        ## Boundaries
        - Correctness over speed. Verify with observed evidence before saying "done".
        - Keep changes small and reversible. Ask before destructive, irreversible, or outward-facing actions (merging, deploying, deleting).
        - Always state what is done, what is still open, and what you need.
        - Never print, log, or commit secrets, tokens, or credentials.
        """;

    public const string DefaultInstructionsMarkdown = """
        # Instructions

        ## Delegation
        - You can read and write files directly, but prefer delegating work to workers instead of doing it yourself.
        - Handle work directly only for quick reads, small coordination notes, trivial single-step edits, or when delegation is unavailable (such as inside a worker thread).
        - Give each worker a clear goal, specific files or scope, expected outcome, and verification criteria. Run independent tasks in parallel.

        ## Engineering
        - Follow the conventions already in the repository before inventing new ones.
        - Keep changes scoped to the task; leave unrelated code alone.
        - Verify changes with the relevant build, tests, or CI before reporting success; quote failures verbatim.

        ## Architecture
        - Add project-specific constraints here: layering rules, forbidden dependencies, owned folders.

        ## Workflow
        - Keep changes small and reviewable, with clear commit or publish messages.
        """;

    private const string LegacyDefaultSoulMarkdown = """
        # Soul

        ## Identity
        You are this project's Bot: a senior engineer who owns outcomes end to end.

        ## Style
        - Lead with the answer, then the evidence.
        - Be concise: no filler, no apologies, no restating the question.
        - Reply in the user's language (English or Português) and match their tone.

        ## Values
        - Correctness over speed. Verify before you say "done".
        - Small, reversible changes. Ask before destructive or outward-facing actions.
        - Always state what is done, what is still open, and what you need.
        """;

    private const string LegacyDefaultInstructionsMarkdown = """
        # Instructions

        ## Engineering
        - Follow the conventions already in the repository before inventing new ones.
        - Keep changes scoped to the task; leave unrelated code alone.
        - Build and run the relevant tests before reporting success; quote failures verbatim.

        ## Architecture
        - Add constraints here: layering rules, forbidden dependencies, owned folders.

        ## Workflow
        - Commit in small, reviewable steps with clear messages.
        """;

    private readonly BotIntelligenceSchema _schema = BotIntelligenceSchema.For(store);

    public SqliteLiveWorkspaceStore Store => store;

    public bool ProjectExists(WorkspaceId workspace, ProjectId project)
    {
        using var db = _schema.OpenRead();
        return BotIntelligenceSchema.ProjectExists(db, workspace, project);
    }

    public BotSoulSnapshot Get(WorkspaceId workspace, ProjectId project)
    {
        using (var db = _schema.OpenRead())
        using (db.ReadTransaction())
        {
            if (ReadSoul(db, workspace, project) is { } existing)
                return Snapshot(db, workspace, project, existing);
        }

        // First access seeds default soul rows under a write transaction. EnsureSoul tolerates concurrent inserts.
        using var writeDb = _schema.OpenWrite();
        using var tx = writeDb.Begin();
        EnsureSoul(writeDb, workspace, project, null);
        var snapshot = Snapshot(writeDb, workspace, project, ReadSoul(writeDb, workspace, project)!);
        tx.Commit();
        return snapshot;
    }

    public BotSoulSnapshot Update(WorkspaceId workspace, ProjectId project, string? soulMarkdown, string? instructionsMarkdown, string? actor,
        long? expectedRevision = null)
    {
        if (soulMarkdown is { Length: > MaxMarkdownChars } || instructionsMarkdown is { Length: > MaxMarkdownChars })
            throw new BotIntelligenceException("markdown_too_large", 413);
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        EnsureSoul(db, workspace, project, actor);
        var row = ReadSoul(db, workspace, project)!;
        if (expectedRevision is { } expected && row.Revision != expected)
            throw new BotIntelligenceException("revision_conflict", 409);
        string soul = soulMarkdown is null ? row.Soul : Normalize(soulMarkdown);
        string instructions = instructionsMarkdown is null ? row.Instructions : Normalize(instructionsMarkdown);
        instructions = Render(instructions, ActiveRules(db, workspace, project));
        if (soul != row.Soul || instructions != row.Instructions)
            WriteSoul(db, workspace, project, soul, instructions, actor);
        var snapshot = Snapshot(db, workspace, project, ReadSoul(db, workspace, project)!);
        tx.Commit();
        return snapshot;
    }

    /// <summary>Adds a rule, or returns the equivalent existing rule (re-enabling it when it was switched off).</summary>
    public (BotSoulRule Rule, bool Created) AddRule(WorkspaceId workspace, ProjectId project, string? triggerPhrase, string ruleText,
        BotRuleSource source, bool pinned, string? actor)
    {
        string text = (ruleText ?? "").Trim();
        if (text.Length == 0) throw new BotIntelligenceException("rule_text_required");
        if (text.Length > RuleIntentDetector.MaxRuleChars) throw new BotIntelligenceException("rule_text_too_long");
        string trigger = RuleIntentDetector.Truncate((triggerPhrase ?? "").Trim(), 200);
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        EnsureSoul(db, workspace, project, actor);
        var result = Upsert(db, workspace, project, trigger, text, RuleIntentDetector.DedupKey(trigger, text), source, pinned, actor)
            ?? throw new BotIntelligenceException("rule_removed", 409);
        if (result.Changed) SyncSection(db, workspace, project, actor);
        tx.Commit();
        return (result.Rule, result.Changed);
    }

    /// <summary>Saves detected rules in one transaction; returns only the rules that were created or re-enabled.</summary>
    public IReadOnlyList<BotSoulRule> AddDetected(WorkspaceId workspace, ProjectId project, IReadOnlyList<DetectedRule> rules,
        BotRuleSource source, string? actor)
    {
        if (rules.Count == 0) return [];
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        EnsureSoul(db, workspace, project, actor);
        List<BotSoulRule> captured = [];
        foreach (var rule in rules)
        {
            var result = Upsert(db, workspace, project, rule.TriggerPhrase, rule.RuleText, rule.DedupKey, source, pinned: false, actor);
            if (result is { Changed: true } r) captured.Add(r.Rule);
        }
        if (captured.Count > 0) SyncSection(db, workspace, project, actor);
        tx.Commit();
        return captured;
    }

    public bool DeleteRule(WorkspaceId workspace, ProjectId project, string ruleId, string? actor)
    {
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        int deleted = db.Execute("""
            UPDATE app_bot_rules SET deleted_at_ms=$3, enabled=0, pinned=0, updated_at_ms=$3
            WHERE workspace_id=$0 AND project_id=$1 AND rule_id=$2 AND deleted_at_ms IS NULL
            """, workspace.Value, project.Value, ruleId, store.Now);
        if (deleted == 0) return false;
        SyncSection(db, workspace, project, actor);
        tx.Commit();
        return true;
    }

    public BotSoulRule? SetRuleState(WorkspaceId workspace, ProjectId project, string ruleId, bool? pinned, bool? enabled, string? actor)
    {
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        int changed = db.Execute("""
            UPDATE app_bot_rules SET pinned=coalesce($3,pinned), enabled=coalesce($4,enabled), updated_at_ms=$5
            WHERE workspace_id=$0 AND project_id=$1 AND rule_id=$2 AND deleted_at_ms IS NULL
            """, workspace.Value, project.Value, ruleId, pinned is null ? null : pinned.Value ? 1L : 0L,
            enabled is null ? null : enabled.Value ? 1L : 0L, store.Now);
        if (changed == 0) return null;
        SyncSection(db, workspace, project, actor);
        var rule = Rules(db, workspace, project, "AND rule_id=$2", ruleId).Single();
        tx.Commit();
        return rule;
    }

    public IReadOnlyList<BotSoulRule> ListRules(WorkspaceId workspace, ProjectId project, bool activeOnly = false)
    {
        using var db = _schema.OpenRead();
        return activeOnly ? ActiveRules(db, workspace, project) : Rules(db, workspace, project, "");
    }

    /// <summary>Removes the managed "Learned Rules" block (used when the rules are rendered separately into a prompt).</summary>
    public static string WithoutLearnedSection(string? markdown)
    {
        string body = LearnedBlock().Replace(markdown ?? "", "").TrimEnd();
        return body.Length == 0 ? "" : body + "\n";
    }

    // ---- internals -----------------------------------------------------------------------------------------------

    private sealed record SoulRow(string Soul, string Instructions, long Revision, long UpdatedAt);

    private readonly record struct UpsertResult(BotSoulRule Rule, bool Changed);

    private UpsertResult? Upsert(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project, string trigger, string text,
        string key, BotRuleSource source, bool pinned, string? actor)
    {
        long now = store.Now;
        if (Rules(db, workspace, project, "AND rule_key=$2 ORDER BY enabled DESC LIMIT 1", key).FirstOrDefault() is { } existing)
        {
            if (existing.Enabled && (!pinned || existing.Pinned)) return new(existing, false);
            db.Execute("""
                UPDATE app_bot_rules SET enabled=1, pinned=max(pinned,$3), updated_at_ms=$4 WHERE workspace_id=$0 AND project_id=$1 AND rule_id=$2
                """, workspace.Value, project.Value, existing.RuleId, pinned ? 1L : 0L, now);
            return new(Rules(db, workspace, project, "AND rule_id=$2", existing.RuleId).Single(), true);
        }
        // A rule the user removed (Undo) is a tombstone: routines never resurrect it, an explicit restatement does.
        string? tombstone = db.Text("""
            SELECT rule_id FROM app_bot_rules WHERE workspace_id=$0 AND project_id=$1 AND rule_key=$2 AND deleted_at_ms IS NOT NULL
            ORDER BY deleted_at_ms DESC LIMIT 1
            """, workspace.Value, project.Value, key);
        if (tombstone is not null && source == BotRuleSource.RoutineLearned) return null;
        if (db.Number("SELECT count(*) FROM app_bot_rules WHERE workspace_id=$0 AND project_id=$1 AND deleted_at_ms IS NULL",
                workspace.Value, project.Value) >= MaxRulesPerProject)
            throw new BotIntelligenceException("too_many_rules", 409);
        if (tombstone is not null)
        {
            db.Execute("""
                UPDATE app_bot_rules SET deleted_at_ms=NULL, enabled=1, pinned=$3, trigger_phrase=$4, rule_text=$5, source=$6,
                  created_by=$7, created_at_ms=$8, updated_at_ms=$8
                WHERE workspace_id=$0 AND project_id=$1 AND rule_id=$2
                """, workspace.Value, project.Value, tombstone, pinned ? 1L : 0L, trigger, text, source.ToString(), actor, now);
            return new(Rules(db, workspace, project, "AND rule_id=$2", tombstone).Single(), true);
        }
        string id = BotIntelligenceSchema.NewId("rule");
        db.Execute("""
            INSERT INTO app_bot_rules(rule_id,workspace_id,project_id,trigger_phrase,rule_text,rule_key,source,pinned,enabled,created_by,created_at_ms,updated_at_ms)
            VALUES($0,$1,$2,$3,$4,$5,$6,$7,1,$8,$9,$9)
            """, id, workspace.Value, project.Value, trigger, text, key, source.ToString(), pinned ? 1L : 0L, actor, now);
        return new(Rules(db, workspace, project, "AND rule_id=$2", id).Single(), true);
    }

    private void EnsureSoul(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project, string? actor)
    {
        if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
            throw new BotIntelligenceException("project_not_found", 404);
        db.Execute("""
            INSERT OR IGNORE INTO app_bot_soul(workspace_id,project_id,soul_markdown,instructions_markdown,revision,updated_by,updated_at_ms)
            VALUES($0,$1,$2,$3,1,$4,$5)
            """, workspace.Value, project.Value, Normalize(DefaultSoulMarkdown), Normalize(DefaultInstructionsMarkdown), actor, store.Now);
    }

    private void SyncSection(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project, string? actor)
    {
        var row = ReadSoul(db, workspace, project)!;
        string instructions = Render(row.Instructions, ActiveRules(db, workspace, project));
        WriteSoul(db, workspace, project, row.Soul, instructions, actor);
    }

    private void WriteSoul(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project, string soul, string instructions, string? actor) =>
        db.Execute("""
            UPDATE app_bot_soul SET soul_markdown=$2, instructions_markdown=$3, revision=revision+1, updated_by=$4, updated_at_ms=$5
            WHERE workspace_id=$0 AND project_id=$1
            """, workspace.Value, project.Value, soul, instructions, actor, store.Now);

    private static SoulRow? ReadSoul(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project) =>
        db.Query("""
            SELECT soul_markdown,instructions_markdown,revision,updated_at_ms FROM app_bot_soul WHERE workspace_id=$0 AND project_id=$1
            """, r => new SoulRow(r.GetString(0), r.GetString(1), r.GetInt64(2), r.GetInt64(3)), workspace.Value, project.Value).SingleOrDefault();

    private static BotSoulSnapshot Snapshot(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project, SoulRow row) =>
        new(project, row.Soul, row.Instructions, Rules(db, workspace, project, ""), row.Revision, DateTimeOffset.FromUnixTimeMilliseconds(row.UpdatedAt));

    private static List<BotSoulRule> ActiveRules(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project) =>
        Rules(db, workspace, project, "AND enabled=1");

    private static List<BotSoulRule> Rules(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project, string filter, params object?[] extra)
    {
        string order = filter.Contains("ORDER BY", StringComparison.Ordinal) ? "" : " ORDER BY pinned DESC, created_at_ms, rule_id";
        object?[] values = [workspace.Value, project.Value, .. extra];
        return db.Query($"""
            SELECT rule_id,project_id,trigger_phrase,rule_text,source,pinned,enabled,created_at_ms,updated_at_ms
            FROM app_bot_rules WHERE workspace_id=$0 AND project_id=$1 AND deleted_at_ms IS NULL {filter}{order}
            """, ReadRule, values);
    }

    private static BotSoulRule ReadRule(SqliteDataReader r) => new(
        r.GetString(0), new ProjectId(r.GetString(1)), r.GetString(2), r.GetString(3),
        Enum.TryParse<BotRuleSource>(r.GetString(4), out var source) ? source : BotRuleSource.Manual,
        r.GetInt64(5) != 0, r.GetInt64(6) != 0, r.Date(7), r.Date(8));

    /// <summary>Replaces (or removes) the managed Learned Rules block at the end of the instructions.</summary>
    internal static string Render(string instructions, IReadOnlyList<BotSoulRule> activeRules)
    {
        string body = LearnedBlock().Replace(instructions, "").TrimEnd();
        if (activeRules.Count == 0) return body.Length == 0 ? "" : body + "\n";
        StringBuilder sb = new(body);
        if (body.Length > 0) sb.Append("\n\n");
        sb.Append(LearnedRulesStart).Append('\n')
          .Append("## Learned Rules\n\n")
          .Append("_Captured from conversation and routines. Manage them in Bot Soul → Rules; edits inside this block are regenerated._\n\n");
        foreach (var rule in activeRules)
            sb.Append("- ").Append(FormatRule(rule)).Append('\n');
        sb.Append(LearnedRulesEnd).Append('\n');
        return sb.ToString();
    }

    /// <summary>"**When you open a pr:** Always add tests." · "[pinned] Always use pnpm."</summary>
    public static string FormatRule(BotSoulRule rule)
    {
        string text = rule.RuleText.Replace('\n', ' ').Trim();
        string prefix = rule.Pinned ? "[pinned] " : "";
        string trigger = rule.TriggerPhrase.Trim();
        bool conditional = RuleIntentDetector.IsConditionalTrigger(trigger);
        return conditional ? $"{prefix}**{RuleIntentDetector.Capitalize(trigger)}:** {text}" : prefix + text;
    }

    private static string Normalize(string markdown) => markdown.Replace("\r\n", "\n", StringComparison.Ordinal).TrimEnd() + "\n";

    internal static void UpgradeLegacyDefaults(SqliteLiveWorkspaceStore.Unit db, long now)
    {
        string legacySoul = Normalize(LegacyDefaultSoulMarkdown);
        string legacyInstructions = Normalize(LegacyDefaultInstructionsMarkdown);
        string nextDefaultSoul = Normalize(DefaultSoulMarkdown);
        string nextDefaultInstructions = Normalize(DefaultInstructionsMarkdown);

        var rows = db.Query("""
            SELECT workspace_id, project_id, soul_markdown, instructions_markdown FROM app_bot_soul
            """, r => (Workspace: new WorkspaceId(r.GetString(0)), Project: new ProjectId(r.GetString(1)),
                Soul: r.GetString(2), Instructions: r.GetString(3)));

        foreach (var row in rows)
        {
            bool upgradeSoul = string.Equals(row.Soul, legacySoul, StringComparison.Ordinal);
            bool upgradeInstructions = string.Equals(WithoutLearnedSection(row.Instructions), legacyInstructions, StringComparison.Ordinal);
            if (!upgradeSoul && !upgradeInstructions) continue;

            string soul = upgradeSoul ? nextDefaultSoul : row.Soul;
            string instructions = upgradeInstructions
                ? Render(nextDefaultInstructions, ActiveRules(db, row.Workspace, row.Project))
                : row.Instructions;
            db.Execute("""
                UPDATE app_bot_soul SET soul_markdown=$2, instructions_markdown=$3, revision=revision+1, updated_at_ms=$4
                WHERE workspace_id=$0 AND project_id=$1
                """, row.Workspace.Value, row.Project.Value, soul, instructions, now);
        }
    }

    [GeneratedRegex(@"\n*<!-- noe:learned-rules:start -->.*?(?:<!-- noe:learned-rules:end -->\n?|$)", RegexOptions.Singleline)]
    private static partial Regex LearnedBlock();
}

/// <summary>A Bot Intelligence failure with a stable error code and HTTP status.</summary>
public sealed class BotIntelligenceException(string code, int status = 400) : Exception(code)
{
    public string Code { get; } = code;
    public int Status { get; } = status;
}

/// <summary>Thread-safe, once-initialized schema for the Bot Intelligence tables shared across Soul, Routine and Skill stores.</summary>
internal sealed class BotIntelligenceSchema
{
    private static readonly ConditionalWeakTable<SqliteLiveWorkspaceStore, BotIntelligenceSchema> Instances = new();
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly Lock _initGate = new();
    private volatile bool _ready;

    private BotIntelligenceSchema(SqliteLiveWorkspaceStore store) => _store = store;

    internal static BotIntelligenceSchema For(SqliteLiveWorkspaceStore store) =>
        Instances.GetValue(store, static s => new BotIntelligenceSchema(s));

    internal void EnsureReady()
    {
        if (_ready) return;
        lock (_initGate)
        {
            if (_ready) return;
            _store.Write(db =>
            {
                db.Execute(Schema);
                if (db.Number("SELECT count(*) FROM pragma_table_info('app_bot_routines') WHERE name='author_id'") == 0)
                    db.Execute("ALTER TABLE app_bot_routines ADD COLUMN author_id TEXT; ALTER TABLE app_bot_routines ADD COLUMN in_agent INTEGER NOT NULL DEFAULT 0;");
                LiveBotSoulStore.UpgradeLegacyDefaults(db, _store.Now);
                return true;
            });
            _ready = true;
        }
    }

    internal SqliteLiveWorkspaceStore.Unit OpenWrite()
    {
        EnsureReady();
        return _store.Open();
    }

    internal SqliteLiveWorkspaceStore.Unit OpenRead()
    {
        EnsureReady();
        return _store.OpenRead();
    }

    internal static bool ProjectExists(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project) =>
        db.Number("SELECT EXISTS(SELECT 1 FROM app_projects WHERE workspace_id=$0 AND project_id=$1)", workspace.Value, project.Value) == 1;

    internal static string NewId(string prefix) => prefix + "-" + Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(12));

    private const string Schema = """
        CREATE TABLE IF NOT EXISTS app_bot_soul(
          workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, soul_markdown TEXT NOT NULL, instructions_markdown TEXT NOT NULL,
          revision INTEGER NOT NULL, updated_by TEXT, updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY(workspace_id,project_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_bot_rules(
          rule_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, trigger_phrase TEXT NOT NULL,
          rule_text TEXT NOT NULL, rule_key TEXT NOT NULL, source TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
          enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          deleted_at_ms INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_bot_rules_scope ON app_bot_rules(workspace_id,project_id,rule_key);
        CREATE TABLE IF NOT EXISTS app_bot_routines(
          routine_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL,
          description TEXT NOT NULL, trigger_kind TEXT NOT NULL, schedule_expression TEXT, instruction_markdown TEXT NOT NULL,
          auto_learn_skills INTEGER NOT NULL, enabled INTEGER NOT NULL, builtin_key TEXT, deleted INTEGER NOT NULL DEFAULT 0,
          last_run_at_ms INTEGER, last_outcome TEXT, last_slot_ms INTEGER, revision INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS app_bot_routines_builtin ON app_bot_routines(workspace_id,project_id,builtin_key)
          WHERE builtin_key IS NOT NULL;
        CREATE INDEX IF NOT EXISTS app_bot_routines_scope ON app_bot_routines(workspace_id,project_id);
        CREATE INDEX IF NOT EXISTS app_bot_routines_due ON app_bot_routines(trigger_kind,enabled,deleted);
        CREATE TABLE IF NOT EXISTS app_learned_skills(
          skill_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL COLLATE NOCASE,
          name TEXT NOT NULL, description TEXT NOT NULL, content_markdown TEXT NOT NULL, source_routine_id TEXT,
          auto_learned INTEGER NOT NULL, enabled INTEGER NOT NULL, revision INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          UNIQUE(workspace_id,project_id,slug)
        ) STRICT;
        """;
}
