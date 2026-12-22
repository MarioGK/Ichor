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
/// deleting it only tombstones it so it is never re-seeded. <c>Cron</c> routines carry a 5-field expression with an optional
/// time zone, <c>Interval</c> routines the minutes between runs, <c>Once</c> routines a time in UTC and <c>Idle</c> routines
/// the idle threshold in minutes (default 30). A run of a routine is a row that <see cref="LiveRoutineRuns"/> turns into a turn.
/// </summary>
public sealed class LiveRoutineStore(SqliteLiveWorkspaceStore store)
{
    public const string AutoLearnBuiltinKey = "auto-learn";
    public const string AutoLearnName = "Auto-Learn Skills & Rules";
    public const int DefaultIdleMinutes = 30;
    public const int MaxRoutinesPerProject = 100;
    public const int MinIntervalMinutes = 5, MaxIntervalMinutes = 525_600;
    private const int KeptRuns = 50;
    private const string ZoneKey = "user-zone.";

    /// <summary>A run waits for its turn.</summary>
    internal event Action? RunQueued;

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
    /// <param name="author">Its runs work with the rights of this person.</param>
    public BotRoutineSummary? Save(WorkspaceId workspace, ProjectId project, CreateRoutineRequest request, string? routineId, UserId author)
    {
        ArgumentNullException.ThrowIfNull(request);
        var (name, description, instruction, schedule) = Validate(request, store.Now);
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
                  instruction_markdown,auto_learn_skills,enabled,last_slot_ms,revision,created_at_ms,updated_at_ms,author_id,in_agent)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,1,$10,$10,$11,$12)
                """, id, workspace.Value, project.Value, name, description, request.TriggerKind.ToString(), schedule, instruction,
                request.AutoLearnSkills ? 1L : 0L, request.Enabled ? 1L : 0L, now, author.Value, request.InAgent);
        }
        else
        {
            id = routineId;
            // A changed schedule (or re-enable) starts counting from now: no backfill of missed slots.
            int changed = db.Execute("""
                UPDATE app_bot_routines SET name=$3, description=$4,
                  last_slot_ms=CASE WHEN trigger_kind IS NOT $5 OR schedule_expression IS NOT $6 OR (enabled=0 AND $9=1) THEN $10 ELSE last_slot_ms END,
                  trigger_kind=$5, schedule_expression=$6, instruction_markdown=$7, auto_learn_skills=$8, enabled=$9,
                  revision=revision+1, updated_at_ms=$10, author_id=$11, in_agent=$12
                WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 AND deleted=0
                """, workspace.Value, project.Value, id, name, description, request.TriggerKind.ToString(), schedule, instruction,
                request.AutoLearnSkills ? 1L : 0L, request.Enabled ? 1L : 0L, now, author.Value, request.InAgent);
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
        int removed = db.Execute("""
            DELETE FROM app_bot_routines WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 AND builtin_key IS NULL
            """, workspace.Value, project.Value, routineId);
        if (removed > 0) db.Execute("DELETE FROM app_bot_routine_runs WHERE routine_id=$0", routineId);
        changed += removed;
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
            """, r => new ScheduledBotRoutine(new WorkspaceId(r.GetString(16)), Read(r), r.IsDBNull(17) ? null : r.GetInt64(17)), kind.ToString());
    }

    /// <summary>
    /// Asks for a run of the routine's instruction, which starts with <see cref="WakeRuns"/>. Returns why there is none, or
    /// null. A routine whose last run is still open does not pile up more of them.
    /// </summary>
    public string? QueueRun(WorkspaceId workspace, ProjectId project, BotRoutineSummary routine, string trigger, string? news)
    {
        using (var db = _schema.OpenWrite())
        using (var tx = db.Begin())
        {
            if (db.Number("SELECT EXISTS(SELECT 1 FROM app_bot_routine_runs WHERE routine_id=$0 AND state IN ('queued','running'))", routine.RoutineId) != 0)
                return "Skipped, because the last run has not finished.";
            db.Execute("""
                INSERT INTO app_bot_routine_runs(run_id,routine_id,workspace_id,project_id,trigger,news,state,created_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,'queued',$6);
                DELETE FROM app_bot_routine_runs WHERE routine_id=$1 AND run_id NOT IN (
                  SELECT run_id FROM app_bot_routine_runs WHERE routine_id=$1 ORDER BY created_at_ms DESC,rowid DESC LIMIT $7);
                """, LiveRoutineRuns.IdPrefix + Guid.CreateVersion7().ToString("N"), routine.RoutineId, workspace.Value, project.Value, trigger,
                news is null ? null : RuleIntentDetector.Truncate(news, 8_000), store.Now, KeptRuns);
            tx.Commit();
            return null;
        }
    }

    internal void WakeRuns() => RunQueued?.Invoke();

    internal (WorkspaceId Workspace, ProjectId Project, string Routine)? RunScope(string run)
    {
        using var db = _schema.OpenRead();
        return db.Query("SELECT workspace_id,project_id,routine_id FROM app_bot_routine_runs WHERE run_id=$0",
            static r => ((WorkspaceId, ProjectId, string)?)(new WorkspaceId(r.GetString(0)), new ProjectId(r.GetString(1)), r.GetString(2)), run).SingleOrDefault();
    }

    /// <summary>The time zone of a user's browser, so a bot that is asked for "every day at 9" knows what 9 means.</summary>
    internal string? UserZone(WorkspaceId workspace, UserId user) => store.Read(db => db.Setting(workspace, ZoneKey + user.Value));

    internal void RememberUserZone(WorkspaceId workspace, UserId user, string? zone)
    {
        if (string.IsNullOrWhiteSpace(zone) || !TimeZoneInfo.TryFindSystemTimeZoneById(zone, out _) || UserZone(workspace, user) == zone) return;
        store.Write(db =>
        {
            db.Set(workspace, ZoneKey + user.Value, zone, store.Now);
            return true;
        });
    }

    /// <summary>The latest runs, newest first.</summary>
    public IReadOnlyList<BotRoutineRun> Runs(WorkspaceId workspace, ProjectId project, string routineId, int limit = 20)
    {
        using var db = _schema.OpenRead();
        return db.Query("""
            SELECT run_id,routine_id,trigger,state,created_at_ms,finished_at_ms,outcome,thread_id FROM app_bot_routine_runs
            WHERE workspace_id=$0 AND project_id=$1 AND routine_id=$2 ORDER BY created_at_ms DESC,rowid DESC LIMIT $3
            """, static r => new BotRoutineRun(r.GetString(0), r.GetString(1), r.GetString(2), r.GetString(3), r.Date(4),
                r.IsDBNull(5) ? null : r.Date(5), r.Optional(6), r.Optional(7) is { } thread ? new ThreadId(thread) : null),
            workspace.Value, project.Value, routineId, (long)Math.Clamp(limit, 1, KeptRuns));
    }

    /// <summary>Compare-and-set on the scheduling cursor so a slot fires once even with several runners. A single run also turns the routine off.</summary>
    public bool TryClaimSlot(string routineId, long? expectedLastSlotMs, long slotMs)
    {
        using var db = _schema.OpenWrite();
        return db.Execute("""
            UPDATE app_bot_routines SET last_slot_ms=$2,enabled=CASE WHEN trigger_kind='Once' THEN 0 ELSE enabled END WHERE routine_id=$0 AND enabled=1 AND deleted=0 AND last_slot_ms IS $1
            """, routineId, expectedLastSlotMs, slotMs) == 1;
    }

    /// <summary>
    /// Batched last activity lookup across all projects with enabled Idle routines. What a routine did itself is no
    /// activity, or an idle routine would start again and again.
    /// </summary>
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
              AND NOT EXISTS(SELECT 1 FROM app_bot_routine_runs x WHERE x.thread_id=m.thread_id
                AND m.created_at_ms>=x.started_at_ms AND (x.finished_at_ms IS NULL OR m.created_at_ms<=x.finished_at_ms))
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
              AND m.kind NOT IN ('bot_message','bot_reply','routine')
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

    private static (string Name, string Description, string Instruction, string? Schedule) Validate(CreateRoutineRequest request, long now)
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
            case RoutineTriggerKind.Interval:
                if (!int.TryParse(schedule, NumberStyles.None, CultureInfo.InvariantCulture, out int every) || every is < MinIntervalMinutes or > MaxIntervalMinutes)
                    throw new BotIntelligenceException("invalid_schedule");
                break;
            case RoutineTriggerKind.Once:
                if (!TryParseTime(schedule, out var time)) throw new BotIntelligenceException("invalid_schedule");
                // A saved routine keeps its past time after the run. It only cannot start again with it.
                if (request.Enabled && time.ToUnixTimeMilliseconds() <= now) throw new BotIntelligenceException("schedule_in_the_past");
                schedule = FormatTime(time);
                break;
            default:
                schedule = null;
                break;
        }
        return (name, description, instruction, schedule);
    }

    internal static string FormatTime(DateTimeOffset time) => time.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss'Z'", CultureInfo.InvariantCulture);

    /// <summary>A time with its offset. A time without one would depend on where this program runs.</summary>
    internal static bool TryParseTime(string? text, out DateTimeOffset time)
    {
        time = default;
        return text is not null && (text.EndsWith('Z') || text.LastIndexOfAny(['+', '-']) > text.IndexOf('T', StringComparison.Ordinal)) &&
            text.Contains('T', StringComparison.Ordinal) && DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out time);
    }

    /// <summary>The first time after <paramref name="last"/>, which is the last run or the last change of the routine.</summary>
    internal static DateTimeOffset? NextRun(RoutineTriggerKind kind, string? schedule, DateTimeOffset last) => kind switch
    {
        RoutineTriggerKind.Cron => CronSchedule.TryParse(schedule, out var cron) ? cron.GetNextOccurrence(last) : null,
        RoutineTriggerKind.Interval => int.TryParse(schedule, NumberStyles.None, CultureInfo.InvariantCulture, out int minutes) ? last.AddMinutes(minutes) : null,
        RoutineTriggerKind.Once => TryParseTime(schedule, out var time) ? time : null,
        _ => null
    };

    private const string Select = """
        SELECT r.routine_id,r.project_id,r.name,r.description,r.trigger_kind,r.schedule_expression,r.instruction_markdown,
               r.auto_learn_skills,r.enabled,r.last_run_at_ms,r.last_outcome,r.revision,r.created_at_ms,r.updated_at_ms,
               r.builtin_key,r.in_agent,r.workspace_id,r.last_slot_ms
        FROM app_bot_routines r
        """;

    private static List<BotRoutineSummary> Routines(SqliteLiveWorkspaceStore.Unit db, string where, params object?[] values) =>
        db.Query(Select + " WHERE r.deleted=0 AND " + where + " ORDER BY (r.builtin_key IS NULL), r.created_at_ms, r.routine_id", Read, values);

    private static BotRoutineSummary Read(SqliteDataReader r)
    {
        var kind = Enum.TryParse<RoutineTriggerKind>(r.GetString(4), out var known) ? known : RoutineTriggerKind.Manual;
        bool enabled = r.GetInt64(8) != 0;
        return new(r.GetString(0), new ProjectId(r.GetString(1)), r.GetString(2), r.GetString(3), kind,
            r.Optional(5), r.GetString(6), r.GetInt64(7) != 0, enabled,
            r.IsDBNull(9) ? null : r.Date(9), r.Optional(10), r.GetInt64(11), r.Date(12), r.Date(13),
            !r.IsDBNull(14), r.GetBoolean(15), enabled ? NextRun(kind, r.Optional(5), r.Date(r.IsDBNull(17) ? 13 : 17)) : null);
    }
}
