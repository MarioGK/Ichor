using System.Globalization;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>A routine together with its scope and scheduling cursor, for the background runner.</summary>
public sealed record ScheduledBotRoutine(WorkspaceId WorkspaceId, BotRoutineSummary Routine, long? LastSlotMs);

/// <summary>
/// Project Bot routines (<c>app_bot_routines</c>). Each project gets one built-in, idempotently seeded
/// "Auto-Learn Skills &amp; Rules" routine (<see cref="RoutineTriggerKind.OnWorkerComplete"/>, auto-learn, enabled);
/// deleting it only tombstones it so it is never re-seeded. <c>Cron</c> routines carry a 5-field UTC expression,
/// <c>Idle</c> routines carry the idle threshold in minutes (default 30).
/// </summary>
public sealed class LiveRoutineStore(SqliteLiveWorkspaceStore store)
{
    public const string AutoLearnBuiltinKey = "auto-learn";
    public const string AutoLearnName = "Auto-Learn Skills & Rules";
    public const int DefaultIdleMinutes = 30;
    public const int MaxRoutinesPerProject = 100;

    public const string AutoLearnInstruction = """
        Inspect the outcomes of completed workers and missions together with recent requests in this project.

        1. Find patterns that repeat across requests or outcomes (same task shape, same fixes, same commands).
        2. Synthesize each recurring pattern into a reusable `SKILL.md` skill, or refine the existing one.
        3. Keep the project conventions skill in sync with the active Learned Rules.
        4. Record short lessons from worker outcomes so future workers avoid repeated mistakes.
        """;

    private readonly BotIntelligenceSchema _schema = BotIntelligenceSchema.For(store);

    /// <summary>Lists live routines, seeding the built-in auto-learn routine on first access.</summary>
    public IReadOnlyList<BotRoutineSummary> List(WorkspaceId workspace, ProjectId project)
    {
        using (var db = _schema.OpenRead())
        using (db.ReadTransaction())
        {
            if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
                throw new BotIntelligenceException("project_not_found", 404);
            if (HasAutoLearn(db, workspace, project))
                return Routines(db, "r.workspace_id=$0 AND r.project_id=$1", workspace.Value, project.Value);
        }

        using var writeDb = _schema.OpenWrite();
        using var tx = writeDb.Begin();
        Seed(writeDb, workspace, project);
        var list = Routines(writeDb, "r.workspace_id=$0 AND r.project_id=$1", workspace.Value, project.Value);
        tx.Commit();
        return list;
    }

    public BotRoutineSummary? Get(WorkspaceId workspace, ProjectId project, string routineId)
    {
        using var db = _schema.OpenRead();
        return Routines(db, "r.workspace_id=$0 AND r.project_id=$1 AND r.routine_id=$2", workspace.Value, project.Value, routineId).SingleOrDefault();
    }

    /// <summary>Idempotent: inserts the built-in routine once per project (never again after it was deleted).</summary>
    public void EnsureSeed(WorkspaceId workspace, ProjectId project)
    {
        using (var db = _schema.OpenRead())
        using (db.ReadTransaction())
        {
            if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
                throw new BotIntelligenceException("project_not_found", 404);
            if (HasAutoLearn(db, workspace, project))
                return;
        }

        using var writeDb = _schema.OpenWrite();
        using var tx = writeDb.Begin();
        Seed(writeDb, workspace, project);
        tx.Commit();
    }

    /// <summary>Creates (no <paramref name="routineId"/>) or replaces a routine. Returns null when the routine does not exist.</summary>
    public BotRoutineSummary? Save(WorkspaceId workspace, ProjectId project, CreateRoutineRequest request, string? routineId)
    {
        ArgumentNullException.ThrowIfNull(request);
        var (name, description, instruction, schedule) = Validate(request);
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
            throw new BotIntelligenceException("project_not_found", 404);
        long now = store.Now;
        string id;
        if (routineId is null)
        {
            if (db.Number("SELECT count(*) FROM app_bot_routines WHERE workspace_id=$0 AND project_id=$1 AND deleted=0",
                    workspace.Value, project.Value) >= MaxRoutinesPerProject)
                throw new BotIntelligenceException("too_many_routines", 409);
            id = BotIntelligenceSchema.NewId("rtn");
            db.Execute("""
                INSERT INTO app_bot_routines(routine_id,workspace_id,project_id,name,description,trigger_kind,schedule_expression,
                  instruction_markdown,auto_learn_skills,enabled,last_slot_ms,revision,created_at_ms,updated_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$10,$10)
                """, id, workspace.Value, project.Value, name, description, request.TriggerKind.ToString(), schedule, instruction,
                request.AutoLearnSkills ? 1L : 0L, request.Enabled ? 1L : 0L, now);
        }
        else
        {
            id = routineId;
            // A changed schedule (or re-enable) starts counting from now: no backfill of missed slots.
            int changed = db.Execute("""
                UPDATE app_bot_routines SET name=$3, description=$4,
                  last_slot_ms=CASE WHEN trigger_kind IS NOT $5 OR schedule_expression IS NOT $6 OR (enabled=0 AND $9=1) THEN $10 ELSE last_slot_ms END,
                  trigger_kind=$5, schedule_expression=$6, instruction_markdown=$7, auto_learn_skills=$8, enabled=$9,
                  revision=revision+1, updated_at_ms=$10
                WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 AND deleted=0
                """, workspace.Value, project.Value, id, name, description, request.TriggerKind.ToString(), schedule, instruction,
                request.AutoLearnSkills ? 1L : 0L, request.Enabled ? 1L : 0L, now);
            if (changed == 0) return null;
        }
        var saved = Routines(db, "r.workspace_id=$0 AND r.project_id=$1 AND r.routine_id=$2", workspace.Value, project.Value, id).Single();
        tx.Commit();
        return saved;
    }

    public bool Delete(WorkspaceId workspace, ProjectId project, string routineId)
    {
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        int changed = db.Execute("""
            UPDATE app_bot_routines SET deleted=1, enabled=0, updated_at_ms=$3, revision=revision+1
            WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 AND deleted=0 AND builtin_key IS NOT NULL
            """, workspace.Value, project.Value, routineId, store.Now);
        changed += db.Execute("""
            DELETE FROM app_bot_routines WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 AND builtin_key IS NULL
            """, workspace.Value, project.Value, routineId);
        tx.Commit();
        return changed > 0;
    }

    public BotRoutineSummary? RecordRun(WorkspaceId workspace, ProjectId project, string routineId, DateTimeOffset at, string outcome)
    {
        using var db = _schema.OpenWrite();
        using var tx = db.Begin();
        db.Execute("""
            UPDATE app_bot_routines SET last_run_at_ms=$3, last_outcome=$4, revision=revision+1, updated_at_ms=$5
            WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 AND deleted=0
              AND (last_run_at_ms IS NULL OR last_run_at_ms <= $3)
            """, workspace.Value, project.Value, routineId, at.ToUnixTimeMilliseconds(), RuleIntentDetector.Truncate(outcome, 1_000), store.Now);
        // A late completion still refers to a live routine. Return its newer state instead of reporting it missing.
        var routine = Routines(db, "r.workspace_id=$0 AND r.project_id=$1 AND r.routine_id=$2", workspace.Value, project.Value, routineId).SingleOrDefault();
        tx.Commit();
        return routine;
    }

    /// <summary>Enabled routines of one trigger kind in one project (seeding the built-in first).</summary>
    public IReadOnlyList<BotRoutineSummary> ListEnabled(WorkspaceId workspace, ProjectId project, RoutineTriggerKind kind)
    {
        using (var db = _schema.OpenRead())
        using (db.ReadTransaction())
        {
            if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
                throw new BotIntelligenceException("project_not_found", 404);
            if (HasAutoLearn(db, workspace, project))
                return Routines(db, "r.workspace_id=$0 AND r.project_id=$1 AND r.enabled=1 AND r.trigger_kind=$2",
                    workspace.Value, project.Value, kind.ToString());
        }

        using var writeDb = _schema.OpenWrite();
        using var tx = writeDb.Begin();
        Seed(writeDb, workspace, project);
        var list = Routines(writeDb, "r.workspace_id=$0 AND r.project_id=$1 AND r.enabled=1 AND r.trigger_kind=$2",
            workspace.Value, project.Value, kind.ToString());
        tx.Commit();
        return list;
    }

    /// <summary>System-wide scan for the runner: every enabled routine of <paramref name="kind"/> in a live project.</summary>
    public IReadOnlyList<ScheduledBotRoutine> ListAllEnabled(RoutineTriggerKind kind)
    {
        using var db = _schema.OpenRead();
        return db.Query(Select + """
             WHERE r.deleted=0 AND r.enabled=1 AND r.trigger_kind=$0
               AND EXISTS(SELECT 1 FROM app_projects p WHERE p.workspace_id=r.workspace_id AND p.project_id=r.project_id)
             ORDER BY r.created_at_ms, r.routine_id
            """, r => new ScheduledBotRoutine(new WorkspaceId(r.GetString(14)), Read(r), r.IsDBNull(15) ? null : r.GetInt64(15)), kind.ToString());
    }

    /// <summary>Compare-and-set on the scheduling cursor so a slot fires once even with several runners.</summary>
    public bool TryClaimSlot(string routineId, long? expectedLastSlotMs, long slotMs)
    {
        using var db = _schema.OpenWrite();
        return db.Execute("""
            UPDATE app_bot_routines SET last_slot_ms=$2 WHERE routine_id=$0 AND enabled=1 AND deleted=0 AND last_slot_ms IS $1
            """, routineId, expectedLastSlotMs, slotMs) == 1;
    }

    /// <summary>Last user/assistant activity in the project (ms), or null when it never had messages.</summary>
    public long? LastActivityMs(WorkspaceId workspace, ProjectId project)
    {
        using var db = _schema.OpenRead();
        long value = db.Number("""
            SELECT coalesce(max(m.created_at_ms),0) FROM app_messages m
            JOIN app_threads t ON t.thread_id=m.thread_id AND t.workspace_id=m.workspace_id
            WHERE t.workspace_id=$0 AND t.project_id=$1
            """, workspace.Value, project.Value);
        return value == 0 ? null : value;
    }

    /// <summary>Batched last activity lookup across all projects with enabled Idle routines.</summary>
    internal Dictionary<(WorkspaceId WorkspaceId, ProjectId ProjectId), long> LastActivityMsByProject(
        IReadOnlyList<ScheduledBotRoutine> idleRoutines)
    {
        Dictionary<(WorkspaceId, ProjectId), long> result = new();
        if (idleRoutines.Count == 0) return result;

        string projectsJson = JsonSerializer.Serialize(
            idleRoutines.Select(static s => s.Routine.ProjectId.Value).Distinct(StringComparer.Ordinal));
        using var db = _schema.OpenRead();
        foreach (var row in db.Query("""
            SELECT t.workspace_id, t.project_id, max(m.created_at_ms)
            FROM app_threads t
            JOIN app_messages m ON m.thread_id=t.thread_id AND m.workspace_id=t.workspace_id
            WHERE t.project_id IN (SELECT value FROM json_each($0))
            GROUP BY t.workspace_id, t.project_id
            """, static r => (Workspace: new WorkspaceId(r.GetString(0)), Project: new ProjectId(r.GetString(1)),
                LastMs: r.IsDBNull(2) ? 0L : r.GetInt64(2)), projectsJson))
        {
            if (row.LastMs != 0)
                result[(row.Workspace, row.Project)] = row.LastMs;
        }
        return result;
    }

    /// <summary>Recent user requests in the project (newest first) for pattern mining.</summary>
    public IReadOnlyList<string> RecentUserMessages(WorkspaceId workspace, ProjectId project, int limit = 80)
    {
        using var db = _schema.OpenRead();
        return db.Query("""
            SELECT m.markdown FROM app_messages m
            JOIN app_threads t ON t.thread_id=m.thread_id AND t.workspace_id=m.workspace_id
            WHERE t.workspace_id=$0 AND t.project_id=$1 AND m.role='user'
              AND m.kind NOT IN ('bot_message','bot_reply')
            ORDER BY m.seq DESC LIMIT $2
            """, static r => r.GetString(0), workspace.Value, project.Value, (long)Math.Clamp(limit, 1, 500));
    }

    // ---- internals -----------------------------------------------------------------------------------------------

    private static bool HasAutoLearn(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project) =>
        db.Number("SELECT EXISTS(SELECT 1 FROM app_bot_routines WHERE workspace_id=$0 AND project_id=$1 AND builtin_key=$2)",
            workspace.Value, project.Value, AutoLearnBuiltinKey) == 1;

    private void Seed(SqliteLiveWorkspaceStore.Unit db, WorkspaceId workspace, ProjectId project)
    {
        if (!BotIntelligenceSchema.ProjectExists(db, workspace, project))
            throw new BotIntelligenceException("project_not_found", 404);
        if (HasAutoLearn(db, workspace, project))
            return;
        long now = store.Now;
        db.Execute("""
            INSERT OR IGNORE INTO app_bot_routines(routine_id,workspace_id,project_id,name,description,trigger_kind,schedule_expression,
              instruction_markdown,auto_learn_skills,enabled,builtin_key,last_slot_ms,revision,created_at_ms,updated_at_ms)
            VALUES($0,$1,$2,$3,$4,$5,NULL,$6,1,1,$7,$8,1,$8,$8)
            """, BotIntelligenceSchema.NewId("rtn"), workspace.Value, project.Value, AutoLearnName,
            "Learns from completed worker and mission outcomes and repeated requests, then synthesizes or refines reusable SKILL.md skills.",
            nameof(RoutineTriggerKind.OnWorkerComplete), AutoLearnInstruction, AutoLearnBuiltinKey, now);
    }

    private static (string Name, string Description, string Instruction, string? Schedule) Validate(CreateRoutineRequest request)
    {
        string name = (request.Name ?? "").Trim();
        if (name.Length is 0 or > 120) throw new BotIntelligenceException("invalid_routine_name");
        string description = (request.Description ?? "").Trim();
        if (description.Length > 1_000) throw new BotIntelligenceException("routine_description_too_long");
        string instruction = (request.InstructionMarkdown ?? "").Replace("\r\n", "\n", StringComparison.Ordinal).Trim();
        if (instruction.Length > 32 * 1024) throw new BotIntelligenceException("routine_instruction_too_long");
        if (!Enum.IsDefined(request.TriggerKind)) throw new BotIntelligenceException("invalid_trigger_kind");
        string? schedule = string.IsNullOrWhiteSpace(request.ScheduleExpression) ? null : request.ScheduleExpression.Trim();
        switch (request.TriggerKind)
        {
            case RoutineTriggerKind.Cron:
                if (schedule is null || !CronSchedule.TryParse(schedule, out var cron))
                    throw new BotIntelligenceException("invalid_schedule");
                schedule = cron.Expression;
                break;
            case RoutineTriggerKind.Idle:
                if (schedule is null) schedule = DefaultIdleMinutes.ToString(CultureInfo.InvariantCulture);
                else if (!int.TryParse(schedule, NumberStyles.None, CultureInfo.InvariantCulture, out int minutes) || minutes is < 1 or > 10_080)
                    throw new BotIntelligenceException("invalid_schedule");
                break;
            default:
                schedule = null;
                break;
        }
        return (name, description, instruction, schedule);
    }

    private const string Select = """
        SELECT r.routine_id,r.project_id,r.name,r.description,r.trigger_kind,r.schedule_expression,r.instruction_markdown,
               r.auto_learn_skills,r.enabled,r.last_run_at_ms,r.last_outcome,r.revision,r.created_at_ms,r.updated_at_ms,
               r.workspace_id,r.last_slot_ms
        FROM app_bot_routines r
        """;

    private static List<BotRoutineSummary> Routines(SqliteLiveWorkspaceStore.Unit db, string where, params object?[] values) =>
        db.Query(Select + " WHERE r.deleted=0 AND " + where + " ORDER BY (r.builtin_key IS NULL), r.created_at_ms, r.routine_id", Read, values);

    private static BotRoutineSummary Read(SqliteDataReader r) => new(
        r.GetString(0), new ProjectId(r.GetString(1)), r.GetString(2), r.GetString(3),
        Enum.TryParse<RoutineTriggerKind>(r.GetString(4), out var kind) ? kind : RoutineTriggerKind.Manual,
        r.Optional(5), r.GetString(6), r.GetInt64(7) != 0, r.GetInt64(8) != 0,
        r.IsDBNull(9) ? null : r.Date(9), r.Optional(10), r.GetInt64(11), r.Date(12), r.Date(13));
}

/// <summary>
/// Dependency-free 5-field cron evaluator (minute hour day-of-month month day-of-week), evaluated in UTC.
/// Supports <c>*</c>, exact values, ranges <c>a-b</c>, steps <c>*/n</c> and <c>a-b/n</c>, lists <c>a,b,c</c>, month and
/// weekday names (<c>jan</c>, <c>mon</c>), Sunday as 0 or 7, and the <c>@hourly</c>/<c>@daily</c>/<c>@weekly</c>/
/// <c>@monthly</c>/<c>@yearly</c> macros. When both day fields are restricted a time matches either (Vixie semantics).
/// </summary>
public sealed class CronSchedule
{
    private static readonly string[] MonthNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    private static readonly string[] DayNames = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

    private readonly ulong _minutes, _hours, _days, _months, _weekdays;
    private readonly bool _anyDay, _anyWeekday;

    public string Expression { get; }

    private CronSchedule(string expression, ulong minutes, ulong hours, ulong days, ulong months, ulong weekdays, bool anyDay, bool anyWeekday)
    {
        Expression = expression;
        _minutes = minutes;
        _hours = hours;
        _days = days;
        _months = months;
        _weekdays = weekdays;
        _anyDay = anyDay;
        _anyWeekday = anyWeekday;
    }

    public static CronSchedule Parse(string expression) =>
        TryParse(expression, out var schedule) ? schedule : throw new FormatException("Invalid cron expression.");

    public static bool TryParse(string? expression, out CronSchedule schedule)
    {
        schedule = null!;
        if (string.IsNullOrWhiteSpace(expression) || expression.Length > 200) return false;
        string text = expression.Trim().ToLowerInvariant() switch
        {
            "@hourly" => "0 * * * *",
            "@daily" or "@midnight" => "0 0 * * *",
            "@weekly" => "0 0 * * 0",
            "@monthly" => "0 0 1 * *",
            "@yearly" or "@annually" => "0 0 1 1 *",
            var other => other
        };
        string[] fields = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length != 5) return false;
        if (!TryField(fields[0], 0, 59, null, out ulong minutes, out _)
            || !TryField(fields[1], 0, 23, null, out ulong hours, out _)
            || !TryField(fields[2], 1, 31, null, out ulong days, out bool anyDay)
            || !TryField(fields[3], 1, 12, MonthNames, out ulong months, out _)
            || !TryField(fields[4], 0, 7, DayNames, out ulong weekdays, out bool anyWeekday))
            return false;
        if ((weekdays & (1UL << 7)) != 0) weekdays = (weekdays | 1UL) & ~(1UL << 7);
        schedule = new CronSchedule(string.Join(' ', fields), minutes, hours, days, months, weekdays, anyDay, anyWeekday);
        return true;
    }

    public bool Matches(DateTimeOffset time)
    {
        DateTime t = time.UtcDateTime;
        return Bit(_minutes, t.Minute) && Bit(_hours, t.Hour) && Bit(_months, t.Month) && DayMatches(t);
    }

    /// <summary>The first matching minute strictly after <paramref name="after"/> (UTC), or null within five years.</summary>
    public DateTimeOffset? GetNextOccurrence(DateTimeOffset after)
    {
        DateTime start = after.UtcDateTime;
        DateTime t = new DateTime(start.Year, start.Month, start.Day, start.Hour, start.Minute, 0, DateTimeKind.Utc).AddMinutes(1);
        DateTime limit = t.AddYears(5);
        while (t <= limit)
        {
            if (!Bit(_months, t.Month))
            {
                t = new DateTime(t.Year, t.Month, 1, 0, 0, 0, DateTimeKind.Utc).AddMonths(1);
                continue;
            }
            if (!DayMatches(t))
            {
                t = t.Date.AddDays(1);
                continue;
            }
            if (!Bit(_hours, t.Hour))
            {
                t = new DateTime(t.Year, t.Month, t.Day, t.Hour, 0, 0, DateTimeKind.Utc).AddHours(1);
                continue;
            }
            if (!Bit(_minutes, t.Minute))
            {
                t = t.AddMinutes(1);
                continue;
            }
            return new DateTimeOffset(t);
        }
        return null;
    }

    public override string ToString() => Expression;

    private bool DayMatches(DateTime t)
    {
        bool dom = Bit(_days, t.Day);
        bool dow = Bit(_weekdays, (int)t.DayOfWeek);
        if (_anyDay && _anyWeekday) return true;
        if (_anyDay) return dow;
        if (_anyWeekday) return dom;
        return dom || dow;
    }

    private static bool Bit(ulong mask, int value) => (mask & (1UL << value)) != 0;

    private static bool TryField(string field, int min, int max, string[]? names, out ulong mask, out bool star)
    {
        mask = 0;
        star = field.StartsWith('*');
        foreach (string part in field.Split(','))
        {
            if (part.Length == 0) return false;
            string range = part;
            int step = 1;
            int slash = part.IndexOf('/');
            if (slash >= 0)
            {
                if (!int.TryParse(part.AsSpan(slash + 1), NumberStyles.None, CultureInfo.InvariantCulture, out step) || step < 1 || step > max)
                    return false;
                range = part[..slash];
            }
            int lo, hi;
            if (range == "*")
            {
                lo = min;
                hi = max == 7 ? 6 : max;
            }
            else
            {
                int dash = range.IndexOf('-');
                if (dash > 0)
                {
                    if (!TryValue(range[..dash], names, min, out lo) || !TryValue(range[(dash + 1)..], names, min, out hi)) return false;
                }
                else
                {
                    if (!TryValue(range, names, min, out lo)) return false;
                    hi = slash >= 0 ? (max == 7 ? 6 : max) : lo; // "5/15" means 5-max/15
                }
            }
            if (lo < min || hi > max || lo > hi) return false;
            for (int v = lo; v <= hi; v += step) mask |= 1UL << v;
        }
        return mask != 0;
    }

    private static bool TryValue(string text, string[]? names, int min, out int value)
    {
        if (int.TryParse(text, NumberStyles.None, CultureInfo.InvariantCulture, out value)) return true;
        if (names is not null && Array.IndexOf(names, text) is int index and >= 0)
        {
            value = index + (min == 1 ? 1 : 0);
            return true;
        }
        return false;
    }
}
