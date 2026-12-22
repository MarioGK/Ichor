using System.Text.Json;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;
using static Noe.Web.Projections.Live.LiveWorkspaceMutator;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

public sealed class LiveWorkboardStore
{
    private readonly SqliteLiveWorkspaceStore _store;
    private readonly LiveProjectRepoStore _repos;

    public LiveWorkboardStore(SqliteLiveWorkspaceStore store, LiveProjectRepoStore repos)
    {
        _store = store;
        _repos = repos;
        store.Write(db => db.Execute("""
            CREATE TABLE IF NOT EXISTS app_work_items(
              work_item_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
              title TEXT NOT NULL, goal TEXT NOT NULL, status TEXT NOT NULL, target_repos_json TEXT NOT NULL,
              depends_on_json TEXT NOT NULL, worker_thread_id TEXT UNIQUE, task_folder_id TEXT,
              requires_approval INTEGER NOT NULL, approval_reason TEXT, proof_summary TEXT,
              mission_id TEXT, mission_title TEXT, step_order INTEGER NOT NULL, live_status_line TEXT,
              last_heartbeat_at_utc INTEGER, revision INTEGER NOT NULL, created_at_utc INTEGER NOT NULL,
              updated_at_utc INTEGER NOT NULL, bot_thread_id TEXT NOT NULL, auto_spawn INTEGER NOT NULL,
              FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id),
              FOREIGN KEY(workspace_id,bot_thread_id) REFERENCES app_threads(workspace_id,thread_id),
              FOREIGN KEY(workspace_id,worker_thread_id) REFERENCES app_threads(workspace_id,thread_id)
            ) STRICT;
            CREATE INDEX IF NOT EXISTS app_workboard ON app_work_items(workspace_id,project_id,created_at_utc);
            """));
    }

    private const string Select = """
        SELECT work_item_id,project_id,title,goal,status,target_repos_json,depends_on_json,worker_thread_id,
               task_folder_id,requires_approval,approval_reason,proof_summary,revision,created_at_utc,updated_at_utc,
               mission_id,mission_title,step_order,live_status_line,last_heartbeat_at_utc
        FROM app_work_items WHERE workspace_id=$0
        """;

    private static WorkItemSummary Read(SqliteDataReader r) => new(
        r.GetString(0), new(r.GetString(1)), r.GetString(2), r.GetString(3), Enum.Parse<WorkItemStatus>(r.GetString(4)),
        JsonSerializer.Deserialize<string[]>(r.GetString(5))!, JsonSerializer.Deserialize<string[]>(r.GetString(6))!,
        r.Optional(7) is { } thread ? new ThreadId(thread) : null, r.Optional(8), r.GetBoolean(9), r.Optional(10),
        r.Optional(11), r.GetInt64(12), r.Date(13), r.Date(14), r.Optional(15), r.Optional(16), r.GetInt32(17),
        r.Optional(18), r.IsDBNull(19) ? null : r.Date(19));

    private static WorkItemSummary? Find(Unit db, ViewerContext viewer, string id) =>
        db.Query(Select + " AND work_item_id=$1", Read, viewer.WorkspaceId.Value, id).SingleOrDefault();

    private static LiveThread? Bot(Unit db, WorkspaceId ws, ProjectId project) =>
        db.Text("SELECT thread_id FROM app_threads WHERE workspace_id=$0 AND project_id=$1 AND kind='Bot'",
            ws.Value, project.Value) is { } id ? db.Thread(id, ws) : null;

    internal WorkItemSummary? FindDelegation(WorkspaceId workspace, ProjectId project, ThreadId bot, string id)
    {
        using var db = _store.OpenRead();
        return db.Query(Select + " AND project_id=$1 AND bot_thread_id=$2 AND work_item_id=$3", Read,
            workspace.Value, project.Value, bot.Value, id).SingleOrDefault();
    }

    internal List<WorkItemSummary> MissionSteps(WorkspaceId workspace, ProjectId project, string mission)
    {
        using var db = _store.OpenRead();
        return db.Query(Select + " AND project_id=$1 AND mission_id=$2 ORDER BY step_order", Read,
            workspace.Value, project.Value, mission);
    }

    /// <summary>Show what a running worker is doing. Repeats of the same activity refresh the heartbeat at most every 15 seconds.</summary>
    internal static WorkItemSummary? RecordActivity(Unit db, LiveThread worker, string line, long now)
    {
        var id = db.Text("""
            UPDATE app_work_items SET live_status_line=$2,last_heartbeat_at_utc=$3,updated_at_utc=$3,revision=revision+1
            WHERE workspace_id=$0 AND worker_thread_id=$1 AND status='Running'
              AND (live_status_line IS NOT $2 OR last_heartbeat_at_utc IS NULL OR last_heartbeat_at_utc <= $3 - 15000)
            RETURNING work_item_id
            """, worker.Workspace.Value, worker.Id.Value, line, now);
        return id is null ? null : db.Query(Select + " AND work_item_id=$1", Read, worker.Workspace.Value, id).SingleOrDefault();
    }

    /// <summary>
    /// Put the steps that a bot was doing itself back on its list when its turn is over. Nobody works on them now. The
    /// last evidence stays, and the next turn or a worker can continue them. Steps updated after <paramref name="until"/> stay.
    /// </summary>
    internal static List<Change> ReopenOwnSteps(Unit db, WorkspaceId workspace, ThreadId bot, long now, long until = long.MaxValue) => db.Query("""
        UPDATE app_work_items SET status='Inbox',live_status_line=NULL,revision=revision+1,updated_at_utc=$2
        WHERE workspace_id=$0 AND bot_thread_id=$1 AND status='Running' AND worker_thread_id IS NULL AND updated_at_utc<=$3
        RETURNING work_item_id
        """, r => r.GetString(0), workspace.Value, bot.Value, now, until)
        .ConvertAll(id => new Change(db.Query(Select + " AND work_item_id=$1", Read, workspace.Value, id).Single()));

    /// <summary>The workers that one bot turn has started, by their slot. A turn that continues after a restart counts on.</summary>
    internal IReadOnlyList<(int Slot, string Id)> Delegations(WorkspaceId workspace, ThreadId bot, string message)
    {
        string prefix = $"delegation-{message}-";
        using var db = _store.OpenRead();
        return db.Query("""
            SELECT work_item_id FROM app_work_items
            WHERE workspace_id=$0 AND bot_thread_id=$1 AND substr(work_item_id,1,length($2))=$2
            """, r => r.GetString(0), workspace.Value, bot.Value, prefix)
            .Select(id => (Slot: int.TryParse(id.AsSpan(prefix.Length), out var slot) ? slot : 0, Id: id))
            .Where(d => d.Slot > 0).OrderBy(d => d.Slot).ToArray();
    }

    // Sidebar digests do not use the compaction timestamp. Read their data in one
    // snapshot, without repeating the audit-log scan or opening a connection per bot.
    internal List<WorkboardSnapshot> SidebarBoards(WorkspaceId ws, IEnumerable<ProjectId> projects, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var ids = JsonSerializer.Serialize(projects.Select(p => p.Value));
        using var db = _store.OpenRead();
        using var read = db.ReadTransaction();
        var revision = db.Revision(ws);
        var bots = db.Query("""
            SELECT p.project_id, p.slug, t.thread_id, p.repo_path
            FROM app_projects p JOIN app_threads t USING(workspace_id,project_id)
            WHERE p.workspace_id=$0 AND p.project_id IN (SELECT value FROM json_each($1)) AND t.kind='Bot'
            """, r => (Project: new ProjectId(r.GetString(0)), Slug: r.GetString(1),
                Thread: new ThreadId(r.GetString(2)), Path: r.Optional(3)), ws.Value, ids);
        var repos = db.Query("""
            SELECT repo_id,project_id,alias,local_path,remote_url,default_branch,is_primary,created_at_utc
            FROM app_project_repos WHERE workspace_id=$0 AND project_id IN (SELECT value FROM json_each($1))
            ORDER BY project_id,is_primary DESC,created_at_utc,rowid
            """, r => new ProjectRepoSummary(r.GetString(0), new(r.GetString(1)), r.GetString(2), r.GetString(3),
                r.Optional(4), r.GetString(5), r.GetBoolean(6), r.Date(7)), ws.Value, ids).ToLookup(r => r.ProjectId);
        var items = db.Query(Select + """
             AND project_id IN (SELECT value FROM json_each($1)) AND status <> 'Archived'
             ORDER BY project_id,created_at_utc,rowid
            """, Read, ws.Value, ids).ToLookup(i => i.ProjectId);
        var results = new List<WorkboardSnapshot>(bots.Count);
        foreach (var bot in bots)
        {
            ct.ThrowIfCancellationRequested();
            var attached = repos[bot.Project].ToList();
            // The focused workboard lazily persists legacy primary repos. A sidebar read stays read-only.
            if (attached.Count == 0 && !string.IsNullOrEmpty(bot.Path?.Trim(' ')))
                attached.Add(new("", bot.Project, "primary", bot.Path, null, "main", true, default));
            results.Add(new(bot.Project, bot.Slug, bot.Thread, attached, items[bot.Project].ToArray(), revision, null));
        }
        return results;
    }

    internal WorkboardSnapshot? Snapshot(WorkspaceId ws, ProjectId project)
    {
        using (var db = _store.OpenRead())
        using (db.ReadTransaction())
        {
            if (Bot(db, ws, project) is not { } bot) return null;
            // LiveProjectRepoStore.List also writes, even when the primary repo already exists.
            var repos = db.Query("""
                SELECT repo_id,alias,local_path,remote_url,default_branch,is_primary,created_at_utc
                FROM app_project_repos WHERE workspace_id=$0 AND project_id=$1 ORDER BY is_primary DESC,created_at_utc,rowid
                """, r => new ProjectRepoSummary(r.GetString(0), project, r.GetString(1), r.GetString(2), r.Optional(3),
                    r.GetString(4), r.GetBoolean(5), r.Date(6)), ws.Value, project.Value);
            if (repos.Count > 0 || string.IsNullOrEmpty(bot.Repo?.Trim(' ')))
                return Snapshot(db, bot, repos);
        }

        // Only legacy projects with a path and no repo rows need a write. Recheck under the writer lock.
        return _store.Write(db => Bot(db, ws, project) is { } bot ? Snapshot(db, bot, _repos.List(db, ws, project)) : null);
    }

    private static WorkboardSnapshot Snapshot(Unit db, LiveThread bot, List<ProjectRepoSummary> repos)
    {
        var items = db.Query(Select + " AND project_id=$1 ORDER BY created_at_utc,rowid", Read, bot.Workspace.Value, bot.Project.Value);
        var compacted = db.Number("""
            SELECT max(created_at_ms) FROM app_audit_log WHERE workspace_id=$0 AND target=$1 AND action='bot.compacted'
            """, bot.Workspace.Value, bot.Id.Value);
        return new(bot.Project, bot.Slug, bot.Id, repos, items, db.Revision(bot.Workspace),
            compacted == 0 ? null : DateTimeOffset.FromUnixTimeMilliseconds(compacted));
    }

    public WorkspaceId? BotWorkspace(ProjectId project, ThreadId thread)
    {
        using var db = _store.OpenRead();
        return db.Thread(thread.Value) is { Kind: ThreadKind.Bot } bot && bot.Project == project ? bot.Workspace : null;
    }

    internal WorkboardSnapshot AfterCompaction(WorkspaceId ws, ProjectId project, ThreadId thread) => _store.Write(db =>
    {
        if (Bot(db, ws, project) is not { } bot || bot.Id != thread) throw new KeyNotFoundException();
        db.Audit(ws, null, "Project Bot", "bot.compacted", thread.Value, _store.Now);
        return Snapshot(db, bot, _repos.List(db, ws, project));
    });

    private static void RequireEditor(ViewerContext viewer)
    {
        if (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator))
            throw new LiveCommandException("forbidden", 403);
    }

    private static string Goal(string value) =>
        !string.IsNullOrWhiteSpace(value) && value.Length <= 32000 && !value.Contains('\0')
            ? value.Trim() : throw new LiveCommandException("invalid_goal");

    private static string[] Targets(IReadOnlyList<string>? aliases, List<ProjectRepoSummary> repos)
    {
        var targets = aliases?.Distinct(StringComparer.Ordinal).ToArray() ?? [];
        if (targets.Any(alias => !repos.Exists(r => r.Alias == alias))) throw new LiveCommandException("unknown_repo");
        return targets;
    }

    private static bool Ready(Unit db, WorkspaceId ws, ProjectId project, IEnumerable<string> dependencies)
    {
        bool ready = true;
        foreach (var id in dependencies)
        {
            var status = db.Text("SELECT status FROM app_work_items WHERE workspace_id=$0 AND project_id=$1 AND work_item_id=$2",
                ws.Value, project.Value, id) ?? throw new LiveCommandException("unknown_dependency");
            ready &= status == nameof(WorkItemStatus.Done);
        }
        return ready;
    }

    internal sealed record Change(WorkItemSummary Item, string? Block = null);

    internal List<Change> Create(ViewerContext viewer, ProjectId project,
        Func<List<ProjectRepoSummary>, IEnumerable<CreateWorkItemRequest>> plan,
        string? delegationId = null, ThreadId? expectedBot = null, string? missionKey = null,
        IReadOnlyList<string>? ids = null) => _store.Write(db =>
    {
        RequireEditor(viewer);
        var ws = viewer.WorkspaceId;
        var bot = Bot(db, ws, project) ?? throw new KeyNotFoundException();
        if (expectedBot is { } caller && (bot.Id != caller || bot.Holder is not null))
            throw new LiveCommandException("delegation_unavailable", 403);
        if (missionKey is not null)
        {
            var existing = db.Query(Select + " AND project_id=$1 AND mission_id=$2 ORDER BY step_order",
                Read, ws.Value, project.Value, missionKey);
            if (existing.Count != 0)
                return existing.Select(static item => new Change(item)).ToList();
        }
        var repos = _repos.List(db, ws, project);
        List<Change> changes = [];
        foreach (var request in plan(repos))
        {
            var title = Required(request.Title, "title");
            var goal = Goal(request.Goal);
            var targets = Targets(request.TargetRepoAliases, repos);
            var dependencies = request.DependsOnWorkItemIds?.Distinct().ToArray() ?? [];
            bool ready = Ready(db, ws, project, dependencies);
            // Only an explicitly requested review pauses a new task. Its title is descriptive text.
            var reason = !request.RequiresApproval ? null
                : string.IsNullOrWhiteSpace(request.ApprovalReason) ? "Approval requested before work begins."
                : request.ApprovalReason;
            var status = reason is not null ? WorkItemStatus.NeedsYou :
                request.AutoSpawn ? WorkItemStatus.Queued : WorkItemStatus.Inbox;
            string? mission = request.MissionId is null ? null : Required(request.MissionId, "mission_id");
            string? name = mission is null ? null : Required(request.MissionTitle ?? title, "mission_title");
            int order = mission is null ? 0 : request.StepOrder;
            if (order < 0) throw new LiveCommandException("invalid_step_order");
            var fixedId = delegationId ?? ids?[changes.Count];
            var id = fixedId ?? Id("work");
            if (fixedId is not null && Find(db, viewer, id) is { } prior)
            {
                if (prior.ProjectId != project || prior.Title != title || prior.Goal != goal)
                    throw new LiveCommandException("delegation_slot_used", 409);
                changes.Add(new(prior));
                continue;
            }
            long now = _store.Now;
            db.Execute("""
                INSERT INTO app_work_items(work_item_id,workspace_id,project_id,title,goal,status,target_repos_json,
                  depends_on_json,requires_approval,approval_reason,mission_id,mission_title,step_order,revision,
                  created_at_utc,updated_at_utc,bot_thread_id,auto_spawn)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13,$13,$14,$15)
                """, id, ws.Value, project.Value, title, goal, status.ToString(), JsonSerializer.Serialize(targets),
                JsonSerializer.Serialize(dependencies), reason is not null, reason, mission, name, order, now, bot.Id.Value, request.AutoSpawn);
            db.Audit(viewer, "work_item.created", id, now);
            var item = Find(db, viewer, id)!;
            if (reason is not null) RequestApproval(db, viewer, bot, item, now);
            changes.Add(status == WorkItemStatus.Queued && ready ? Start(db, viewer, bot, item, repos) : new(item));
        }
        return changes;
    });

    private static void RequestApproval(Unit db, ViewerContext viewer, LiveThread bot, WorkItemSummary item, long now)
    {
        var id = "req-" + item.WorkItemId;
        db.Execute("""
            INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,revision,created_at_ms,updated_at_ms)
            VALUES($0,$1,$2,$3,'Approval',$4,$5,0,'Open',1,$6,$6)
            ON CONFLICT(id) DO UPDATE SET title=excluded.title,body=excluded.body,status='Open',claimed_by=NULL,
              claimed_by_name=NULL,resolution=NULL,revision=revision+1,updated_at_ms=excluded.updated_at_ms
            WHERE workspace_id=$1 AND project_id=$2
            """, id, viewer.WorkspaceId.Value, item.ProjectId.Value, bot.Id.Value, item.Title,
            $"{item.ApprovalReason}\n{item.Goal}\nRepos: {string.Join(", ", item.TargetRepoAliases)}", now);
        db.Audit(viewer, "needs_you.created", id, now);
    }

    private static bool Approved(Unit db, ViewerContext viewer, WorkItemSummary item) =>
        !item.RequiresApproval || db.Number("""
            SELECT EXISTS(SELECT 1 FROM app_needs_you WHERE workspace_id=$0 AND project_id=$1 AND id=$2
              AND status='Answered' AND resolution='Approved.' AND
              (SELECT action FROM app_audit_log WHERE workspace_id=$0 AND target=$2 ORDER BY id DESC LIMIT 1)='needs_you.approve')
            """, viewer.WorkspaceId.Value, item.ProjectId.Value, "req-" + item.WorkItemId) == 1;

    internal Change? Spawn(ViewerContext viewer, string id) => _store.Write(db =>
    {
        RequireEditor(viewer);
        if (Find(db, viewer, id) is not { } item) return null;
        if (item.WorkerThreadId is { } worker && item.Status != WorkItemStatus.Failed)
        {
            // Retry the same durable command if the provider was offline. LiveDispatch checks the
            // outbox again under its thread gate, so concurrent callers cannot submit it twice.
            var pending = item.Status == WorkItemStatus.Running ? db.Text("""
                SELECT message_id FROM app_pending_dispatches JOIN app_messages USING(message_id)
                WHERE workspace_id=$0 AND thread_id=$1 AND client_command_id=$2
                """, viewer.WorkspaceId.Value, worker.Value, id) : null;
            return new Change(item, pending);
        }
        if (item.Status is WorkItemStatus.Done or WorkItemStatus.Archived) return new Change(item);
        if (!Approved(db, viewer, item)) throw new LiveCommandException("approval_required", 409);
        if (!Ready(db, viewer.WorkspaceId, item.ProjectId, item.DependsOnWorkItemIds))
            throw new LiveCommandException("dependencies_pending", 409);
        return Start(db, viewer, Bot(db, viewer.WorkspaceId, item.ProjectId)!, item, _repos.List(db, viewer.WorkspaceId, item.ProjectId));
    });

    // Persist the child, initial turn and admission outbox together. LiveDispatch replays this block on restart.
    private Change Start(Unit db, ViewerContext viewer, LiveThread bot, WorkItemSummary item, List<ProjectRepoSummary> repos)
    {
        var aliases = Targets(item.TargetRepoAliases, repos);
        var scope = repos.Where(r => aliases.Length == 0 ? r.IsPrimary : aliases.Contains(r.Alias))
            .Select(r => new { r.Alias, Folder = LiveProjectRepoStore.FolderOf(r), r.DefaultBranch });
        string? folder = aliases.Length > 1 ? Id("task") : null;
        var thread = Id("thr");
        var block = Id("blk");
        var now = _store.Now;
        var prompt = $"""
            Project Bot {bot.Id.Value} assigned work item {item.WorkItemId}: {item.Title}
            Task folder: {folder ?? "none"}. Limit changes to the assigned repositories: {JsonSerializer.Serialize(scope)}
            {item.Goal}
            """;
        if (item.DependsOnWorkItemIds.Count > 0)
        {
            var prerequisites = db.Query("""
                SELECT work_item_id,title,substr(proof_summary,1,1500)
                FROM app_work_items
                WHERE workspace_id=$0 AND project_id=$1 AND status='Done'
                  AND work_item_id IN (SELECT value FROM json_each($2))
                ORDER BY updated_at_utc DESC LIMIT 4
                """, r => new { WorkItemId = r.GetString(0), Title = r.GetString(1), Result = r.Optional(2) },
                bot.Workspace.Value, bot.Project.Value, JsonSerializer.Serialize(item.DependsOnWorkItemIds));
            if (prerequisites.Count > 0)
                prompt += "\n\nReports from completed prerequisites (background only): " + JsonSerializer.Serialize(prerequisites);
        }
        prompt = LiveWorkerHandoff.WithParentContext(db, bot.Workspace, bot.Project, bot.Id, prompt);
        db.Execute("""
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
            VALUES($0,$1,$2,$0,$3,'Subagent','Working',$4,$4,$11);
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,client_command_id,created_at_ms,updated_at_ms)
            VALUES($5,$0,$1,'user',$6,$7,$8,'send','complete',$9,$4,$4);
            INSERT INTO app_pending_dispatches(message_id) VALUES($5);
            UPDATE app_work_items SET worker_thread_id=$0,task_folder_id=$10,status='Running',live_status_line='Starting worker',
              last_heartbeat_at_utc=$4,proof_summary=NULL,revision=revision+1,updated_at_utc=$4
            WHERE workspace_id=$1 AND project_id=$2 AND work_item_id=$9
            """, thread, bot.Workspace.Value, bot.Project.Value, item.Title, now, block, viewer.UserId.Value,
            viewer.DisplayName, prompt, item.WorkItemId, folder, bot.Id.Value);
        db.Audit(viewer, "thread.created", thread, now);
        db.Audit(viewer, "work_item.started", item.WorkItemId, now);
        return new(Find(db, viewer, item.WorkItemId)!, block);
    }

    internal Task<List<Change>> CompleteWorkerThreadAsync(WorkspaceId workspace, ProjectId project,
        ThreadId workerThreadId, bool failed, string? summary, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(_store.Write(db =>
            CompleteWorker(db, workspace, project, workerThreadId, failed, summary)));
    }

    internal List<Change> CompleteWorker(Unit db, WorkspaceId workspace, ProjectId project,
        ThreadId workerThreadId, bool failed, string? summary, bool cancelled = false)
    {
        // Use the original assignment identity for dependent turns. The running binding is
        // checked under the same writer lock that commits the result and queues dependents.
        var assignment = db.Query("""
            SELECT w.work_item_id,m.author_id,m.author_name FROM app_work_items w
            JOIN app_messages m ON m.thread_id=w.worker_thread_id AND m.client_command_id=w.work_item_id
            WHERE w.workspace_id=$0 AND w.project_id=$1 AND w.worker_thread_id=$2 AND w.status='Running'
              AND m.role='user' AND m.workspace_id=w.workspace_id
            """, r => new { Id = r.GetString(0), User = r.GetString(1), Name = r.GetString(2) },
            workspace.Value, project.Value, workerThreadId.Value).SingleOrDefault();
        if (assignment is null) return [];
        var actor = new ViewerContext(new(assignment.User), assignment.Name, assignment.User, workspace, WorkspaceRole.Viewer);
        var status = failed ? WorkItemStatus.Failed : WorkItemStatus.Done;
        return Update(db, actor, assignment.Id,
            new(status, ProofSummary: summary, LiveStatusLine: cancelled ? "Cancelled" : status.ToString()),
            workerOutcome: true, cancelled: cancelled);
    }

    internal List<Change> Update(ViewerContext viewer, string id, UpdateWorkItemRequest patch, ProjectId? project = null)
    {
        RequireEditor(viewer);
        return _store.Write(db =>
        {
            return Update(db, viewer, id, patch, directBotProject: project);
        });
    }

    private List<Change> Update(Unit db, ViewerContext viewer, string id, UpdateWorkItemRequest patch, bool workerOutcome = false, bool cancelled = false, ProjectId? directBotProject = null)
    {
        List<Change> changes = [];
        if (Find(db, viewer, id) is not { } item) return changes;
        if (directBotProject is { } projectScope)
        {
            if (item.ProjectId != projectScope)
                throw new LiveCommandException("unknown_step", 404);
            if (item.WorkerThreadId is not null)
                throw new LiveCommandException("worker_scope_managed", 409);
            if (item.Status == patch.Status && item.ProofSummary == patch.ProofSummary)
                return [new(item)];
            if (item.Status is WorkItemStatus.Done or WorkItemStatus.Archived)
                throw new LiveCommandException("finished_step", 409);
        }

        if (patch.ExpectedRevision is { } expected && expected != item.Revision)
            throw new InvalidOperationException("revision_conflict");

        var ws = viewer.WorkspaceId;
        var project = item.ProjectId;
        var bot = Bot(db, ws, project)!;
        var repos = _repos.List(db, ws, project);
        var title = patch.Title is null ? item.Title : Required(patch.Title, "title");
        var goal = patch.Goal is null ? item.Goal : Goal(patch.Goal);
        var targets = patch.TargetRepoAliases is null ? item.TargetRepoAliases : Targets(patch.TargetRepoAliases, repos);
        var status = patch.Status ?? item.Status;
        if (!Enum.IsDefined(status)) throw new LiveCommandException("invalid_status");
        if (patch.WorkerThreadId is { } worker && worker != item.WorkerThreadId ||
            patch.TaskFolderId is { } folder && folder != item.TaskFolderId)
            throw new LiveCommandException("worker_scope_managed", 409);
        // Mission completion is derived exclusively from Done steps. An archive cannot hide a required step.
        if (item.MissionId is not null && status == WorkItemStatus.Archived)
            throw new LiveCommandException("required_mission_step", 409);

        bool scopeChanged = title != item.Title || goal != item.Goal || !targets.SequenceEqual(item.TargetRepoAliases);
        var reason = item.ApprovalReason;
        if (scopeChanged)
        {
            if (item.WorkerThreadId is not null && (item.RequiresApproval ||
                goal != item.Goal || !targets.SequenceEqual(item.TargetRepoAliases)))
                throw new LiveCommandException("worker_scope_managed", 409);
            if (reason is not null) status = WorkItemStatus.NeedsYou;
        }
        if (!workerOutcome && status != WorkItemStatus.NeedsYou && !Approved(db, viewer, item))
            throw new LiveCommandException("approval_required", 409);
        if (!workerOutcome && (status is WorkItemStatus.Running or WorkItemStatus.Done) && !Ready(db, ws, project, item.DependsOnWorkItemIds))
            throw new LiveCommandException("dependencies_pending", 409);
        var now = _store.Now;
        var line = patch.LiveStatusLine is null ? item.LiveStatusLine : Required(patch.LiveStatusLine, "status_line", 500);
        db.Execute("""
            UPDATE app_work_items SET title=$3,goal=$4,status=$5,target_repos_json=$6,proof_summary=$7,
              live_status_line=$8,requires_approval=$9,approval_reason=$10,revision=revision+1,updated_at_utc=$11,
              last_heartbeat_at_utc=CASE WHEN $12 THEN $11 ELSE last_heartbeat_at_utc END
            WHERE workspace_id=$0 AND project_id=$1 AND work_item_id=$2
            """, ws.Value, project.Value, id, title, goal, status.ToString(), JsonSerializer.Serialize(targets),
            patch.ProofSummary ?? item.ProofSummary, line, reason is not null, reason, now, patch.LiveStatusLine is not null);
        db.Audit(viewer, "work_item.updated", id, now);
        var updated = Find(db, viewer, id)!;
        if (scopeChanged && reason is not null) RequestApproval(db, viewer, bot, updated, now);
        bool starting = directBotProject is null && status == WorkItemStatus.Running && (item.WorkerThreadId is null || item.Status == WorkItemStatus.Failed);
        if (!starting && item.WorkerThreadId is { } existing && status != item.Status)
        {
            var state = status switch
            {
                WorkItemStatus.Running => ThreadStatus.Working,
                WorkItemStatus.NeedsYou => ThreadStatus.Waiting,
                WorkItemStatus.Failed when !cancelled => ThreadStatus.Failed,
                _ => ThreadStatus.Idle
            };
            db.Execute("""
                UPDATE app_threads SET status=$3,updated_at_ms=$4 WHERE workspace_id=$0 AND project_id=$1 AND thread_id=$2
                """, ws.Value, project.Value, existing.Value, state.ToString(), now);
            if (status != WorkItemStatus.Running)
                db.Execute("""
                    DELETE FROM app_pending_dispatches WHERE message_id IN
                    (SELECT message_id FROM app_messages WHERE workspace_id=$0 AND thread_id=$1 AND client_command_id=$2)
                    """, ws.Value, existing.Value, id);
        }
        changes.Add(starting
            ? Start(db, viewer, bot, updated, repos) : new(updated));
        if (status == WorkItemStatus.Done && item.Status != status)
        {
            var waiting = db.Query(Select + """
                 AND project_id=$1 AND auto_spawn=1 AND status='Queued' AND worker_thread_id IS NULL
                 AND EXISTS(SELECT 1 FROM json_each(depends_on_json) WHERE value=$2)
                """, Read, ws.Value, project.Value, id);
            foreach (var next in waiting)
                if (Ready(db, ws, project, next.DependsOnWorkItemIds) && Approved(db, viewer, next) &&
                    next.TargetRepoAliases.All(a => repos.Exists(r => r.Alias == a)))
                    changes.Add(Start(db, viewer, bot, next, repos));
        }
        return changes;
    }

    public Task<WorkItemSummary?> UpdateHeartbeatAsync(ViewerContext viewer, string workItemId, string statusLine,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        RequireEditor(viewer);
        var line = Required(statusLine, "status_line", 500);
        return Task.FromResult(_store.Write(db =>
        {
            var now = _store.Now;
            if (db.Execute("""
                UPDATE app_work_items SET live_status_line=$2,last_heartbeat_at_utc=$3,updated_at_utc=$3,revision=revision+1
                WHERE workspace_id=$0 AND work_item_id=$1 AND status='Running' AND worker_thread_id IS NOT NULL
                """, viewer.WorkspaceId.Value, workItemId, line, now) == 0)
            {
                if (Find(db, viewer, workItemId) is null) return null;
                throw new LiveCommandException("worker_not_running", 409);
            }
            db.Audit(viewer, "work_item.heartbeat", workItemId, now);
            return Find(db, viewer, workItemId);
        }));
    }
}
