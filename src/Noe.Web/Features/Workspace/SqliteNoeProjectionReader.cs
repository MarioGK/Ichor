using System.Text.Json;
using System.Collections.Concurrent;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Features.Projects;
using Noe.Web.Middleware;
using Noe.Web.Pty;
using Noe.Web.Streaming;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

public sealed partial class SqliteNoeProjectionReader(SqliteLiveWorkspaceStore store, IServiceProvider services) : INoeRichProjectionReader
{
    private const int MaxCachedDocDigests = 512;
    private readonly LiveTranscriptRecorder? _recorder;
    private readonly ConcurrentDictionary<(string DocId, int Version, long UpdatedAtMs, int Length), Sha256Digest> _docDigestCache = new();

    internal SqliteNoeProjectionReader(SqliteLiveWorkspaceStore store, IServiceProvider services, LiveTranscriptRecorder? recorder)
        : this(store, services)
    {
        _recorder = recorder;
    }

    private HttpContext? Http => services.GetService<IHttpContextAccessor>()?.HttpContext;
    private Principal? Actor => Http?.Items[typeof(SqliteNoeProjectionReader)] as Principal ?? Http?.GetNoePrincipal();
    // The synchronous rich interface omits workspace. Never infer it from another request on this singleton.
    private WorkspaceId? Scope => Actor?.WorkspaceId ?? ResolveHttpWorkspace(Http);

    private WorkspaceId? ResolveHttpWorkspace(HttpContext? http)
    {
        if (http is null) return null;
        if (http.GetNoeSession() is { RevokedAt: not null } || http.GetNoePrincipal() is { Kind: not PrincipalKind.User })
            return null;
        if (http.User.Identity?.IsAuthenticated == true)
        {
            var claimType = services.GetService<IOptions<NoeWebOptions>>()?.Value.WorkspaceClaimType ?? "noe:workspace";
            var claimed = http.User.FindFirstValue(claimType) ?? http.User.FindFirstValue("noe:workspace_id");
            if (WorkspaceId.TryParse(claimed, out var workspaceId))
                return workspaceId;
        }
        return null;
    }
    private DateTimeOffset Now => DateTimeOffset.FromUnixTimeMilliseconds(store.Now);

    private Sha256Digest CachedDocDigest(string docId, int version, long updatedAtMs, string content)
    {
        var key = (docId, version, updatedAtMs, content.Length);
        if (_docDigestCache.TryGetValue(key, out var cached))
            return cached;
        var computed = Sha256Digest.Compute(content);
        if (_docDigestCache.Count >= MaxCachedDocDigests)
            _docDigestCache.Clear();
        _docDigestCache[key] = computed;
        return computed;
    }

    internal static List<NeedsYouSummary> Requests(Unit db, WorkspaceId ws, string? thread = null, string? request = null) =>
        db.Query($"""
            SELECT n.id,n.project_id,p.slug,n.thread_id,n.kind,n.status,n.title,n.body,n.urgency,n.claimed_by,n.created_at_ms,n.revision,
                   n.options_json,n.secret_name
            FROM app_needs_you n JOIN app_projects p ON n.workspace_id=p.workspace_id AND n.project_id=p.project_id
            WHERE n.workspace_id=$0 {(request is not null ? "AND n.id=$1" : thread is not null ? "AND n.thread_id=$1" : "")}
            ORDER BY n.urgency DESC,n.updated_at_ms DESC
            """, r => new NeedsYouSummary(new(r.GetString(0)), new(r.GetString(1)), r.GetString(2), r.Optional(3) is { } id ? new ThreadId(id) : null,
                Enum.Parse<NeedsYouKind>(r.GetString(4)), Enum.Parse<NeedsYouState>(r.GetString(5)), r.GetString(6), r.GetString(7),
                r.GetBoolean(8), r.Optional(9) is { } user ? new UserId(user) : null, r.Date(10), Revision: r.GetInt64(11),
                Options: r.Optional(12) is { } options ? JsonSerializer.Deserialize<string[]>(options) : null, SecretName: r.Optional(13)),
            (request ?? thread) is { } key ? [ws.Value, key] : [ws.Value]);

    public ValueTask<SidebarProjection> GetSidebarAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.OpenRead();
        using var snapshot = db.ReadTransaction();
        long rev = db.Revision(workspaceId);
        var requests = Requests(db, workspaceId);
        bool frozen = db.Setting(workspaceId, "policy.frozen") == "true";
        var counts = requests.Where(x => x.State is NeedsYouState.Open or NeedsYouState.Claimed).CountBy(x => x.ProjectId).ToDictionary();
        var projects = db.Query("""
            SELECT p.project_id,p.slug,p.name,p.accent,t.thread_id,t.status,p.updated_at_ms
            FROM app_projects p JOIN app_threads t ON t.workspace_id=p.workspace_id AND t.project_id=p.project_id AND t.kind='Bot'
            WHERE p.workspace_id=$0 ORDER BY p.updated_at_ms DESC,p.slug
            """, r => new ProjectBotSummary(new(r.GetString(0)), r.GetString(1), r.GetString(2), r.GetString(3), new(r.GetString(4)),
                Enum.Parse<ThreadStatus>(r.GetString(5)), 0, counts.GetValueOrDefault(new(r.GetString(0))), 0, frozen, rev, r.Date(6)), workspaceId.Value);
        var (working, failed) = db.Query("""
            SELECT coalesce(sum(CASE WHEN status='Working' THEN 1 ELSE 0 END),0),
                   coalesce(sum(CASE WHEN status='Failed' THEN 1 ELSE 0 END),0)
            FROM app_threads WHERE workspace_id=$0 AND status IN ('Working','Failed')
            """, static r => (r.GetInt32(0), r.GetInt32(1)), workspaceId.Value).Single();
        return ValueTask.FromResult(new SidebarProjection(projects, requests, working, failed, services.GetService<IThreadServers>()?.Connected(workspaceId).Count ?? 0, 0, rev));
    }

    public async ValueTask<ShellProjection> GetShellAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        var sidebar = await GetSidebarAsync(workspaceId, ct);
        var (name, mode, _) = await WorkspaceAsync(workspaceId, ct);
        return new(workspaceId, name, sidebar.Revision, sidebar, sidebar.Projects.Sum(p => p.OpenNeedsYouCount),
             services.GetService<IAuthorityLog>()?.IsAuthority == true, mode, await GetPresenceAsync(workspaceId, null, ct));
    }

    public async ValueTask<ChatPageProjection?> GetChatPageAsync(ProjectId projectId, ThreadId threadId, long? beforeSeq = null,
        int limit = 100, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        LiveTranscriptRecorder? recorder = _recorder ?? services.GetService<LiveTranscriptRecorder>();
        SemaphoreSlim? recorderGate = recorder?.Gate(threadId.Value);
        if (recorderGate is not null)
            await recorderGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            using var db = store.OpenRead();
            using var snapshot = db.ReadTransaction();
            if (db.Thread(threadId.Value, Scope) is not { } t || t.Project != projectId) return null;
            if (services.GetService<NoeDemoState>() is { } viewState)
            {
                if (t.Holder is not null) viewState.SetTakeover(threadId, new(t.Holder), true);
                else if (viewState.IsTakenOver(threadId, out var holder)) viewState.SetTakeover(threadId, holder, false);
            }
            int count = Math.Clamp(limit, 1, 500);
            long revision = db.Revision(t.Workspace);
            var rows = db.Query("""
                SELECT message_id,seq,CASE WHEN kind IN ('bot_message','bot_reply','bot_note','routine') THEN 'peer'
                    WHEN role='system' AND kind IN ('tool','command','error') THEN kind ELSE role END,
                  author_name,markdown,status,kind,created_at_ms,audio_url,voice_tier FROM app_messages
                WHERE thread_id=$0 AND seq<$1 AND status IN ('complete','streaming','failed')
                AND (kind!='aside' OR $3 OR author_id=$4) AND (kind NOT IN ('tool','command') OR $5) ORDER BY seq DESC LIMIT $2
                """, r =>
                {
                    string messageId = r.GetString(0);
                    string markdown = r.GetString(4);
                    bool streaming = r.GetString(5) == "streaming";
                    if (streaming && recorder?.TryGetPending(messageId) is { Length: > 0 } pending)
                        markdown += pending;
                    return new MessageBlockProjection(messageId, r.GetInt64(1), r.GetString(2), r.GetString(3), markdown, null,
                        streaming, r.GetString(6) == "aside", !streaming, r.Date(7), revision, r.Optional(8), r.Optional(9));
                },
                threadId.Value, beforeSeq ?? long.MaxValue, count + 1, Actor?.WorkspaceRole == WorkspaceRole.Owner, Actor?.UserId?.Value,
                // A bot's conversation holds its messages. One long turn would otherwise fill the page with tool rows.
                t.Kind != ThreadKind.Bot);
            bool more = rows.Count > count;
            if (more) rows.RemoveAt(count);
            rows.Reverse();
            var crew = db.Query("""
                SELECT thread_id,title,kind,status,updated_at_ms FROM app_threads WHERE project_id=$0 AND kind IN ('Specialist','Subagent')
                """, r => new CrewMemberSummary(new(r.GetString(0)), r.GetString(2), r.GetString(1), "", Enum.Parse<ThreadStatus>(r.GetString(3)),
                    0, 0, 0, r.Date(4)), projectId.Value);
            return new(projectId, t.Slug, threadId, t.Title, t.Kind, t.Status, t.Visibility, OwnerEpoch.New(),
                rows, crew, [], null, new("thread", t.Title, null, [], crew, revision), rows.LastOrDefault()?.Seq ?? 0, revision, more);
        }
        finally
        {
            recorderGate?.Release();
        }
    }

    public SeededChatEnrichment? GetChatEnrichment(ThreadId threadId)
    {
        using var db = store.OpenRead();
        using var snapshot = db.ReadTransaction();
        if (db.Thread(threadId.Value, Scope) is not { } t) return null;
        return new(threadId, t.Accent, null, 0, 0, null, null, new Dictionary<string, SeededMessageMeta>(),
            new Dictionary<string, SeededSwarmDetail>(), null, Requests(db, t.Workspace, threadId.Value));
    }

    public SeededNeedsYouMeta? GetNeedsYouMeta(RequestId requestId)
    {
        using var db = store.OpenRead();
        return db.Query("""
            SELECT claimed_by_name,resolution FROM app_needs_you WHERE id=$0 AND ($1 IS NULL OR workspace_id=$1)
            """, r => new SeededNeedsYouMeta(requestId, r.Optional(0), null, r.Optional(1)), requestId.Value, Scope?.Value).SingleOrDefault();
    }

    public IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems(ProjectId? projectId = null)
    {
        var scope = Scope;
        if (scope is null && projectId is null) return [];
        using var db = store.OpenRead();
        // Bind only the active filters so SQLite can seek into the workspace/project index.
        var where = (scope, projectId) switch
        {
            (null, _) => "t.project_id=$0",
            (_, null) => "t.workspace_id=$0",
            _ => "t.workspace_id=$0 AND t.project_id=$1"
        };
        return db.Query($"""
            SELECT project_id,thread_id,title,status,visibility,EXISTS(SELECT 1 FROM app_needs_you n
              WHERE n.workspace_id=t.workspace_id AND n.thread_id=t.thread_id AND n.status IN ('Open','Claimed'))
            FROM app_threads t WHERE {where}
            ORDER BY t.updated_at_ms DESC
            """, r => new SeededThreadNavProjection(new(r.GetString(0)), new(r.GetString(1)), r.GetString(2),
                Enum.Parse<ThreadStatus>(r.GetString(3)), Enum.Parse<ThreadVisibility>(r.GetString(4)), 0, r.GetBoolean(5), r.GetString(4)),
            scope is null ? [projectId!.Value.Value] : projectId is null ? [scope.Value.Value] : [scope.Value.Value, projectId.Value.Value]);
    }

    public async Task<SeededSidePaneDetail> GetSidePaneDetailAsync(ThreadId threadId, CancellationToken ct = default)
    {
        // Release the SQLite read handle before asking the server that has the files.
        var snapshot = store.Read(db =>
        {
            var t = db.Thread(threadId.Value, Scope) ?? throw new KeyNotFoundException();
            var logs = db.Query("""
                SELECT id,action,detail,created_at_ms FROM app_audit_log WHERE workspace_id=$0 AND target=$1 ORDER BY id DESC LIMIT 100
                """, r => new SeededThreadLogEntry(r.GetInt64(0), r.GetString(1), r.GetString(2), r.Date(3)), t.Workspace.Value, threadId.Value);
            var docs = db.Query("""
                SELECT doc_id,path,title,version,content,updated_by,updated_at_ms FROM app_drive_docs WHERE project_id=$0 ORDER BY path
                """, r =>
                {
                    string docId = r.GetString(0);
                    int version = r.GetInt32(3);
                    string content = r.GetString(4);
                    long updatedAtMs = r.GetInt64(6);
                    return new SeededDriveDocument(r.GetString(1), r.GetString(2), version,
                        CachedDocDigest(docId, version, updatedAtMs, content),
                        r.GetString(5), false, DateTimeOffset.FromUnixTimeMilliseconds(updatedAtMs), content);
                }, t.Project.Value);
            var pages = db.Query("""
                SELECT page_id,title,updated_by,updated_at_ms,content FROM app_library_pages WHERE project_id=$0 ORDER BY pinned DESC,updated_at_ms DESC
                """, r => new SeededLibraryPage(r.GetString(0), r.GetString(1), r.GetString(2), r.Date(3), r.GetString(4)), t.Project.Value);
            var agents = db.Query("""
                SELECT thread_id,title,status FROM app_threads WHERE project_id=$0 AND kind='Subagent'
                """, r => new SeededSubagentDetail(r.GetString(0), r.GetString(1), NoeSpecialistRole.Coding, "", Enum.Parse<ThreadStatus>(r.GetString(2)),
                    0, 0, r.GetString(1)), t.Project.Value);
            var findings = LiveFindings.Read(db, t.Project);
            var pullRequests = ReadPullRequests(db, t);
            return (Thread: t, Logs: logs, Docs: docs, Pages: pages, Agents: agents, Findings: findings, PullRequests: pullRequests);
        });

        IReadOnlyList<SeededDiffFile> changes = [];
        var (workspace, project) = (snapshot.Thread.Workspace, snapshot.Thread.Project);
        try
        {
            if (services.GetService<IProjectServer>() is { } server && server.HasFiles(workspace, project))
                changes = await server.CallAsync<SeededDiffFile[]>(workspace, project, new(ProjectOperation.Changes) { Thread = threadId }, ct) ?? [];
        }
        catch (ProjectUnavailableException)
        {
            // The Files and Git panels say why. Everything else on this page is data of this host.
        }
        var terminal = services.GetService<IProjectTerminals>() is { } terminals
            ? new SeededTerminalSession(threadId.Value, new(ProjectTerminalId.Sandbox), "Server", "", "",
                Actor is not { WorkspaceRole: WorkspaceRole.Owner, SessionId: not null }, "") : null;
        return new(threadId, snapshot.Logs, snapshot.Agents, LiveFindings.AddTo(changes, snapshot.Findings),
            terminal, snapshot.Docs, snapshot.Pages, snapshot.PullRequests, []);
    }

    public ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPaletteAsync(WorkspaceId workspaceId, string query,
        int limit = 20, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        using var db = store.OpenRead();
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
        using var db = store.OpenRead();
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
