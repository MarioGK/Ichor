using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

/// <summary>
/// Live SQLite implementation of <see cref="INoeProjectThreadTreeService"/>. Builds the workspace-scoped
/// <c>Project Bot → Agents → Child Threads</c> hierarchy and spawns new agent or nested child threads.
/// </summary>
public sealed class LiveProjectThreadTreeService(
    SqliteLiveWorkspaceStore store,
    INoeRealtimeBroker? broker = null,
    ILogger<LiveProjectThreadTreeService>? logger = null,
    IServiceProvider? services = null) : INoeProjectThreadTreeService
{
    private const int MaxTitleChars = 200;
    private const int MaxPromptChars = 32_000;

    private sealed record ThreadRow(
        ThreadId ThreadId,
        ThreadId? ParentThreadId,
        string Title,
        ThreadKind Kind,
        ThreadStatus Status,
        DateTimeOffset UpdatedAt);

    private sealed record WorkItemLink(
        string WorkItemId,
        string? LiveStatusLine,
        IReadOnlyList<string> TargetRepoAliases);

    public Task<ProjectThreadTreeProjection?> GetTreeAsync(
        ViewerContext viewer,
        ProjectId projectId,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ct.ThrowIfCancellationRequested();

        var tree = store.Read(db => ReadTree(db, viewer.WorkspaceId, projectId));
        return Task.FromResult(tree);
    }

    // All other project threads are descendants, including legacy or cyclic rows that
    // ReadTree reattaches to the bot. Missing or inaccessible projects have no badge.
    internal int GetWorkerCount(ViewerContext viewer, ProjectId projectId) =>
        store.Read(db => checked((int)db.Number("""
            SELECT count(*) FROM app_threads t
            WHERE t.workspace_id=$0 AND t.project_id=$1 AND t.kind!='Bot'
              AND EXISTS (SELECT 1 FROM app_threads b JOIN app_projects p
                ON p.workspace_id=b.workspace_id AND p.project_id=b.project_id
                WHERE b.workspace_id=$0 AND b.project_id=$1 AND b.kind='Bot')
            """, viewer.WorkspaceId.Value, projectId.Value)));

    // Search uses the work item's live status and repository aliases. Only the
    // inspector needs per-thread transcript sizes, which scale with message history.
    internal ProjectThreadTreeProjection? GetSidebarTree(ViewerContext viewer, ProjectId projectId) =>
        store.Read(db => ReadTree(db, viewer.WorkspaceId, projectId, includeMessageCounts: false));

    /// <summary>One agent thread of the workspace with its task and last words, newest first.</summary>
    internal sealed record AgentRow(
        ThreadId ThreadId, ProjectId ProjectId, ThreadId? ParentThreadId, string Title, ThreadKind Kind, ThreadStatus Status,
        DateTimeOffset CreatedAt, DateTimeOffset UpdatedAt, string? WorkStatus, string? Goal, string? LiveStatusLine,
        IReadOnlyList<string> Repos, string? LastText);

    /// <summary>Every agent of the workspace in one read, so an overview does not load a tree per project.</summary>
    internal IReadOnlyList<AgentRow> GetAgents(ViewerContext viewer, int limit = 400) => store.Read(db =>
    {
        bool hasWork = db.Number("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='app_work_items')") == 1;
        string work = hasWork
            ? "w.status,w.goal,w.live_status_line,w.target_repos_json"
            : "NULL,NULL,NULL,NULL";
        string join = hasWork
            ? "LEFT JOIN app_work_items w ON w.worker_thread_id=t.thread_id AND w.workspace_id=t.workspace_id"
            : "";
        return db.Query($"""
            SELECT t.thread_id,t.project_id,t.parent_thread_id,t.title,t.kind,t.status,t.created_at_ms,t.updated_at_ms,{work},
              (SELECT substr(m.markdown,1,400) FROM app_messages m
               WHERE m.thread_id=t.thread_id AND m.role!='user' AND m.status IN ('complete','streaming','failed')
                 AND m.kind!='aside' AND m.markdown!='' ORDER BY m.seq DESC LIMIT 1)
            FROM app_threads t {join}
            WHERE t.workspace_id=$0 AND t.kind!='Bot'
            ORDER BY t.updated_at_ms DESC,t.thread_id LIMIT $1
            """,
            r => new AgentRow(new(r.GetString(0)), new(r.GetString(1)), r.Optional(2) is { } parent ? new ThreadId(parent) : null,
                r.GetString(3), Enum.Parse<ThreadKind>(r.GetString(4)), Enum.Parse<ThreadStatus>(r.GetString(5)), r.Date(6), r.Date(7),
                r.Optional(8), r.Optional(9), r.Optional(10), ParseRepoAliases(r.Optional(11)), r.Optional(12)),
            viewer.WorkspaceId.Value, limit).ToArray();
    });

    public async Task<ProjectThreadTreeNode?> SpawnChildThreadAsync(
        ViewerContext viewer,
        ProjectId projectId,
        SpawnProjectThreadRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ArgumentNullException.ThrowIfNull(request);
        ct.ThrowIfCancellationRequested();

        if (viewer.Role is not (WorkspaceRole.Owner or WorkspaceRole.Collaborator))
            throw new LiveCommandException("forbidden", 403);

        string title = LiveWorkspaceMutator.Required(request.Title, "title", MaxTitleChars);
        if (!Enum.IsDefined(request.Kind))
            throw new LiveCommandException("invalid_kind", 400);

        ThreadKind kind = request.Kind == ThreadKind.Bot ? ThreadKind.Subagent : request.Kind;

        string? initialPrompt = null;
        if (request.InitialPrompt is not null)
        {
            string trimmed = request.InitialPrompt.Trim();
            if (trimmed.Length > MaxPromptChars || trimmed.Contains('\0'))
                throw new LiveCommandException("invalid_prompt", 400);
            if (trimmed.Length > 0)
                initialPrompt = trimmed;
        }

        var dispatch = initialPrompt is null ? null : services?.GetService<LiveDispatch>();
        bool configured = services is null || dispatch is not null &&
            await dispatch.ConfiguredAsync(viewer.WorkspaceId, ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        string? initialBlock = null;
        ProjectThreadTreeNode? created = store.Write(db =>
        {
            string? slug = db.Text(
                "SELECT slug FROM app_projects WHERE workspace_id=$0 AND project_id=$1",
                viewer.WorkspaceId.Value,
                projectId.Value);
            if (slug is null)
                return null;

            string? botThreadValue = db.Text(
                "SELECT thread_id FROM app_threads WHERE workspace_id=$0 AND project_id=$1 AND kind='Bot'",
                viewer.WorkspaceId.Value,
                projectId.Value);
            if (botThreadValue is null)
                return null;

            var botThreadId = new ThreadId(botThreadValue);
            ThreadId parentId;
            if (request.ParentThreadId is { } requestedParent)
            {
                string? existingParent = db.Text(
                    "SELECT thread_id FROM app_threads WHERE workspace_id=$0 AND project_id=$1 AND thread_id=$2",
                    viewer.WorkspaceId.Value,
                    projectId.Value,
                    requestedParent.Value);
                if (existingParent is null)
                    throw new LiveCommandException("parent_thread_not_found", 404);
                parentId = requestedParent;
            }
            else
            {
                parentId = botThreadId;
            }

            if (initialPrompt is not null && !configured)
                throw new LiveCommandException("Configure a model in workspace Settings to start a thread with a prompt.", 409);

            int depth = ComputeChildDepth(db, viewer.WorkspaceId, projectId, botThreadId, parentId);
            var threadId = new ThreadId(LiveWorkspaceMutator.Id("thr"));
            var status = initialPrompt is not null ? ThreadStatus.Working : ThreadStatus.Idle;
            long now = store.Now;

            db.Execute("""
                INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
                VALUES($0,$1,$2,$0,$3,$4,$5,$6,$6,$7)
                """,
                threadId.Value,
                viewer.WorkspaceId.Value,
                projectId.Value,
                title,
                kind.ToString(),
                status.ToString(),
                now,
                parentId.Value);

            int messageCount = 0;
            if (initialPrompt is not null)
            {
                string messageId = LiveWorkspaceMutator.Id("blk");
                db.Execute("""
                    INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,'user',$3,$4,$5,'send','complete',$6,$6);
                    INSERT INTO app_pending_dispatches(message_id) VALUES($0);
                    """,
                    messageId,
                    threadId.Value,
                    viewer.WorkspaceId.Value,
                    viewer.UserId.Value,
                    viewer.DisplayName,
                    LiveWorkerHandoff.WithParentContext(db, viewer.WorkspaceId, projectId, parentId, initialPrompt),
                    now);
                initialBlock = messageId;
                messageCount = 1;
            }

            db.Audit(viewer, "thread.spawned", threadId.Value, now, $"parent={parentId.Value};kind={kind}");

            return new ProjectThreadTreeNode(
                threadId,
                parentId,
                title,
                kind,
                status,
                depth,
                WorkItemId: null,
                LiveStatusLine: null,
                TargetRepoAliases: [],
                MessageCount: messageCount,
                UpdatedAt: DateTimeOffset.FromUnixTimeMilliseconds(now),
                Children: []);
        });

        if (created is not null && broker is not null)
        {
            try
            {
                await broker.PublishLocalAsync(
                    new NoeRealtimeEvent(
                        0,
                        "thread.tree.updated",
                        viewer.WorkspaceId,
                        projectId,
                        created.ThreadId,
                        JsonSerializer.Serialize(created, NoeJsonConventions.Options),
                        created.UpdatedAt),
                    ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException && !ct.IsCancellationRequested)
            {
                logger?.LogWarning(ex, "Failed to publish thread.tree.updated for thread {ThreadId}", created.ThreadId);
            }
        }

        if (created is not null && dispatch is not null && initialBlock is not null)
            await dispatch.SubmitAsync(created.ThreadId.Value, initialBlock, ct).ConfigureAwait(false);

        return created;
    }

    internal static ProjectId? ResolveProjectIdBySlug(SqliteLiveWorkspaceStore store, WorkspaceId workspaceId, string slug)
    {
        if (string.IsNullOrWhiteSpace(slug))
            return null;

        return store.Read(db =>
            db.Text(
                "SELECT project_id FROM app_projects WHERE workspace_id=$0 AND slug=$1",
                workspaceId.Value,
                slug.Trim()) is { } id
                ? new ProjectId(id)
                : (ProjectId?)null);
    }

    private static ProjectThreadTreeProjection? ReadTree(Unit db, WorkspaceId workspaceId, ProjectId projectId, bool includeMessageCounts = true)
    {
        string? slug = db.Text(
            "SELECT slug FROM app_projects WHERE workspace_id=$0 AND project_id=$1",
            workspaceId.Value,
            projectId.Value);
        if (slug is null)
            return null;

        var rows = db.Query("""
            SELECT thread_id,parent_thread_id,title,kind,status,updated_at_ms
            FROM app_threads
            WHERE workspace_id=$0 AND project_id=$1
            ORDER BY updated_at_ms DESC,thread_id ASC
            """,
            r => new ThreadRow(
                new ThreadId(r.GetString(0)),
                r.Optional(1) is { } parent ? new ThreadId(parent) : null,
                r.GetString(2),
                Enum.Parse<ThreadKind>(r.GetString(3)),
                Enum.Parse<ThreadStatus>(r.GetString(4)),
                r.Date(5)),
            workspaceId.Value,
            projectId.Value);

        ThreadRow? botRow = rows.FirstOrDefault(static r => r.Kind == ThreadKind.Bot);
        if (botRow is null)
            return null;

        var messageCounts = new Dictionary<string, int>(StringComparer.Ordinal);
        if (includeMessageCounts)
        {
            foreach (var entry in db.Query("""
                SELECT m.thread_id,COUNT(*)
                FROM app_messages m
                JOIN app_threads t ON m.workspace_id=t.workspace_id AND m.thread_id=t.thread_id
                WHERE m.workspace_id=$0 AND t.project_id=$1
                GROUP BY m.thread_id
                """,
                r => (ThreadId: r.GetString(0), Count: (int)r.GetInt64(1)),
                workspaceId.Value,
                projectId.Value))
            {
                messageCounts[entry.ThreadId] = entry.Count;
            }
        }

        var workLinks = new Dictionary<string, WorkItemLink>(StringComparer.Ordinal);
        bool hasWorkItems = db.Number("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='app_work_items')") == 1;
        if (hasWorkItems)
        {
            foreach (var entry in db.Query("""
                SELECT worker_thread_id,work_item_id,live_status_line,target_repos_json
                FROM app_work_items
                WHERE workspace_id=$0 AND project_id=$1 AND worker_thread_id IS NOT NULL
                """,
                r => (
                    WorkerThreadId: r.GetString(0),
                    Link: new WorkItemLink(
                        r.GetString(1),
                        r.Optional(2),
                        ParseRepoAliases(r.Optional(3)))),
                workspaceId.Value,
                projectId.Value))
            {
                workLinks[entry.WorkerThreadId] = entry.Link;
            }
        }

        var rowsById = rows.ToDictionary(static r => r.ThreadId.Value, StringComparer.Ordinal);
        var effectiveParents = new Dictionary<string, string>(StringComparer.Ordinal);

        foreach (var row in rows)
        {
            if (row.ThreadId == botRow.ThreadId)
                continue;

            string? rawParent = row.ParentThreadId?.Value;
            if (rawParent is null || rawParent == row.ThreadId.Value || !rowsById.ContainsKey(rawParent))
                effectiveParents[row.ThreadId.Value] = botRow.ThreadId.Value;
            else
                effectiveParents[row.ThreadId.Value] = rawParent;
        }

        // Break any cycles among non-Bot threads so every thread is reachable from the Project Bot.
        foreach (var row in rows)
        {
            if (row.ThreadId == botRow.ThreadId)
                continue;

            var seen = new HashSet<string>(StringComparer.Ordinal) { row.ThreadId.Value };
            string current = effectiveParents[row.ThreadId.Value];
            while (current != botRow.ThreadId.Value)
            {
                if (!seen.Add(current) || !effectiveParents.TryGetValue(current, out string? next))
                {
                    effectiveParents[row.ThreadId.Value] = botRow.ThreadId.Value;
                    break;
                }

                current = next;
            }
        }

        var childrenByParent = new Dictionary<string, List<ThreadRow>>(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            if (row.ThreadId == botRow.ThreadId)
                continue;

            string parentKey = effectiveParents[row.ThreadId.Value];
            if (!childrenByParent.TryGetValue(parentKey, out var list))
            {
                list = [];
                childrenByParent[parentKey] = list;
            }

            list.Add(row);
        }

        var visited = new HashSet<string>(StringComparer.Ordinal);
        ProjectThreadTreeNode BuildNode(ThreadRow row, ThreadId? parentId, int depth)
        {
            visited.Add(row.ThreadId.Value);

            var children = new List<ProjectThreadTreeNode>();
            if (childrenByParent.TryGetValue(row.ThreadId.Value, out var childRows))
            {
                foreach (var child in childRows)
                {
                    if (visited.Contains(child.ThreadId.Value))
                        continue;
                    children.Add(BuildNode(child, row.ThreadId, depth + 1));
                }
            }

            workLinks.TryGetValue(row.ThreadId.Value, out var link);
            messageCounts.TryGetValue(row.ThreadId.Value, out int msgCount);

            return new ProjectThreadTreeNode(
                row.ThreadId,
                parentId,
                row.Title,
                row.Kind,
                row.Status,
                depth,
                link?.WorkItemId,
                link?.LiveStatusLine,
                link?.TargetRepoAliases ?? [],
                msgCount,
                row.UpdatedAt,
                children);
        }

        ProjectThreadTreeNode botNode = BuildNode(botRow, null, 0);
        int agentCount = botNode.Children.Count;
        int activeAgentCount = botNode.Children.Count(static c => c.Status is ThreadStatus.Working or ThreadStatus.Waiting);
        int totalThreadCount = CountDescendants(botNode);

        return new ProjectThreadTreeProjection(
            projectId,
            slug,
            botRow.ThreadId,
            agentCount,
            activeAgentCount,
            totalThreadCount,
            [botNode]);
    }

    private static int CountDescendants(ProjectThreadTreeNode node)
    {
        int total = 0;
        foreach (var child in node.Children)
            total += 1 + CountDescendants(child);
        return total;
    }

    private static int ComputeChildDepth(
        Unit db,
        WorkspaceId workspaceId,
        ProjectId projectId,
        ThreadId botThreadId,
        ThreadId parentId)
    {
        if (parentId == botThreadId)
            return 1;

        var parents = db.Query("""
            SELECT thread_id,parent_thread_id
            FROM app_threads
            WHERE workspace_id=$0 AND project_id=$1
            """,
            r => (Id: r.GetString(0), Parent: r.Optional(1)),
            workspaceId.Value,
            projectId.Value)
            .ToDictionary(static x => x.Id, static x => x.Parent, StringComparer.Ordinal);

        int depth = 1;
        var seen = new HashSet<string>(StringComparer.Ordinal);
        string? current = parentId.Value;
        while (current is not null && current != botThreadId.Value && seen.Add(current))
        {
            depth++;
            if (!parents.TryGetValue(current, out string? next) || next is null)
                break;
            current = next;
        }

        return depth;
    }

    private static IReadOnlyList<string> ParseRepoAliases(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
            return [];
        try
        {
            return JsonSerializer.Deserialize<string[]>(json) ?? [];
        }
        catch (JsonException)
        {
            return [];
        }
    }
}
