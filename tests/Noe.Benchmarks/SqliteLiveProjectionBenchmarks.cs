using BenchmarkDotNet.Attributes;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Benchmarks;

/// <summary>
/// Fair, reproducible Release benchmarks for live Noe SQLite projections and initial workspace loading.
/// Dataset: 3 workspaces (multi-tenant isolation), 20 projects/ws, 100 threads/ws, 3,000 messages/ws,
/// 1,500 audit log rows/ws, 40 needs-you requests/ws, 60 drive docs/ws, 60 library pages/ws,
/// 3,000 usage rows/ws (30d window), 1,000 events/ws, and 90 settings/ws.
/// </summary>
[MemoryDiagnoser]
public class SqliteLiveProjectionBenchmarks
{
    private const int WorkspaceCount = 3;
    private const int ProjectsPerWorkspace = 20;
    private const int ExtraThreadsPerProject = 4; // +1 Bot = 5 threads/project = 100 threads/ws
    private const int MessagesPerWorkspace = 3_000;
    private const int AuditRowsPerWorkspace = 1_500;
    private const int UsageRowsPerWorkspace = 3_000;
    private const int EventsPerWorkspace = 1_000;
    private const long BaseMs = 1_760_000_000_000L;

    private static readonly WorkspaceId TargetWorkspace = new("ws-1");
    private static readonly ProjectId TargetProject = new("prj-1-0");
    private static readonly ThreadId TargetBotThread = new("thr-1-0-bot");
    private static readonly RequestId TargetRequest = new("req-1-0");
    private static readonly DateTimeOffset WindowStart = DateTimeOffset.FromUnixTimeMilliseconds(BaseMs - 30L * 86_400_000L);
    private static readonly DateTimeOffset WindowEnd = DateTimeOffset.FromUnixTimeMilliseconds(BaseMs + 86_400_000L);

    private DirectoryInfo _directory = null!;
    private string _databasePath = null!;
    private SqliteLiveWorkspaceStore _store = null!;
    private ServiceProvider _services = null!;
    private SqliteNoeProjectionReader _reader = null!;
    private LiveBotSoulStore _soulStore = null!;

    [GlobalSetup]
    public async Task Setup()
    {
        _directory = Directory.CreateTempSubdirectory("noe-bench-live-proj-");
        _databasePath = Path.Combine(_directory.FullName, "live-proj.db");
        _store = new SqliteLiveWorkspaceStore(_databasePath);
        SeedDataset(_databasePath);

        var httpContext = new DefaultHttpContext();
        httpContext.Items[typeof(SqliteNoeProjectionReader)] = new Principal(
            PrincipalKind.User,
            UserId: new UserId("usr-owner"),
            WorkspaceRole: WorkspaceRole.Owner,
            WorkspaceId: TargetWorkspace);
        IHttpContextAccessor accessor = new FixedHttpContextAccessor(httpContext);

        _services = new ServiceCollection()
            .AddSingleton<IHttpContextAccessor>(accessor)
            .AddSingleton(_store)
            .AddSingleton<LiveBotSoulStore>()
            .AddSingleton<SqliteNoeProjectionReader>()
            .BuildServiceProvider();

        _reader = _services.GetRequiredService<SqliteNoeProjectionReader>();
        _soulStore = _services.GetRequiredService<LiveBotSoulStore>();
        _soulStore.AddRule(TargetWorkspace, TargetProject, "always", "Run Release benchmarks before and after.", BotRuleSource.Manual, pinned: true, actor: "usr-owner");

        // Validate every benchmarked read path returns expected data before timing starts.
        var sidebar = await _reader.GetSidebarAsync(TargetWorkspace).ConfigureAwait(false);
        var shell = await _reader.GetShellAsync(TargetWorkspace).ConfigureAwait(false);
        var chat = await _reader.GetChatPageAsync(TargetProject, TargetBotThread, limit: 100).ConfigureAwait(false);
        var navWs = _reader.GetThreadNavItems();
        var navProj = _reader.GetThreadNavItems(TargetProject);
        var sidePane = _reader.GetSidePaneDetail(TargetBotThread);
        var paletteEmpty = await _reader.SearchCommandPaletteAsync(TargetWorkspace, "", 20).ConfigureAwait(false);
        var paletteTerm = await _reader.SearchCommandPaletteAsync(TargetWorkspace, "deploy-needle", 20).ConfigureAwait(false);
        var audit = await _reader.GetAuditEntriesAsync(TargetWorkspace, 100).ConfigureAwait(false);
        var analytics = await _reader.GetAnalyticsPageAsync(TargetWorkspace, WindowStart, WindowEnd).ConfigureAwait(false);
        var events = await _reader.GetEventsPageAsync(TargetWorkspace).ConfigureAwait(false);
        var enrichment = _reader.GetChatEnrichment(TargetBotThread);
        var nyMeta = _reader.GetNeedsYouMeta(TargetRequest);
        bool hasRepo = _store.TryGetThreadRepository(TargetBotThread, out var repo);
        var soul = _soulStore.Get(TargetWorkspace, TargetProject);

        if (sidebar.Projects.Count != ProjectsPerWorkspace
            || shell.Sidebar.Projects.Count != ProjectsPerWorkspace
            || chat is null || chat.Blocks.Count != 100
            || navWs.Count != ProjectsPerWorkspace * (ExtraThreadsPerProject + 1)
            || navProj.Count != ExtraThreadsPerProject + 1
            || sidePane.DriveDocs.Count != 3
            || sidePane.LibraryPages.Count != 3
            || paletteEmpty.Count != 20
            || paletteTerm.Count == 0
            || audit.Count != 100
            || analytics.TotalRuns != UsageRowsPerWorkspace
            || events.RecentEvents.Count != 100
            || enrichment is null || enrichment.NeedsYouItems.Count == 0
            || nyMeta is null
            || !hasRepo || string.IsNullOrEmpty(repo)
            || soul.Rules.Count == 0)
        {
            throw new InvalidOperationException("SqliteLiveProjectionBenchmarks seed validation failed.");
        }
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        _services.Dispose();
        if (_directory.Exists)
            _directory.Delete(recursive: true);
    }

    [Benchmark]
    public async ValueTask<int> InitialWorkspaceLoad_SidebarChatNav()
    {
        var sidebar = await _reader.GetSidebarAsync(TargetWorkspace).ConfigureAwait(false);
        var first = sidebar.Projects[0];
        var chat = await _reader.GetChatPageAsync(first.ProjectId, first.BotThreadId, limit: 100).ConfigureAwait(false);
        var nav = _reader.GetThreadNavItems(first.ProjectId);
        return sidebar.Projects.Count + (chat?.Blocks.Count ?? 0) + nav.Count;
    }

    [Benchmark]
    public ValueTask<SidebarProjection> GetSidebarAsync() =>
        _reader.GetSidebarAsync(TargetWorkspace);

    [Benchmark]
    public ValueTask<ShellProjection> GetShellAsync() =>
        _reader.GetShellAsync(TargetWorkspace);

    [Benchmark]
    public ValueTask<ChatPageProjection?> GetChatPageAsync_100() =>
        _reader.GetChatPageAsync(TargetProject, TargetBotThread, limit: 100);

    [Benchmark]
    public IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems_Workspace() =>
        _reader.GetThreadNavItems();

    [Benchmark]
    public IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems_Project() =>
        _reader.GetThreadNavItems(TargetProject);

    [Benchmark]
    public SeededSidePaneDetail GetSidePaneDetail() =>
        _reader.GetSidePaneDetail(TargetBotThread);

    [Benchmark]
    public ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPalette_Empty() =>
        _reader.SearchCommandPaletteAsync(TargetWorkspace, "", 20);

    [Benchmark]
    public ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPalette_Term() =>
        _reader.SearchCommandPaletteAsync(TargetWorkspace, "deploy-needle", 20);

    [Benchmark]
    public ValueTask<IReadOnlyList<AuditEntryProjection>> GetAuditEntriesAsync_100() =>
        _reader.GetAuditEntriesAsync(TargetWorkspace, 100);

    [Benchmark]
    public ValueTask<AnalyticsPageProjection> GetAnalyticsPageAsync_30d() =>
        _reader.GetAnalyticsPageAsync(TargetWorkspace, WindowStart, WindowEnd);

    [Benchmark]
    public ValueTask<EventsPageProjection> GetEventsPageAsync() =>
        _reader.GetEventsPageAsync(TargetWorkspace);

    [Benchmark]
    public SeededChatEnrichment? GetChatEnrichment() =>
        _reader.GetChatEnrichment(TargetBotThread);

    [Benchmark]
    public string? TryGetThreadRepository() =>
        _store.TryGetThreadRepository(TargetBotThread, out var repo) ? repo : null;

    [Benchmark]
    public BotSoulSnapshot ExternalStore_LiveBotSoulStore_Get() =>
        _soulStore.Get(TargetWorkspace, TargetProject);

    [Benchmark]
    public bool ColdStoreOpen_ExistingDb()
    {
        using var store = new SqliteLiveWorkspaceStore(_databasePath);
        return store.IsReady();
    }

    private static void SeedDataset(string databasePath)
    {
        using var connection = new SqliteConnection($"Data Source={databasePath};Pooling=False");
        connection.Open();
        using var tx = connection.BeginTransaction();
        using var cmd = connection.CreateCommand();
        cmd.Transaction = tx;

        string[] models = ["gemini-flash", "claude-sonnet", "gpt-5-codex", "deepseek-v4"];

        for (int w = 0; w < WorkspaceCount; w++)
        {
            string ws = $"ws-{w}";
            Exec(cmd, """
                INSERT INTO app_onboarding_state(workspace_id,completed_steps_json,node_name,authority_mode,theme,updated_at_ms)
                VALUES($0,'[1,2,3]','bench-node','AnchorAuthoritative','oled',$1)
                """, ws, BaseMs);

            Exec(cmd, """
                INSERT INTO app_settings_state(workspace_id,key,value_json,updated_at_ms)
                VALUES($0,'name',json_quote($1),$2),($0,'policy.frozen',json_quote('false'),$2)
                """, ws, $"Workspace {w}", BaseMs);

            for (int p = 0; p < ProjectsPerWorkspace; p++)
            {
                string prj = $"prj-{w}-{p}";
                string slug = $"project-{p:D2}";
                long ts = BaseMs - (ProjectsPerWorkspace - p) * 10_000L;
                // Intentionally non-existent repo path so GetSidePaneDetail measures SQLite projection cost, not git fork.
                Exec(cmd, """
                    INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$3,$4,'#3d9cff','active',$5,$5)
                    """, ws, prj, slug, $"Project {p:D2}", $"/nonexistent/repos/{ws}/{slug}", ts);

                string botThread = $"thr-{w}-{p}-bot";
                Exec(cmd, """
                    INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,visibility)
                    VALUES($0,$1,$2,$0,$3,'Bot','Idle',$4,$4,'Active')
                    """, botThread, ws, prj, $"Project {p:D2} · Bot", ts);

                for (int t = 0; t < ExtraThreadsPerProject; t++)
                {
                    string thread = $"thr-{w}-{p}-{t}";
                    string kind = t == 0 ? "Subagent" : t == 1 ? "Specialist" : "Side";
                    string status = t == 0 && p < 4 ? "Working" : (t == 1 && p == 0 ? "Failed" : "Idle");
                    Exec(cmd, """
                        INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,visibility)
                        VALUES($0,$1,$2,$0,$3,$4,$5,$6,$6,'Active')
                        """, thread, ws, prj, $"Thread {p:D2}-{t}", kind, status, ts + t * 100L);
                }

                // 2 needs-you items per project (40/ws)
                for (int n = 0; n < 2; n++)
                {
                    string status = n == 0 ? "Open" : "Answered";
                    Exec(cmd, """
                        INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,claimed_by,claimed_by_name,resolution,revision,created_at_ms,updated_at_ms)
                        VALUES($0,$1,$2,$3,'Approval',$4,'Review deployment plan',$5,$6,$7,$8,$9,1,$10,$10)
                        """, n == 0 ? $"req-{w}-{p}" : $"req-{w}-{p}-r", ws, prj, botThread,
                        $"Approval {p:D2}-{n}", p % 2, status, n == 0 ? "usr-owner" : null,
                        n == 0 ? "Owner" : null, n == 1 ? "approved" : null, ts + n);
                }

                // 3 drive docs + 3 library pages per project (60/ws)
                for (int d = 0; d < 3; d++)
                {
                    string docContent = $"# Spec {p}-{d}\nArchitecture details for project {p:D2} section {d}.";
                    Exec(cmd, """
                        INSERT INTO app_drive_docs(doc_id,workspace_id,project_id,path,title,content,version,updated_by,updated_at_ms)
                        VALUES($0,$1,$2,$3,$4,$5,1,'usr-owner',$6)
                        """, $"doc-{w}-{p}-{d}", ws, prj, $"docs/spec-{d}.md", $"Spec {p:D2}-{d}", docContent, ts + d);

                    Exec(cmd, """
                        INSERT INTO app_library_pages(page_id,workspace_id,project_id,slug,title,content,pinned,version,updated_by,updated_at_ms)
                        VALUES($0,$1,$2,$3,$4,$5,$6,1,'usr-owner',$7)
                        """, $"page-{w}-{p}-{d}", ws, prj, $"page-{d}", $"Runbook {p:D2}-{d}",
                        $"Runbook content for project {p:D2} item {d}.", d == 0 ? 1 : 0, ts + d);
                }
            }

            // Messages: 3,000 per workspace (put 250 on project 0 bot thread so limit=100 has pagination + remainder)
            cmd.CommandText = """
                INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8,$9,$9)
                """;
            cmd.Parameters.Clear();
            var pMsgId = cmd.Parameters.Add("$0", SqliteType.Text);
            var pThread = cmd.Parameters.Add("$1", SqliteType.Text);
            var pWs = cmd.Parameters.Add("$2", SqliteType.Text);
            var pRole = cmd.Parameters.Add("$3", SqliteType.Text);
            var pAuthorId = cmd.Parameters.Add("$4", SqliteType.Text);
            var pAuthorName = cmd.Parameters.Add("$5", SqliteType.Text);
            var pMarkdown = cmd.Parameters.Add("$6", SqliteType.Text);
            var pKind = cmd.Parameters.Add("$7", SqliteType.Text);
            var pStatus = cmd.Parameters.Add("$8", SqliteType.Text);
            var pTs = cmd.Parameters.Add("$9", SqliteType.Integer);
            pWs.Value = ws;

            for (int m = 0; m < MessagesPerWorkspace; m++)
            {
                int projIdx = m < 250 ? 0 : (m % ProjectsPerWorkspace);
                bool isUser = (m & 1) == 0;
                bool isNeedle = m is 240 or 1200 or 2500;
                pMsgId.Value = $"msg-{w}-{m:D5}";
                pThread.Value = $"thr-{w}-{projIdx}-bot";
                pRole.Value = isUser ? "user" : "assistant";
                pAuthorId.Value = isUser ? "usr-owner" : "bot";
                pAuthorName.Value = isUser ? "Mario" : "Noe Bot";
                pMarkdown.Value = isNeedle
                    ? $"Verification run #{m}: deploy-needle checkpoint verified with 0 regressions."
                    : $"Message payload #{m} on project {projIdx:D2}: completed build and benchmark validation.";
                pKind.Value = m % 25 == 0 ? "aside" : "send";
                pStatus.Value = m == MessagesPerWorkspace - 1 ? "queued" : "complete";
                pTs.Value = BaseMs - (MessagesPerWorkspace - m) * 1_000L;
                cmd.ExecuteNonQuery();
            }

            // Audit log: 1,500 per workspace
            cmd.CommandText = """
                INSERT INTO app_audit_log(workspace_id,actor_id,actor_name,action,target,detail,created_at_ms)
                VALUES($0,'usr-owner','Mario',$1,$2,'ok',$3)
                """;
            cmd.Parameters.Clear();
            var aWs = cmd.Parameters.Add("$0", SqliteType.Text);
            var aAction = cmd.Parameters.Add("$1", SqliteType.Text);
            var aTarget = cmd.Parameters.Add("$2", SqliteType.Text);
            var aTs = cmd.Parameters.Add("$3", SqliteType.Integer);
            aWs.Value = ws;
            for (int a = 0; a < AuditRowsPerWorkspace; a++)
            {
                aAction.Value = a % 10 == 0 ? "bot.compacted" : "message.sent";
                aTarget.Value = a < 200 ? $"thr-{w}-0-bot" : $"thr-{w}-{a % ProjectsPerWorkspace}-bot";
                aTs.Value = BaseMs - (AuditRowsPerWorkspace - a) * 5_000L;
                cmd.ExecuteNonQuery();
            }

            // Usage rows: 3,000 per workspace spread across 30 days
            cmd.CommandText = """
                INSERT INTO app_usage(workspace_id,thread_id,model,input,output,cached,cost,created_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7)
                """;
            cmd.Parameters.Clear();
            var uWs = cmd.Parameters.Add("$0", SqliteType.Text);
            var uThread = cmd.Parameters.Add("$1", SqliteType.Text);
            var uModel = cmd.Parameters.Add("$2", SqliteType.Text);
            var uIn = cmd.Parameters.Add("$3", SqliteType.Integer);
            var uOut = cmd.Parameters.Add("$4", SqliteType.Integer);
            var uCached = cmd.Parameters.Add("$5", SqliteType.Integer);
            var uCost = cmd.Parameters.Add("$6", SqliteType.Real);
            var uTs = cmd.Parameters.Add("$7", SqliteType.Integer);
            uWs.Value = ws;
            for (int u = 0; u < UsageRowsPerWorkspace; u++)
            {
                long dayOffset = (u % 30) * 86_400_000L;
                uThread.Value = $"thr-{w}-{u % ProjectsPerWorkspace}-bot";
                uModel.Value = models[u % models.Length];
                uIn.Value = 1_200L + (u % 500);
                uOut.Value = 450L + (u % 200);
                uCached.Value = 600L + (u % 300);
                uCost.Value = 0.004 + (u % 10) * 0.001;
                uTs.Value = BaseMs - dayOffset - (u % 1000) * 1_000L;
                cmd.ExecuteNonQuery();
            }

            // Events: 1,000 per workspace
            cmd.CommandText = """
                INSERT INTO app_events(workspace_id,project_id,event_id,kind,routing,operation,created_at_ms)
                VALUES($0,$1,$2,'push','React','sync',$3)
                """;
            cmd.Parameters.Clear();
            var eWs = cmd.Parameters.Add("$0", SqliteType.Text);
            var ePrj = cmd.Parameters.Add("$1", SqliteType.Text);
            var eId = cmd.Parameters.Add("$2", SqliteType.Text);
            var eTs = cmd.Parameters.Add("$3", SqliteType.Integer);
            eWs.Value = ws;
            for (int e = 0; e < EventsPerWorkspace; e++)
            {
                ePrj.Value = $"prj-{w}-{e % ProjectsPerWorkspace}";
                eId.Value = $"evt-{w}-{e:D5}";
                eTs.Value = BaseMs - (EventsPerWorkspace - e) * 2_000L;
                cmd.ExecuteNonQuery();
            }

            // Settings: 90 extra keys per workspace
            for (int s = 0; s < 90; s++)
            {
                string prefix = s % 3 == 0 ? "policy." : s % 3 == 1 ? "skill." : "invite.";
                Exec(cmd, """
                    INSERT INTO app_settings_state(workspace_id,key,value_json,updated_at_ms)
                    VALUES($0,$1,json_quote($2),$3)
                    """, ws, $"{prefix}k-{s:D3}", $"value-{s}", BaseMs - s);
            }
        }

        tx.Commit();
    }

    private sealed class FixedHttpContextAccessor(HttpContext context) : IHttpContextAccessor
    {
        public HttpContext? HttpContext { get; set; } = context;
    }

    private static void Exec(SqliteCommand cmd, string sql, params object?[] values)
    {
        cmd.CommandText = sql;
        cmd.Parameters.Clear();
        for (int i = 0; i < values.Length; i++)
            cmd.Parameters.AddWithValue("$" + i, values[i] ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }
}
