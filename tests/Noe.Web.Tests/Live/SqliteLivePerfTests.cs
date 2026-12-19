using System.Diagnostics;
using System.Reflection;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Live;

// Wall-clock budgets should measure SQLite, not contention with concurrent test fixtures.
[CollectionDefinition("SQLite performance", DisableParallelization = true)]
public sealed class SqlitePerformanceCollection { }

[Collection("SQLite performance")]
public sealed class SqliteLivePerfTests : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-sqlite-perf-");
    private readonly SqliteLiveWorkspaceStore _store;
    private string Database => Path.Combine(_directory.FullName, "noe.db");

    public SqliteLivePerfTests()
    {
        _store = new SqliteLiveWorkspaceStore(Database);
        SeedDataset();
    }

    public void Dispose()
    {
        _store.Dispose();
        if (_directory.Exists)
            _directory.Delete(recursive: true);
    }

    private void SeedDataset()
    {
        using var connection = new SqliteConnection($"Data Source={Database};Pooling=False");
        connection.Open();
        using var tx = connection.BeginTransaction();
        using var cmd = connection.CreateCommand();
        cmd.Transaction = tx;

        const long baseMs = 1_760_000_000_000L;
        for (int w = 0; w < 3; w++)
        {
            string ws = $"ws-{w}";
            for (int p = 0; p < 15; p++)
            {
                string prj = $"prj-{w}-{p}";
                string slug = $"project-{p:D2}";
                long ts = baseMs + (w * 1000L + p) * 100L;
                Exec(cmd, """
                    INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$3,$4,'#3d9cff','active',$5,$5)
                    """, ws, prj, slug, $"Project {p}", $"/repos/{ws}/{slug}", ts);

                string botThread = $"thr-{w}-{p}-bot";
                Exec(cmd, """
                    INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$0,$3,'Bot','Idle',$4,$4)
                    """, botThread, ws, prj, $"Project {p} · Bot", ts);

                for (int t = 0; t < 4; t++)
                {
                    string thread = $"thr-{w}-{p}-{t}";
                    string kind = t == 0 ? "Subagent" : t == 1 ? "Specialist" : "Side";
                    string status = t == 0 ? "Working" : "Idle";
                    Exec(cmd, """
                        INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                        VALUES($0,$1,$2,$0,$3,$4,$5,$6,$6)
                        """, thread, ws, prj, $"Thread {p}-{t}", kind, status, ts + t);
                }

                Exec(cmd, """
                    INSERT INTO app_needs_you(id,workspace_id,project_id,thread_id,kind,title,body,urgency,status,revision,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,$3,'Approval','Approve deploy','Deploy body',$4,'Open',1,$5,$5)
                    """, $"req-{w}-{p}", ws, prj, botThread, p % 2, ts);

                Exec(cmd, """
                    INSERT INTO app_drive_docs(doc_id,workspace_id,project_id,path,title,content,version,updated_by,updated_at_ms)
                    VALUES($0,$1,$2,$3,$4,'content',1,'usr-1',$5)
                    """, $"doc-{w}-{p}", ws, prj, $"docs/readme-{p}.md", $"Doc {p}", ts);

                Exec(cmd, """
                    INSERT INTO app_drive_proposals(id,project_id,path,content,expected_version,status)
                    VALUES($0,$1,$2,'proposed',1,'pending')
                    """, $"prop-{w}-{p}", prj, $"docs/readme-{p}.md");

                Exec(cmd, """
                    INSERT INTO app_library_pages(page_id,workspace_id,project_id,slug,title,content,pinned,version,updated_by,updated_at_ms)
                    VALUES($0,$1,$2,$3,$4,'page content',$5,1,'usr-1',$6)
                    """, $"page-{w}-{p}", ws, prj, $"page-{p}", $"Page {p}", p % 2, ts);

                Exec(cmd, """
                    INSERT INTO app_events(workspace_id,project_id,event_id,kind,routing,operation,created_at_ms)
                    VALUES($0,$1,$2,'push','Dispatch','sync',$3)
                    """, ws, prj, $"evt-{w}-{p}", ts);

                Exec(cmd, """
                    INSERT INTO app_usage(workspace_id,thread_id,model,input,output,cached,cost,created_at_ms)
                    VALUES($0,$1,'gemini-flash',1000,500,250,0.01,$2)
                    """, ws, botThread, ts);
            }

            for (int m = 0; m < 400; m++)
            {
                string thread = $"thr-{w}-{m % 15}-bot";
                string status = m == 398 ? "streaming" : m == 399 ? "queued" : "complete";
                Exec(cmd, """
                    INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                    VALUES($0,$1,$2,'user','usr-1','Tester',$3,'send',$4,$5,$5)
                    """, $"msg-{w}-{m}", thread, ws, $"Message payload {m}", status, baseMs + m);
            }

            for (int a = 0; a < 150; a++)
            {
                Exec(cmd, """
                    INSERT INTO app_audit_log(workspace_id,actor_id,actor_name,action,target,detail,created_at_ms)
                    VALUES($0,'usr-1','Tester',$1,$2,'ok',$3)
                    """, ws, a % 10 == 0 ? "bot.compacted" : "message.sent", $"thr-{w}-{a % 15}-bot", baseMs + a);
            }

            for (int k = 0; k < 60; k++)
            {
                string prefix = k % 3 == 0 ? "policy." : k % 3 == 1 ? "skill." : "invite.";
                Exec(cmd, """
                    INSERT INTO app_settings_state(workspace_id,key,value_json,updated_at_ms)
                    VALUES($0,$1,json_quote($2),$3)
                    """, ws, $"{prefix}item-{k:D3}", $"val-{k}", baseMs + k);
            }
        }

        tx.Commit();
    }

    private static void Exec(SqliteCommand cmd, string sql, params object?[] values)
    {
        cmd.CommandText = sql;
        cmd.Parameters.Clear();
        for (int i = 0; i < values.Length; i++)
            cmd.Parameters.AddWithValue("$" + i, values[i] ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }

    private List<string> ExplainQueryPlan(string sql, params object?[] values)
    {
        using var connection = new SqliteConnection($"Data Source={Database};Mode=ReadOnly;Pooling=False");
        connection.Open();
        using var cmd = connection.CreateCommand();
        cmd.CommandText = "EXPLAIN QUERY PLAN " + sql;
        for (int i = 0; i < values.Length; i++)
            cmd.Parameters.AddWithValue("$" + i, values[i] ?? DBNull.Value);
        using var reader = cmd.ExecuteReader();
        List<string> lines = [];
        while (reader.Read())
            lines.Add(reader.GetString(3));
        return lines;
    }

    private static void AssertIndexedPlan(string label, List<string> plan, bool requireCovering = false, bool forbidTempOrderBy = false)
    {
        string joined = string.Join(" | ", plan);
        Assert.NotEmpty(plan);
        Assert.Contains(plan, line => line.Contains("SEARCH", StringComparison.Ordinal) && line.Contains("INDEX", StringComparison.Ordinal));
        Assert.DoesNotContain(plan, line => line.StartsWith("SCAN app_", StringComparison.Ordinal));
        if (requireCovering)
            Assert.Contains(plan, line => line.Contains("USING COVERING INDEX", StringComparison.Ordinal));
        if (forbidTempOrderBy)
            Assert.DoesNotContain(plan, line => line.Contains("USE TEMP B-TREE FOR ORDER BY", StringComparison.Ordinal));
        Assert.False(string.IsNullOrWhiteSpace(joined), label);
    }

    [Fact]
    public void HotQueries_UseCoveringOrSearchIndexes_WithZeroFullTableScans()
    {
        // 1. app_projects by workspace + slug
        AssertIndexedPlan("projects_by_ws_slug", ExplainQueryPlan(
            "SELECT project_id FROM app_projects WHERE workspace_id=$0 AND slug=$1",
            "ws-0", "project-01"));

        // 2. app_projects sidebar + bot thread join (covering index, no temp sort)
        AssertIndexedPlan("projects_sidebar", ExplainQueryPlan("""
            SELECT p.project_id,p.slug,p.name,p.accent,t.thread_id,t.status,p.updated_at_ms
            FROM app_projects p JOIN app_threads t ON t.project_id=p.project_id AND t.kind='Bot'
            WHERE p.workspace_id=$0 ORDER BY p.updated_at_ms DESC,p.slug
            """, "ws-0"), requireCovering: true, forbidTempOrderBy: true);

        // 3. app_threads by workspace + project ordered by updated_at_ms DESC
        AssertIndexedPlan("threads_ws_project", ExplainQueryPlan("""
            SELECT thread_id,title,status,visibility FROM app_threads
            WHERE workspace_id=$0 AND project_id=$1 ORDER BY updated_at_ms DESC
            """, "ws-0", "prj-0-0"), requireCovering: true, forbidTempOrderBy: true);

        // 4. app_threads workspace status count + project crew lookup
        AssertIndexedPlan("threads_ws_status", ExplainQueryPlan(
            "SELECT count(*) FROM app_threads WHERE workspace_id=$0 AND status=$1",
            "ws-0", "Working"), requireCovering: true);
        AssertIndexedPlan("threads_project_crew", ExplainQueryPlan(
            "SELECT thread_id,title,kind,status,updated_at_ms FROM app_threads WHERE project_id=$0 AND kind IN ('Specialist','Subagent')",
            "prj-0-0"), requireCovering: true);

        // 5. app_messages by workspace + thread + seq
        AssertIndexedPlan("messages_ws_thread_seq", ExplainQueryPlan("""
            SELECT message_id,seq,role,status,kind FROM app_messages
            WHERE workspace_id=$0 AND thread_id=$1 AND seq<$2 ORDER BY seq DESC LIMIT $3
            """, "ws-0", "thr-0-0-bot", long.MaxValue, 50), requireCovering: true, forbidTempOrderBy: true);

        // 6. app_messages chat page + partial active status indexes
        AssertIndexedPlan("messages_chat_page", ExplainQueryPlan("""
            SELECT message_id,seq,role,author_name,markdown,status,kind,created_at_ms FROM app_messages
            WHERE thread_id=$0 AND seq<$1 AND status IN ('complete','streaming','failed')
            AND (kind!='aside' OR $3 OR author_id=$4) ORDER BY seq DESC LIMIT $2
            """, "thr-0-0-bot", long.MaxValue, 50, true, "usr-1"), forbidTempOrderBy: true);
        AssertIndexedPlan("messages_streaming", ExplainQueryPlan(
            "SELECT message_id,markdown FROM app_messages WHERE thread_id=$0 AND status='streaming'",
            "thr-0-0-bot"));
        AssertIndexedPlan("messages_queued", ExplainQueryPlan("""
            SELECT message_id,client_command_id,markdown,kind FROM app_messages
            WHERE workspace_id=$0 AND thread_id=$1 AND author_id=$2 AND status='queued' ORDER BY seq
            """, "ws-0", "thr-0-0-bot", "usr-1"), forbidTempOrderBy: true);

        // 7. app_needs_you sidebar ordered + thread open check
        AssertIndexedPlan("needs_you_sidebar", ExplainQueryPlan("""
            SELECT n.id,n.project_id,p.slug,n.thread_id,n.kind,n.status,n.title,n.body,n.urgency,n.claimed_by,n.created_at_ms,n.revision
            FROM app_needs_you n JOIN app_projects p ON n.project_id=p.project_id
            WHERE n.workspace_id=$0 AND ($1 IS NULL OR n.thread_id=$1)
            ORDER BY n.urgency DESC,n.updated_at_ms DESC
            """, "ws-0", null), forbidTempOrderBy: true);
        AssertIndexedPlan("needs_you_thread_exists", ExplainQueryPlan(
            "SELECT EXISTS(SELECT 1 FROM app_needs_you n WHERE n.thread_id=$0 AND n.status IN ('Open','Claimed'))",
            "thr-0-0-bot"), requireCovering: true);

        // 8. app_audit_log max id by workspace + target logs + compaction timestamp
        AssertIndexedPlan("audit_max_id", ExplainQueryPlan(
            "SELECT max(id) FROM app_audit_log WHERE workspace_id=$0",
            "ws-0"), requireCovering: true);
        AssertIndexedPlan("audit_sidepane", ExplainQueryPlan(
            "SELECT id,action,detail,created_at_ms FROM app_audit_log WHERE workspace_id=$0 AND target=$1 ORDER BY id DESC LIMIT 100",
            "ws-0", "thr-0-0-bot"), requireCovering: true, forbidTempOrderBy: true);
        AssertIndexedPlan("audit_compacted", ExplainQueryPlan(
            "SELECT max(created_at_ms) FROM app_audit_log WHERE workspace_id=$0 AND target=$1 AND action='bot.compacted'",
            "ws-0", "thr-0-0-bot"), requireCovering: true);

        // 9. app_settings_state prefix lookups (LiveSettings.Keys substr & range prefix)
        AssertIndexedPlan("settings_prefix_substr", ExplainQueryPlan("""
            SELECT substr(key,length($1)+1),json_extract(value_json,'$') FROM app_settings_state
            WHERE workspace_id=$0 AND substr(key,1,length($1))=$1
            """, "ws-0", "policy."), requireCovering: true);
        AssertIndexedPlan("settings_prefix_range", ExplainQueryPlan("""
            SELECT key,json_extract(value_json,'$') FROM app_settings_state
            WHERE workspace_id=$0 AND key>=$1 AND key<$2
            """, "ws-0", "policy.", "policy/"), requireCovering: true);

        // 10. Drive docs, proposals, library pages, usage, events
        AssertIndexedPlan("drive_docs_ws", ExplainQueryPlan(
            "SELECT doc_id,title,path FROM app_drive_docs WHERE workspace_id=$0",
            "ws-0"), requireCovering: true);
        AssertIndexedPlan("drive_proposals_pending", ExplainQueryPlan(
            "SELECT id,path,expected_version FROM app_drive_proposals WHERE project_id=$0 AND status='pending'",
            "prj-0-0"), requireCovering: true);
        AssertIndexedPlan("library_pages_order", ExplainQueryPlan(
            "SELECT page_id,title,updated_by,updated_at_ms,content FROM app_library_pages WHERE project_id=$0 ORDER BY pinned DESC,updated_at_ms DESC",
            "prj-0-0"), forbidTempOrderBy: true);
        AssertIndexedPlan("usage_analytics", ExplainQueryPlan(
            "SELECT model,sum(input),sum(output),sum(cached),sum(cost),count(*) FROM app_usage WHERE workspace_id=$0 AND created_at_ms BETWEEN $1 AND $2 GROUP BY model",
            "ws-0", 0L, long.MaxValue), requireCovering: true);
        AssertIndexedPlan("events_recent", ExplainQueryPlan(
            "SELECT event_id,kind,operation,routing,created_at_ms FROM app_events WHERE workspace_id=$0 AND ($1 IS NULL OR project_id=$1) ORDER BY created_at_ms DESC LIMIT 100",
            "ws-0", null), requireCovering: true, forbidTempOrderBy: true);
    }

    [Fact]
    public void PooledWalStore_AppliesTuningPragmasOnceAndSupportsDeferredReadOnlyReads()
    {
        Assert.True(_store.IsReady());

        var storeType = typeof(SqliteLiveWorkspaceStore);
        var openWrite = storeType.GetMethod("Open", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var openRead = storeType.GetMethod("OpenRead", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var unitType = storeType.GetNestedType("Unit", BindingFlags.NonPublic)!;
        var textMethod = unitType.GetMethod("Text", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var numberMethod = unitType.GetMethod("Number", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var executeMethod = unitType.GetMethod("Execute", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var beginMethod = unitType.GetMethod("Begin", BindingFlags.Instance | BindingFlags.NonPublic)!;
        var readTxMethod = unitType.GetMethod("ReadTransaction", BindingFlags.Instance | BindingFlags.NonPublic)!;

        // Open twice from each pool to verify pooled handles retain all tuning pragmas without re-applying them.
        for (int pass = 0; pass < 2; pass++)
        {
            using var writeUnit = (IDisposable)openWrite.Invoke(_store, null)!;
            Assert.Equal("wal", (string?)textMethod.Invoke(writeUnit, ["PRAGMA journal_mode", Array.Empty<object?>()]));
            Assert.Equal(1L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA synchronous", Array.Empty<object?>()])!);
            Assert.Equal(2L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA temp_store", Array.Empty<object?>()])!);
            Assert.Equal(134_217_728L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA mmap_size", Array.Empty<object?>()])!);
            Assert.Equal(-32_768L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA cache_size", Array.Empty<object?>()])!);
            Assert.Equal(1L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA foreign_keys", Array.Empty<object?>()])!);
            Assert.Equal(5_000L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA busy_timeout", Array.Empty<object?>()])!);
            Assert.Equal(0L, (long)numberMethod.Invoke(writeUnit, ["PRAGMA query_only", Array.Empty<object?>()])!);

            using var readUnit = (IDisposable)openRead.Invoke(_store, null)!;
            Assert.Equal("wal", (string?)textMethod.Invoke(readUnit, ["PRAGMA journal_mode", Array.Empty<object?>()]));
            Assert.Equal(2L, (long)numberMethod.Invoke(readUnit, ["PRAGMA temp_store", Array.Empty<object?>()])!);
            Assert.Equal(134_217_728L, (long)numberMethod.Invoke(readUnit, ["PRAGMA mmap_size", Array.Empty<object?>()])!);
            Assert.Equal(-32_768L, (long)numberMethod.Invoke(readUnit, ["PRAGMA cache_size", Array.Empty<object?>()])!);
            Assert.Equal(1L, (long)numberMethod.Invoke(readUnit, ["PRAGMA foreign_keys", Array.Empty<object?>()])!);
            Assert.Equal(5_000L, (long)numberMethod.Invoke(readUnit, ["PRAGMA busy_timeout", Array.Empty<object?>()])!);
            Assert.Equal(1L, (long)numberMethod.Invoke(readUnit, ["PRAGMA query_only", Array.Empty<object?>()])!);
        }

        // Verify a deferred read transaction does not block while a BEGIN IMMEDIATE write transaction is open.
        using (var writer = (IDisposable)openWrite.Invoke(_store, null)!)
        using (var writeTx = (IDisposable)beginMethod.Invoke(writer, null)!)
        {
            using var reader = (IDisposable)openRead.Invoke(_store, null)!;
            using var readTx = (IDisposable)readTxMethod.Invoke(reader, null)!;
            long maxAudit = (long)numberMethod.Invoke(reader, ["SELECT max(id) FROM app_audit_log WHERE workspace_id=$0", new object?[] { "ws-0" }])!;
            Assert.True(maxAudit > 0);

            var tie = Assert.Throws<TargetInvocationException>(() =>
                executeMethod.Invoke(reader, ["DELETE FROM app_audit_log WHERE id=-1", Array.Empty<object?>()]));
            Assert.IsType<SqliteException>(tie.InnerException);
        }
    }

    [Fact]
    public async Task WarmPooledReads_1000ReadsCompleteInMilliseconds()
    {
        var threadId = new ThreadId("thr-0-0-bot");
        var workspaceId = new WorkspaceId("ws-0");
        var projectId = new ProjectId("prj-0-0");

        using var provider = new ServiceCollection().BuildServiceProvider();
        var reader = new SqliteNoeProjectionReader(_store, provider);

        // Warm up pooled connections & SQLite page/mmap caches.
        for (int i = 0; i < 10; i++)
        {
            Assert.True(_store.TryGetThreadRepository(threadId, out var warmedRepo));
            Assert.Equal("/repos/ws-0/project-00", warmedRepo);
        }

        var sw = Stopwatch.StartNew();
        for (int i = 0; i < 1_000; i++)
        {
            Assert.True(_store.TryGetThreadRepository(threadId, out var repo));
            Assert.Equal("/repos/ws-0/project-00", repo);
        }
        sw.Stop();

        var budgetMs = string.Equals(Environment.GetEnvironmentVariable("CI"), "true", StringComparison.OrdinalIgnoreCase)
            ? 3_000
            : 1_000;
        Assert.True(sw.ElapsedMilliseconds < budgetMs,
            $"Expected 1,000 warm pooled reads to finish under {budgetMs}ms, took {sw.Elapsed.TotalMilliseconds:F2} ms.");

        // Also verify hot projection reader paths succeed cleanly against the tuned WAL store.
        var sidebar = await reader.GetSidebarAsync(workspaceId);
        Assert.Equal(15, sidebar.Projects.Count);

        var chat = await reader.GetChatPageAsync(projectId, threadId, limit: 25);
        Assert.NotNull(chat);
        Assert.NotEmpty(chat.Blocks);

        var audit = await reader.GetAuditEntriesAsync(workspaceId, limit: 25);
        Assert.Equal(25, audit.Count);
    }

    [Fact]
    public void Dispose_ClearsConnectionPools_AndAllowsCleanDirectoryDeletion()
    {
        var tempDir = Directory.CreateTempSubdirectory("noe-sqlite-dispose-");
        try
        {
            string dbPath = Path.Combine(tempDir.FullName, "temp.db");
            using (var tempStore = new SqliteLiveWorkspaceStore(dbPath))
            {
                Assert.True(tempStore.IsReady());
                Assert.False(tempStore.TryGetThreadRepository(new ThreadId("thr-missing"), out _));
            }

            tempDir.Delete(recursive: true);
            Assert.False(tempDir.Exists);
        }
        finally
        {
            if (tempDir.Exists)
                tempDir.Delete(recursive: true);
        }
    }
}
