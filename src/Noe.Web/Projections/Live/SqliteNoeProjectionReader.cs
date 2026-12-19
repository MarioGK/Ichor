using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Noe.Web.Pages.Host;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Middleware;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Pty;
using Noe.Web.Streaming;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

public sealed partial class SqliteNoeProjectionReader(SqliteLiveWorkspaceStore store, IServiceProvider services) : INoeRichProjectionReader
{
    private HttpContext? Http => services.GetService<IHttpContextAccessor>()?.HttpContext;
    private Principal? Actor => Http?.Items[typeof(SqliteNoeProjectionReader)] as Principal ?? Http?.GetNoePrincipal();
    // The synchronous rich interface omits workspace. Never infer it from another request on this singleton.
    private WorkspaceId? Scope => Actor?.WorkspaceId ?? (Http is { } http
        ? services.GetService<NoeSseViewerResolver>()?.ResolveIdentity(http)?.WorkspaceId : null);
    private DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(store.Now);

    private static List<NeedsYouSummary> Requests(Unit db, WorkspaceId ws, string? thread = null) =>
        db.Query("""
            SELECT n.id,n.project_id,p.slug,n.thread_id,n.kind,n.status,n.title,n.body,n.urgency,n.claimed_by,n.created_at_ms,n.revision
            FROM app_needs_you n JOIN app_projects p ON n.project_id=p.project_id
            WHERE n.workspace_id=$0 AND ($1 IS NULL OR n.thread_id=$1)
            ORDER BY n.urgency DESC,n.updated_at_ms DESC
            """, r => new NeedsYouSummary(new(r.GetString(0)), new(r.GetString(1)), r.GetString(2), r.Optional(3) is { } id ? new ThreadId(id) : null,
                Enum.Parse<NeedsYouKind>(r.GetString(4)), Enum.Parse<NeedsYouState>(r.GetString(5)), r.GetString(6), r.GetString(7),
                r.GetBoolean(8), r.Optional(9) is { } user ? new UserId(user) : null, r.Date(10), Revision: r.GetInt64(11)), ws.Value, thread);

    public ValueTask<SidebarProjection> GetSidebarAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.Open();
        long rev = db.Revision(workspaceId);
        var requests = Requests(db, workspaceId);
        bool frozen = db.Setting(workspaceId, "policy.frozen") == "true";
        var counts = requests.Where(x => x.State is NeedsYouState.Open or NeedsYouState.Claimed).CountBy(x => x.ProjectId).ToDictionary();
        var projects = db.Query("""
            SELECT p.project_id,p.slug,p.name,p.accent,t.thread_id,t.status,p.updated_at_ms
            FROM app_projects p JOIN app_threads t ON t.project_id=p.project_id AND t.kind='Bot'
            WHERE p.workspace_id=$0 ORDER BY p.updated_at_ms DESC,p.slug
            """, r => new ProjectBotSummary(new(r.GetString(0)), r.GetString(1), r.GetString(2), r.GetString(3), new(r.GetString(4)),
                Enum.Parse<ThreadStatus>(r.GetString(5)), 0, counts.GetValueOrDefault(new(r.GetString(0))), 0, frozen, rev, r.Date(6)), workspaceId.Value);
        int Count(string status) => (int)db.Number("SELECT count(*) FROM app_threads WHERE workspace_id=$0 AND status=$1", workspaceId.Value, status);
        return ValueTask.FromResult(new SidebarProjection(projects, requests, Count("Working"), Count("Failed"), LocalAvailable ? 1 : 0, 0, rev));
    }

    public async ValueTask<ShellProjection> GetShellAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        var sidebar = await GetSidebarAsync(workspaceId, ct);
        var (name, mode, _) = Workspace(workspaceId);
        return new(workspaceId, name, sidebar.Revision, sidebar, sidebar.Projects.Sum(p => p.OpenNeedsYouCount),
             services.GetService<IAuthorityLog>()?.IsAuthority == true, mode, await GetPresenceAsync(workspaceId, null, ct));
    }

    public ValueTask<ChatPageProjection?> GetChatPageAsync(ProjectId projectId, ThreadId threadId, long? beforeSeq = null,
        int limit = 100, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.Open();
        if (db.Thread(threadId.Value, Scope) is not { } t || t.Project != projectId) return ValueTask.FromResult<ChatPageProjection?>(null);
        if (services.GetService<NoeDemoState>() is { } viewState)
        {
            if (t.Holder is not null) viewState.SetTakeover(threadId, new(t.Holder), true);
            else if (viewState.IsTakenOver(threadId, out var holder)) viewState.SetTakeover(threadId, holder, false);
        }
        int count = Math.Clamp(limit, 1, 500);
        long revision = db.Revision(t.Workspace);
        var rows = db.Query("""
            SELECT message_id,seq,role,author_name,markdown,status,kind,created_at_ms FROM app_messages
            WHERE thread_id=$0 AND seq<$1 AND status IN ('complete','streaming','failed')
            AND (kind!='aside' OR $3 OR author_id=$4) ORDER BY seq DESC LIMIT $2
            """, r => new MessageBlockProjection(r.GetString(0), r.GetInt64(1), r.GetString(2), r.GetString(3), r.GetString(4), null,
                r.GetString(5) == "streaming", r.GetString(6) == "aside", r.GetString(5) != "streaming", r.Date(7), revision),
            threadId.Value, beforeSeq ?? long.MaxValue, count + 1, Actor?.WorkspaceRole == WorkspaceRole.Owner, Actor?.UserId?.Value);
        bool more = rows.Count > count;
        if (more) rows.RemoveAt(count);
        rows.Reverse();
        var crew = db.Query("""
            SELECT thread_id,title,kind,status,updated_at_ms FROM app_threads WHERE project_id=$0 AND kind IN ('Specialist','Subagent')
            """, r => new CrewMemberSummary(new(r.GetString(0)), r.GetString(2), r.GetString(1), "", Enum.Parse<ThreadStatus>(r.GetString(3)),
                0, 0, 0, r.Date(4)), projectId.Value);
        return ValueTask.FromResult<ChatPageProjection?>(new(projectId, t.Slug, threadId, t.Title, t.Kind, t.Status, t.Visibility, OwnerEpoch.New(),
            rows, crew, [], null, new("thread", t.Title, null, [], crew, revision), rows.LastOrDefault()?.Seq ?? 0, revision, more));
    }

    // Drafts are private composer state. Keep them out of transcript pagination, search and snapshots.
    private NoeMainModel WithQueuedDrafts(NoeMainModel main, ThreadId thread, ViewerContext viewer)
    {
        using var db = store.Open();
        var rows = db.Query("""
            SELECT message_id,client_command_id,markdown,kind FROM app_messages
            WHERE workspace_id=$0 AND thread_id=$1 AND author_id=$2 AND status='queued' ORDER BY seq
            """, r => new { Block = r.GetString(0), Command = r.Optional(1), Text = r.GetString(2), Aside = r.GetString(3) == "aside" },
            viewer.WorkspaceId.Value, thread.Value, viewer.UserId.Value);
        var json = JsonSerializer.Serialize(rows.Select(row => new
        {
            messageId = row.Block,
            clientCommandId = row.Command ?? row.Block,
            threadId = thread.Value,
            text = row.Text,
            aside = row.Aside,
            attachments = db.Attachments(row.Block).Select(a => new { id = a.Id, name = a.Name, sha256 = a.Digest, size = a.Size, contentType = a.ContentType }),
        }));
        return main with { Content = builder =>
        {
            builder.AddContent(0, main.Content);
            builder.OpenElement(1, "span");
            builder.AddAttribute(2, "hidden", true);
            builder.AddAttribute(3, "data-queued-drafts", json);
            builder.AddAttribute(4, "data-init", "customElements.whenDefined('noe-composer').then(() => el.closest('main')?.querySelector('noe-composer')?.setQueuedMessages(JSON.parse(el.dataset.queuedDrafts)))");
            builder.AddAttribute(5, "data-on:noe-queue-action__window",
                "['discard','edit'].includes(evt.detail.action) && @post('/cmd/threads/' + encodeURIComponent(evt.detail.item.threadId) + '/queue/' + encodeURIComponent(evt.detail.item.clientCommandId) + '/discard', {payload:{}})");
            builder.CloseElement();
        } };
    }

    public SeededChatEnrichment? GetChatEnrichment(ThreadId threadId)
    {
        using var db = store.Open();
        if (db.Thread(threadId.Value, Scope) is not { } t) return null;
        return new(threadId, t.Accent, null, 0, 0, null, null, new Dictionary<string, SeededMessageMeta>(),
            new Dictionary<string, SeededSwarmDetail>(), null, Requests(db, t.Workspace, threadId.Value));
    }

    public SeededNeedsYouMeta? GetNeedsYouMeta(RequestId requestId)
    {
        using var db = store.Open();
        return db.Query("""
            SELECT claimed_by_name,resolution FROM app_needs_you WHERE id=$0 AND ($1 IS NULL OR workspace_id=$1)
            """, r => new SeededNeedsYouMeta(requestId, r.Optional(0), null, r.Optional(1)), requestId.Value, Scope?.Value).SingleOrDefault();
    }

    public IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems(ProjectId? projectId = null)
    {
        using var db = store.Open();
        if (Scope is null && projectId is null) return [];
        return db.Query("""
            SELECT project_id,thread_id,title,status,visibility,EXISTS(SELECT 1 FROM app_needs_you n
              WHERE n.thread_id=t.thread_id AND n.status IN ('Open','Claimed'))
            FROM app_threads t WHERE ($0 IS NULL OR t.workspace_id=$0) AND ($1 IS NULL OR project_id=$1)
            ORDER BY t.updated_at_ms DESC
            """, r => new SeededThreadNavProjection(new(r.GetString(0)), new(r.GetString(1)), r.GetString(2),
                Enum.Parse<ThreadStatus>(r.GetString(3)), Enum.Parse<ThreadVisibility>(r.GetString(4)), 0, r.GetBoolean(5), r.GetString(4)),
            Scope?.Value, projectId?.Value);
    }

    public SeededSidePaneDetail GetSidePaneDetail(ThreadId threadId)
    {
        using var db = store.Open();
        var t = db.Thread(threadId.Value, Scope) ?? throw new KeyNotFoundException();
        var logs = db.Query("""
            SELECT id,action,detail,created_at_ms FROM app_audit_log WHERE workspace_id=$0 AND target=$1 ORDER BY id DESC LIMIT 100
            """, r => new SeededThreadLogEntry(r.GetInt64(0), r.GetString(1), r.GetString(2), r.Date(3)), t.Workspace.Value, threadId.Value);
        var docs = db.Query("""
            SELECT path,title,version,content,updated_by,updated_at_ms FROM app_drive_docs WHERE project_id=$0 ORDER BY path
            """, r => new SeededDriveDocument(r.GetString(0), r.GetString(1), r.GetInt32(2), Sha256Digest.Compute(r.GetString(3)),
                r.GetString(4), false, r.Date(5), r.GetString(3)), t.Project.Value);
        var pages = db.Query("""
            SELECT page_id,title,updated_by,updated_at_ms,content FROM app_library_pages WHERE project_id=$0 ORDER BY pinned DESC,updated_at_ms DESC
            """, r => new SeededLibraryPage(r.GetString(0), r.GetString(1), r.GetString(2), r.Date(3), r.GetString(4)), t.Project.Value);
        var agents = db.Query("""
            SELECT thread_id,title,status FROM app_threads WHERE project_id=$0 AND kind='Subagent'
            """, r => new SeededSubagentDetail(r.GetString(0), r.GetString(1), NoeSpecialistRole.Coding, "", Enum.Parse<ThreadStatus>(r.GetString(2)),
                0, 0, r.GetString(1)), t.Project.Value);
        var terminal = new SeededTerminalSession(threadId.Value, new("local"), "Local host", LocalHostPtySessionBridge.Shell,
            t.Repo ?? store.DataDirectory, Actor is not { IsInstanceAdmin: true, WorkspaceRole: WorkspaceRole.Owner, SessionId: not null }, "");
        return new(threadId, logs, agents, LiveGit.Read(t, db), terminal, docs, pages, ReadPullRequests(db, t), []);
    }

    public ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPaletteAsync(WorkspaceId workspaceId, string query,
        int limit = 20, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.Open();
        string q = query.Trim();
        int max = Math.Clamp(limit, 0, 100);
        var results = db.Query("""
            SELECT id,label,category,href FROM (
              SELECT project_id id,name label,'Project' category,'/p/'||slug href,name||' '||slug haystack
                FROM app_projects WHERE workspace_id=$0
              UNION ALL SELECT t.thread_id,t.title,'Thread','/p/'||p.slug||'/t/'||t.thread_id,t.title
                FROM app_threads t JOIN app_projects p USING(project_id) WHERE t.workspace_id=$0
              UNION ALL SELECT d.doc_id,d.title,'Drive','/p/'||p.slug||'/pane/drive',d.title||' '||d.path||' '||d.content
                FROM app_drive_docs d JOIN app_projects p USING(project_id) WHERE d.workspace_id=$0
              UNION ALL SELECT d.page_id,d.title,'Library','/p/'||p.slug||'/pane/library',d.title||' '||d.content
                FROM app_library_pages d JOIN app_projects p USING(project_id) WHERE d.workspace_id=$0
              UNION ALL SELECT m.message_id,substr(m.markdown,1,120),'Message','/p/'||p.slug||'/t/'||t.thread_id||'#msg-'||m.message_id,m.markdown
                FROM app_messages m JOIN app_threads t USING(thread_id) JOIN app_projects p USING(project_id)
                WHERE $1!='' AND m.workspace_id=$0 AND m.status='complete' AND m.kind!='aside'
            ) WHERE instr(lower(haystack),lower($1))>0 LIMIT $2
            """, r => new CommandPaletteItem(r.GetString(0), r.GetString(1), r.GetString(2), null, r.GetString(3)), workspaceId.Value, q, max);
        foreach (string route in (string[])["home","needs-you","settings","settings/vault","settings/mcp","settings/skills","settings/members",
            "settings/policy","sandboxes","recoverability","analytics","audit","events","events/debugger","onboarding"])
        {
            string label = route.Replace('/', ' ').Replace('-', ' ');
            if (results.Count < max && label.Contains(q, StringComparison.OrdinalIgnoreCase))
                results.Add(new("route-" + route, label, "Page", null, route == "home" ? "/" : "/" + route));
        }
        return ValueTask.FromResult<IReadOnlyList<CommandPaletteItem>>(results);
    }

    public async ValueTask<ShareSnapshotProjection?> GetShareSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct = default)
    {
        if (services.GetService<IShareSnapshotStore>() is not { } snapshots ||
            await snapshots.GetSnapshotAsync(snapshotId, ct) is not { Record: var record } ||
            Scope is { } scope && scope != record.WorkspaceId ||
            services.GetService<IShareSnapshotContentStore>() is not { } contents ||
            await contents.GetAsync(record.FrozenHtmlRef, ct) is not { } frozen ||
            frozen.SnapshotId != snapshotId || frozen.ContentDigest != record.ContentDigest || frozen.WorkspaceId != record.WorkspaceId)
            return null;
        using var db = store.Open();
        string? source = record.Kind == ShareSnapshotKind.Page ? db.Text("""
            SELECT t.thread_id FROM app_library_pages l JOIN app_threads t USING(project_id)
            WHERE l.workspace_id=$0 AND l.page_id=$1 AND t.kind='Bot'
            """, record.WorkspaceId.Value, record.SourceRef) : record.SourceRef;
        if (source is null || db.Thread(source, record.WorkspaceId) is not { } t) return null;
        var blocks = frozen.Items.Select((item, i) => new MessageBlockProjection("blk-" + i, i + 1, "user", item.Author, item.Body, null,
            false, false, true, item.CreatedAt, i + 1)).ToArray();
        return new(snapshotId, record.WorkspaceId, t.Project, t.Id, frozen.Title, blocks, frozen.FrozenAt, record.ExpiresAt, record.RevokedAt is not null);
    }
}
