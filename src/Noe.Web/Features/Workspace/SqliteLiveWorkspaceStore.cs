using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Companion UI tables. Operations lease pooled WAL connections tuned once per physical handle.
/// Writes use BEGIN IMMEDIATE so checks and their dependent writes share a serializable transaction, even across processes;
/// reads can use pooled read-only / deferred snapshot connections without taking write locks.</summary>
public sealed class SqliteLiveWorkspaceStore : IDisposable
{
    private static readonly ConditionalWeakTable<SQLitePCL.sqlite3, object> ConfiguredHandles = new();
    private static readonly object ConfiguredSentinel = new();
    private static readonly string[] ParameterNames =
        ["$0", "$1", "$2", "$3", "$4", "$5", "$6", "$7", "$8", "$9", "$10", "$11", "$12", "$13", "$14", "$15"];

    private const string InitPragmasSql = """
        PRAGMA busy_timeout=5000;
        PRAGMA foreign_keys=ON;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA temp_store=MEMORY;
        PRAGMA mmap_size=134217728;
        PRAGMA cache_size=-32768;
        """;

    private const string WriteConnectionPragmasSql = """
        PRAGMA journal_size_limit=67108864;
        PRAGMA foreign_keys=ON;
        PRAGMA busy_timeout=5000;
        PRAGMA synchronous=NORMAL;
        PRAGMA temp_store=MEMORY;
        PRAGMA mmap_size=134217728;
        PRAGMA cache_size=-32768;
        """;

    private const string ReadConnectionPragmasSql = """
        PRAGMA foreign_keys=ON;
        PRAGMA busy_timeout=5000;
        PRAGMA temp_store=MEMORY;
        PRAGMA mmap_size=134217728;
        PRAGMA cache_size=-32768;
        PRAGMA query_only=ON;
        """;

    private sealed record SchemaTableCache(long Version, HashSet<string> Tables);

    private readonly string _connection;
    private readonly string _readConnection;
    private readonly TimeProvider _clock;
    private SchemaTableCache? _schemaTableCache;
    private int _disposed;
    public string DatabasePath { get; }
    public string DataDirectory => Path.GetDirectoryName(DatabasePath)!;
    internal long Now => _clock.GetUtcNow().ToUnixTimeMilliseconds();

    public SqliteLiveWorkspaceStore(string databasePath, TimeProvider? clock = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);
        _clock = clock ?? TimeProvider.System;
        DatabasePath = Path.GetFullPath(databasePath);
        Directory.CreateDirectory(DataDirectory);
        _connection = new SqliteConnectionStringBuilder
        {
            DataSource = DatabasePath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Cache = SqliteCacheMode.Default,
            Pooling = true,
            DefaultTimeout = 5,
            ForeignKeys = true
        }.ToString();
        _readConnection = new SqliteConnectionStringBuilder
        {
            DataSource = DatabasePath,
            Mode = SqliteOpenMode.ReadOnly,
            Cache = SqliteCacheMode.Default,
            Pooling = true,
            DefaultTimeout = 5,
            ForeignKeys = true
        }.ToString();
        using var connection = new SqliteConnection(_connection);
        connection.Open();
        using var cmd = connection.CreateCommand();
        cmd.CommandText = InitPragmasSql;
        cmd.ExecuteNonQuery();
        EnsureSchema(connection);
        _schemaTableCache = LoadSchemaTables(connection);
        if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
            ConfiguredHandles.AddOrUpdate(handle, ConfiguredSentinel);
    }

    private static SchemaTableCache LoadSchemaTables(SqliteConnection connection)
    {
        using var versionCmd = connection.CreateCommand();
        versionCmd.CommandText = "PRAGMA schema_version";
        long version = versionCmd.ExecuteScalar() is long v ? v : 0;

        using var tablesCmd = connection.CreateCommand();
        tablesCmd.CommandText = "SELECT name FROM sqlite_schema WHERE type='table'";
        using var reader = tablesCmd.ExecuteReader();
        var tables = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        while (reader.Read())
            tables.Add(reader.GetString(0));
        return new SchemaTableCache(version, tables);
    }

    /// <summary>Initialize UI tables on an open connection before starting a CLI or web write.</summary>
    public static void EnsureSchema(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = "PRAGMA foreign_keys";
        bool foreignKeys = cmd.ExecuteScalar() is 1L;
        // SQLite requires foreign keys off outside the transaction when rebuilding a referenced table.
        cmd.CommandText = "PRAGMA foreign_keys=OFF";
        cmd.ExecuteNonQuery();
        try
        {
            using var transaction = connection.BeginTransaction(deferred: false);
            cmd.Transaction = transaction;
            cmd.CommandText = """
                SELECT EXISTS(SELECT 1 FROM pragma_table_info('app_projects')) AND (
                    EXISTS(SELECT 1 FROM pragma_table_info('app_projects') WHERE name='repo_path' AND "notnull"=1)
                    OR NOT EXISTS(
                        SELECT 1 FROM pragma_index_list('app_projects') i WHERE i."unique"=1 AND i.partial=0
                        AND (SELECT group_concat(name, ',' ORDER BY seqno) FROM pragma_index_info(i.name))='workspace_id,project_id'))
                """;
            bool rebuild = cmd.ExecuteScalar() is 1L;
            if (rebuild)
            {
                cmd.CommandText = """
                    CREATE TEMP TABLE legacy_projects AS SELECT workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms FROM app_projects;
                    DROP TABLE app_projects;
                    """;
                cmd.ExecuteNonQuery();
            }
            cmd.CommandText = Schema;
            cmd.ExecuteNonQuery();
            EnsureColumn(cmd, "app_bot_models", "revision", "INTEGER NOT NULL DEFAULT 0");
            EnsureColumn(cmd, "app_threads", "parent_thread_id", "TEXT");
            EnsureColumn(cmd, "app_worker_resumes", "worker_id", "TEXT");
            EnsureColumn(cmd, "app_messages", "audio_url", "TEXT");
            EnsureColumn(cmd, "app_messages", "voice_tier", "TEXT");
            EnsureColumn(cmd, "app_needs_you", "options_json", "TEXT");
            EnsureColumn(cmd, "app_needs_you", "secret_name", "TEXT");
            EnsureColumn(cmd, "app_needs_you", "reply_mode", "TEXT");
            cmd.CommandText = """
                CREATE INDEX IF NOT EXISTS app_threads_parent
                  ON app_threads(workspace_id,project_id,parent_thread_id,updated_at_ms DESC);
                """;
            cmd.ExecuteNonQuery();
            if (rebuild)
            {
                cmd.CommandText = """
                    INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                    SELECT workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms FROM legacy_projects;
                    DROP TABLE legacy_projects;
                    """;
                cmd.ExecuteNonQuery();
            }
            EnsureProjectBots(transaction);
            if (rebuild)
            {
                cmd.CommandText = "PRAGMA foreign_key_check";
                if (cmd.ExecuteScalar() is not null) throw new InvalidDataException("Invalid references after migrating app_projects.");
            }
            transaction.Commit();
        }
        finally
        {
            cmd.Transaction = null;
            if (foreignKeys)
            {
                cmd.CommandText = "PRAGMA foreign_keys=ON";
                cmd.ExecuteNonQuery();
            }
        }
    }

    private static void EnsureColumn(SqliteCommand cmd, string table, string column, string sqlType)
    {
        cmd.CommandText = $"SELECT EXISTS(SELECT 1 FROM pragma_table_info('{table}') WHERE name='{column}')";
        if (cmd.ExecuteScalar() is 1L) return;
        cmd.CommandText = $"ALTER TABLE {table} ADD COLUMN {column} {sqlType}";
        cmd.ExecuteNonQuery();
    }

    public static void EnsureProjectBots(SqliteTransaction transaction)
    {
        using var cmd = transaction.Connection!.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = """
            WITH missing AS MATERIALIZED (
                SELECT 'thr-' || lower(hex(randomblob(16))) AS id,p.* FROM app_projects p
                WHERE NOT EXISTS (SELECT 1 FROM app_threads t WHERE t.project_id=p.project_id AND t.kind='Bot')
            )
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
            SELECT id,workspace_id,project_id,id,name || ' · Bot','Bot','Idle',created_at_ms,updated_at_ms FROM missing
            """;
        cmd.ExecuteNonQuery();
    }

    public bool IsReady()
    {
        try
        {
            using var db = OpenRead();
            return db.Text("PRAGMA journal_mode") == "wal" &&
                db.HasTable("app_projects") && db.HasTable("app_threads") && db.HasTable("app_messages");
        }
        catch (SqliteException) { return false; }
    }

    internal Unit Open() => new(_connection, readOnly: false, this);

    internal Unit OpenRead() => new(_readConnection, readOnly: true, this);

    internal T Read<T>(Func<Unit, T> action)
    {
        using var db = OpenRead();
        using var transaction = db.ReadTransaction();
        return action(db);
    }

    internal T Write<T>(Func<Unit, T> action)
    {
        using var db = Open();
        using var transaction = db.Begin();
        T result = action(db);
        transaction.Commit();
        return result;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        ClearPool(_connection);
        ClearPool(_readConnection);
    }

    private static void ClearPool(string connectionString)
    {
        using var connection = new SqliteConnection(connectionString);
        SqliteConnection.ClearPool(connection);
    }

    private static void ConfigureConnection(SqliteConnection connection, bool readOnly)
    {
        if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
        {
            if (ConfiguredHandles.TryGetValue(handle, out _)) return;
            string sql = readOnly ? ReadConnectionPragmasSql : WriteConnectionPragmasSql;
            int rc = SQLitePCL.raw.sqlite3_exec(handle, sql);
            if (rc != SQLitePCL.raw.SQLITE_OK)
                SqliteException.ThrowExceptionForRC(rc, handle);
            ConfiguredHandles.AddOrUpdate(handle, ConfiguredSentinel);
            return;
        }

        using var cmd = connection.CreateCommand();
        cmd.CommandText = readOnly ? ReadConnectionPragmasSql : WriteConnectionPragmasSql;
        cmd.ExecuteNonQuery();
    }

    internal sealed class Unit : IDisposable
    {
        private readonly SqliteConnection _db;
        private readonly bool _readOnly;
        private readonly SqliteLiveWorkspaceStore? _owner;
        private SqliteTransaction? _transaction;
        private long? _checkedSchemaVersion;
        private SchemaTableCache? _localSchemaTables;

        internal Unit(string connection) : this(connection, readOnly: false, owner: null) { }

        internal Unit(string connection, bool readOnly) : this(connection, readOnly, owner: null) { }

        internal Unit(string connection, bool readOnly, SqliteLiveWorkspaceStore? owner)
        {
            _readOnly = readOnly;
            _owner = owner;
            _db = new(connection);
            try
            {
                _db.Open();
                ConfigureConnection(_db, readOnly);
            }
            catch { Dispose(); throw; }
        }

        internal SqliteTransaction Begin() => _transaction = _db.BeginTransaction(deferred: false);

        internal SqliteTransaction ReadTransaction() => _transaction = _db.BeginTransaction(deferred: true);

        private SqliteCommand Command(string sql, object?[] values)
        {
            var cmd = _db.CreateCommand();
            cmd.Transaction = _transaction;
            cmd.CommandText = sql;
            for (int i = 0; i < values.Length; i++)
                cmd.Parameters.AddWithValue(i < ParameterNames.Length ? ParameterNames[i] : "$" + i, values[i] ?? DBNull.Value);
            return cmd;
        }

        internal int Execute(string sql, params object?[] values)
        {
            _checkedSchemaVersion = null;
            _localSchemaTables = null;
            using var cmd = Command(sql, values);
            return cmd.ExecuteNonQuery();
        }

        internal string? Text(string sql, params object?[] values)
        {
            using var cmd = Command(sql, values);
            return cmd.ExecuteScalar() as string;
        }

        internal long Number(string sql, params object?[] values)
        {
            using var cmd = Command(sql, values);
            return cmd.ExecuteScalar() is long n ? n : 0;
        }

        internal List<T> Query<T>(string sql, Func<SqliteDataReader, T> read, params object?[] values)
        {
            using var cmd = Command(sql, values);
            using var reader = cmd.ExecuteReader();
            List<T> rows = [];
            while (reader.Read()) rows.Add(read(reader));
            return rows;
        }

        /// <summary>Cached table-existence check backed by SQLite's <c>PRAGMA schema_version</c> cookie.</summary>
        internal bool HasTable(string table)
        {
            if (_owner is null)
                return Number("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name=$0)", table) != 0;

            long version = _checkedSchemaVersion ??= Number("PRAGMA schema_version");
            if (_localSchemaTables is { } local && local.Version == version)
                return local.Tables.Contains(table);

            var cached = Volatile.Read(ref _owner._schemaTableCache);
            if (cached is not null && cached.Version == version)
                return cached.Tables.Contains(table);

            var tables = new HashSet<string>(
                Query("SELECT name FROM sqlite_schema WHERE type='table'", static r => r.GetString(0)),
                StringComparer.OrdinalIgnoreCase);
            var refreshed = new SchemaTableCache(version, tables);
            _localSchemaTables = refreshed;

            // Never publish uncommitted DDL from an active write transaction into the shared cache.
            if (_transaction is null || _readOnly)
            {
                while (true)
                {
                    var prior = Volatile.Read(ref _owner._schemaTableCache);
                    if (prior is not null && prior.Version >= version)
                        break;
                    if (Interlocked.CompareExchange(ref _owner._schemaTableCache, refreshed, prior) == prior)
                        break;
                }
            }

            return tables.Contains(table);
        }

        internal List<Streaming.NoeDemoState.Attachment> Attachments(string block) =>
            Query("""
                SELECT digest,name,size,content_type FROM app_message_attachments WHERE message_id=$0 ORDER BY position
                """, r => new Streaming.NoeDemoState.Attachment(r.GetString(0), r.GetString(1), r.GetInt64(2), r.GetString(3)), block);

        internal long Revision(WorkspaceId workspace) =>
            Number("SELECT max(id) FROM app_audit_log WHERE workspace_id=$0", workspace.Value);

        internal void Audit(WorkspaceId workspace, string? actor, string name, string action, string target, long now, string detail = "ok") =>
            Execute("""
                INSERT INTO app_audit_log(workspace_id,actor_id,actor_name,action,target,detail,created_at_ms)
                VALUES($0,$1,$2,$3,$4,$5,$6)
                """, workspace.Value, actor, name, action, target, detail, now);

        internal void Audit(ViewerContext actor, string action, string target, long now, string detail = "ok") =>
            Audit(actor.WorkspaceId, actor.UserId.Value, actor.DisplayName, action, target, now, detail);

        internal LiveThread? Thread(string id, WorkspaceId? workspace = null) =>
            Query("""
                SELECT t.workspace_id,t.project_id,p.slug,t.thread_id,t.title,t.kind,t.status,t.takeover_by,p.repo_path,p.accent,t.visibility,t.parent_thread_id
                FROM app_threads t JOIN app_projects p ON t.project_id=p.project_id AND t.workspace_id=p.workspace_id
                WHERE t.thread_id=$0 AND ($1 IS NULL OR t.workspace_id=$1)
                """, r => new LiveThread(new(r.GetString(0)), new(r.GetString(1)), r.GetString(2), new(r.GetString(3)),
                    r.GetString(4), Enum.Parse<ThreadKind>(r.GetString(5)), Enum.Parse<ThreadStatus>(r.GetString(6)),
                    r.Optional(7), r.Optional(8), r.GetString(9), Enum.Parse<ThreadVisibility>(r.GetString(10)),
                    r.Optional(11) is { } parent ? new ThreadId(parent) : null), id, workspace?.Value).SingleOrDefault();

        internal string? Setting(WorkspaceId workspace, string key) =>
            Text("SELECT json_extract(value_json,'$') FROM app_settings_state WHERE workspace_id=$0 AND key=$1", workspace.Value, key);

        internal void Set(WorkspaceId workspace, string key, string value, long now) =>
            Execute("""
                INSERT INTO app_settings_state VALUES($0,$1,json_quote($2),$3)
                ON CONFLICT(workspace_id,key) DO UPDATE SET value_json=excluded.value_json,updated_at_ms=excluded.updated_at_ms
                """, workspace.Value, key, value, now);

        public void Dispose()
        {
            _transaction?.Dispose();
            _transaction = null;
            _db.Dispose();
        }
    }

    private const string Schema = """
        CREATE TABLE IF NOT EXISTS app_projects(
          workspace_id TEXT NOT NULL, project_id TEXT PRIMARY KEY, slug TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL,
          repo_path TEXT, accent TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          UNIQUE(workspace_id,slug), UNIQUE(workspace_id,project_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_projects_sidebar
          ON app_projects(workspace_id,updated_at_ms DESC,slug,project_id,name,accent);
        CREATE TABLE IF NOT EXISTS app_threads(
          thread_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL,
          title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, takeover_by TEXT,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, visibility TEXT NOT NULL DEFAULT 'Active',
          parent_thread_id TEXT,
          UNIQUE(workspace_id,thread_id), FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS app_bot ON app_threads(project_id) WHERE kind='Bot';
        CREATE INDEX IF NOT EXISTS app_threads_workspace_project_updated
          ON app_threads(workspace_id,project_id,updated_at_ms DESC,thread_id,title,status,visibility);
        CREATE INDEX IF NOT EXISTS app_threads_workspace_updated
          ON app_threads(workspace_id,updated_at_ms DESC,project_id,thread_id,title,status,visibility);
        CREATE INDEX IF NOT EXISTS app_threads_workspace_status
          ON app_threads(workspace_id,status);
        CREATE INDEX IF NOT EXISTS app_threads_project_kind
          ON app_threads(project_id,kind,thread_id,title,status,updated_at_ms);
        CREATE TABLE IF NOT EXISTS app_bot_models(
          workspace_id TEXT NOT NULL, thread_id TEXT NOT NULL, provider_key TEXT, model_id TEXT,
          effort TEXT NOT NULL CHECK(effort IN ('low','medium','high','xhigh')),
          revision INTEGER NOT NULL DEFAULT 0,
          CHECK((provider_key IS NULL) = (model_id IS NULL)),
          PRIMARY KEY(workspace_id,thread_id),
          FOREIGN KEY(workspace_id,thread_id) REFERENCES app_threads(workspace_id,thread_id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_messages(
          seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL, role TEXT NOT NULL, author_id TEXT, author_name TEXT NOT NULL, markdown TEXT NOT NULL,
          kind TEXT NOT NULL, status TEXT NOT NULL, client_command_id TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          audio_url TEXT, voice_tier TEXT,
          FOREIGN KEY(workspace_id,thread_id) REFERENCES app_threads(workspace_id,thread_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS app_message_commands ON app_messages(thread_id,client_command_id)
          WHERE client_command_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS app_messages_workspace_thread_seq
          ON app_messages(workspace_id,thread_id,seq DESC,status,kind,role,author_id,message_id);
        CREATE INDEX IF NOT EXISTS app_messages_thread_seq_meta
          ON app_messages(thread_id,seq DESC,status,kind,role,author_id,message_id);
        CREATE INDEX IF NOT EXISTS app_messages_streaming
          ON app_messages(thread_id,seq) WHERE status='streaming';
        CREATE INDEX IF NOT EXISTS app_messages_queued
          ON app_messages(workspace_id,thread_id,author_id,seq) WHERE status='queued';
        CREATE INDEX IF NOT EXISTS app_messages_thread_queued
          ON app_messages(thread_id,author_id,seq) WHERE status='queued';
        CREATE TABLE IF NOT EXISTS app_pending_dispatches(
          message_id TEXT PRIMARY KEY REFERENCES app_messages(message_id) ON DELETE CASCADE
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_worker_resumes(
          report_id TEXT PRIMARY KEY REFERENCES app_messages(message_id) ON DELETE CASCADE,
          source_id TEXT NOT NULL REFERENCES app_messages(message_id) ON DELETE CASCADE,
          claimed INTEGER NOT NULL DEFAULT 0,
          worker_id TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_worker_resumes_pending ON app_worker_resumes(report_id) WHERE claimed<2;
        CREATE TABLE IF NOT EXISTS app_bot_routine_runs(
          run_id TEXT PRIMARY KEY, routine_id TEXT NOT NULL, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, thread_id TEXT,
          trigger TEXT NOT NULL, news TEXT, state TEXT NOT NULL, outcome TEXT,
          created_at_ms INTEGER NOT NULL, started_at_ms INTEGER, finished_at_ms INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_bot_routine_runs_routine ON app_bot_routine_runs(routine_id,created_at_ms DESC);
        CREATE INDEX IF NOT EXISTS app_bot_routine_runs_thread ON app_bot_routine_runs(thread_id,started_at_ms);
        CREATE INDEX IF NOT EXISTS app_bot_routine_runs_open ON app_bot_routine_runs(created_at_ms) WHERE state='queued';
        CREATE TABLE IF NOT EXISTS app_bot_exchanges(
          exchange_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, conversation_id TEXT NOT NULL,
          source_thread_id TEXT NOT NULL REFERENCES app_threads(thread_id) ON DELETE CASCADE,
          target_thread_id TEXT NOT NULL REFERENCES app_threads(thread_id) ON DELETE CASCADE,
          author_id TEXT NOT NULL, command INTEGER NOT NULL, body TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','running','replied','stopped','done','cancelled')),
          reply TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_bot_exchanges_open ON app_bot_exchanges(updated_at_ms)
          WHERE state IN ('queued','replied','stopped');
        CREATE INDEX IF NOT EXISTS app_bot_exchanges_conversation ON app_bot_exchanges(workspace_id,conversation_id);
        CREATE INDEX IF NOT EXISTS app_bot_exchanges_source ON app_bot_exchanges(source_thread_id,state);
        CREATE INDEX IF NOT EXISTS app_bot_exchanges_target ON app_bot_exchanges(target_thread_id,state);
        CREATE TABLE IF NOT EXISTS app_message_attachments(
          message_id TEXT NOT NULL REFERENCES app_messages(message_id) ON DELETE CASCADE,
          position INTEGER NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, content_type TEXT NOT NULL,
          PRIMARY KEY(message_id,position)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_needs_you(
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, thread_id TEXT, kind TEXT NOT NULL,
          title TEXT NOT NULL, body TEXT NOT NULL, urgency INTEGER NOT NULL, status TEXT NOT NULL, claimed_by TEXT,
          claimed_by_name TEXT, resolution TEXT, revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id),
          FOREIGN KEY(workspace_id,thread_id) REFERENCES app_threads(workspace_id,thread_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_needs_you_workspace_thread_order
          ON app_needs_you(workspace_id,thread_id,urgency DESC,updated_at_ms DESC);
        CREATE INDEX IF NOT EXISTS app_requests ON app_needs_you(workspace_id,project_id,status);
        CREATE INDEX IF NOT EXISTS app_needs_you_workspace_order
          ON app_needs_you(workspace_id,urgency DESC,updated_at_ms DESC,thread_id,project_id,status);
        CREATE INDEX IF NOT EXISTS app_needs_you_thread_status
          ON app_needs_you(thread_id,status);
        CREATE TABLE IF NOT EXISTS app_drive_docs(
          doc_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, path TEXT NOT NULL,
          title TEXT NOT NULL, content TEXT NOT NULL, version INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
          UNIQUE(project_id,path), FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_drive_docs_workspace
          ON app_drive_docs(workspace_id,project_id,doc_id,path,title);
        CREATE TABLE IF NOT EXISTS app_drive_versions(
          doc_id TEXT NOT NULL REFERENCES app_drive_docs(doc_id), version INTEGER NOT NULL, content TEXT NOT NULL,
          updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY(doc_id,version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_drive_proposals(
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES app_projects(project_id), path TEXT NOT NULL,
          content TEXT NOT NULL, expected_version INTEGER NOT NULL, status TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_drive_proposals_project_status
          ON app_drive_proposals(project_id,status,id,path,expected_version);
        CREATE TABLE IF NOT EXISTS app_library_pages(
          page_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL,
          title TEXT NOT NULL, content TEXT NOT NULL, pinned INTEGER NOT NULL, version INTEGER NOT NULL,
          updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, UNIQUE(project_id,slug),
          FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_library_pages_project_order
          ON app_library_pages(project_id,pinned DESC,updated_at_ms DESC,page_id,title,updated_by);
        CREATE INDEX IF NOT EXISTS app_library_pages_workspace
          ON app_library_pages(workspace_id,project_id,page_id,title);
        CREATE TABLE IF NOT EXISTS app_diff_triages(
          workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, finding_id TEXT NOT NULL, status TEXT NOT NULL,
          updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY(workspace_id,project_id,finding_id),
          FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_onboarding_state(
          workspace_id TEXT PRIMARY KEY, completed_steps_json TEXT NOT NULL, node_name TEXT NOT NULL,
          authority_mode TEXT NOT NULL, theme TEXT NOT NULL, updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_settings_state(
          workspace_id TEXT NOT NULL, key TEXT NOT NULL, value_json TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
          PRIMARY KEY(workspace_id,key)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_settings_workspace_key_value
          ON app_settings_state(workspace_id,key,value_json);
        CREATE TABLE IF NOT EXISTS app_audit_log(
          id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, actor_id TEXT, actor_name TEXT NOT NULL, action TEXT NOT NULL,
          target TEXT NOT NULL, detail TEXT NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_audit_workspace_time_id
          ON app_audit_log(workspace_id,created_at_ms DESC,id DESC);
        CREATE INDEX IF NOT EXISTS app_audit_workspace ON app_audit_log(workspace_id,id);
        CREATE INDEX IF NOT EXISTS app_audit_workspace_target_id
          ON app_audit_log(workspace_id,target,id DESC,action,detail,created_at_ms);
        CREATE INDEX IF NOT EXISTS app_audit_workspace_target_action
          ON app_audit_log(workspace_id,target,action,created_at_ms DESC,actor_id,actor_name);
        CREATE TABLE IF NOT EXISTS app_usage(
          workspace_id TEXT NOT NULL, thread_id TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL,
          output INTEGER NOT NULL, cached INTEGER NOT NULL, cost REAL NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_usage_workspace_time
          ON app_usage(workspace_id,created_at_ms,model,input,output,cached,cost);
        CREATE TABLE IF NOT EXISTS app_receipts(
          workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, operation TEXT NOT NULL, command_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL, result_id TEXT NOT NULL, PRIMARY KEY(workspace_id,user_id,operation,command_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_events(
          workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, event_id TEXT PRIMARY KEY, kind TEXT NOT NULL,
          routing TEXT NOT NULL, operation TEXT NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_events_workspace_time
          ON app_events(workspace_id,created_at_ms DESC,project_id,event_id,kind,operation,routing);
        """;
}

internal sealed record LiveThread(WorkspaceId Workspace, ProjectId Project, string Slug, ThreadId Id, string Title,
    ThreadKind Kind, ThreadStatus Status, string? Holder, string? Repo, string Accent, ThreadVisibility Visibility,
    ThreadId? ParentThreadId = null);

internal static class LiveColumns
{
    internal static string? Optional(this SqliteDataReader reader, int index) => reader.IsDBNull(index) ? null : reader.GetString(index);
    internal static DateTimeOffset Date(this SqliteDataReader reader, int index) => DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(index));
}

internal sealed class LiveCommandException(string code, int status = 400) : Exception(code)
{
    internal int Status { get; } = status;
}
