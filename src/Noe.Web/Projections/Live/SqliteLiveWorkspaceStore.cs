using Microsoft.Data.Sqlite;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Companion UI tables. Each operation owns its connection. Writes use BEGIN IMMEDIATE
/// so checks and their dependent writes share a serializable transaction, even across processes.</summary>
public sealed class SqliteLiveWorkspaceStore
{
    private readonly string _connection;
    private readonly TimeProvider _clock;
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
            Pooling = false,
            DefaultTimeout = 5,
            ForeignKeys = true
        }.ToString();
        using var db = Open();
        db.Execute("PRAGMA journal_mode=WAL");
        Write(unit => unit.Execute(Schema));
    }

    public bool TryGetThreadRepository(ThreadId thread, out string? repoPath)
    {
        using var db = Open();
        var row = db.Thread(thread.Value);
        repoPath = row?.Repo;
        return row is not null;
    }

    public bool IsReady()
    {
        try
        {
            using var db = Open();
            return db.Text("PRAGMA journal_mode") == "wal" && db.Number("SELECT count(*) FROM sqlite_schema WHERE type='table' AND name IN ('app_projects','app_threads','app_messages')") == 3;
        }
        catch (SqliteException) { return false; }
    }

    internal Unit Open() => new(_connection);

    internal T Write<T>(Func<Unit, T> action)
    {
        using var db = Open();
        using var transaction = db.Begin();
        T result = action(db);
        transaction.Commit();
        return result;
    }

    internal sealed class Unit : IDisposable
    {
        private readonly SqliteConnection _db;
        private SqliteTransaction? _transaction;
        internal Unit(string connection)
        {
            _db = new(connection);
            try
            {
                _db.Open();
                Execute("PRAGMA busy_timeout=5000");
            }
            catch { Dispose(); throw; }
        }

        internal SqliteTransaction Begin() => _transaction = _db.BeginTransaction(deferred: false);

        private SqliteCommand Command(string sql, object?[] values)
        {
            var cmd = _db.CreateCommand();
            cmd.Transaction = _transaction;
            cmd.CommandText = sql;
            for (int i = 0; i < values.Length; i++)
                cmd.Parameters.AddWithValue("$" + i, values[i] ?? DBNull.Value);
            return cmd;
        }

        internal int Execute(string sql, params object?[] values)
        {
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
                SELECT t.workspace_id,t.project_id,p.slug,t.thread_id,t.title,t.kind,t.status,t.takeover_by,p.repo_path,p.accent,t.visibility
                FROM app_threads t JOIN app_projects p ON t.project_id=p.project_id AND t.workspace_id=p.workspace_id
                WHERE t.thread_id=$0 AND ($1 IS NULL OR t.workspace_id=$1)
                """, r => new LiveThread(new(r.GetString(0)), new(r.GetString(1)), r.GetString(2), new(r.GetString(3)),
                    r.GetString(4), Enum.Parse<ThreadKind>(r.GetString(5)), Enum.Parse<ThreadStatus>(r.GetString(6)),
                    r.Optional(7), r.Optional(8), r.GetString(9), Enum.Parse<ThreadVisibility>(r.GetString(10))), id, workspace?.Value).SingleOrDefault();

        internal string? Setting(WorkspaceId workspace, string key) =>
            Text("SELECT json_extract(value_json,'$') FROM app_settings_state WHERE workspace_id=$0 AND key=$1", workspace.Value, key);

        internal void Set(WorkspaceId workspace, string key, string value, long now) =>
            Execute("""
                INSERT INTO app_settings_state VALUES($0,$1,json_quote($2),$3)
                ON CONFLICT(workspace_id,key) DO UPDATE SET value_json=excluded.value_json,updated_at_ms=excluded.updated_at_ms
                """, workspace.Value, key, value, now);

        public void Dispose() => _db.Dispose();
    }

    private const string Schema = """
        CREATE TABLE IF NOT EXISTS app_projects(
          workspace_id TEXT NOT NULL, project_id TEXT PRIMARY KEY, slug TEXT NOT NULL COLLATE NOCASE, name TEXT NOT NULL,
          repo_path TEXT, accent TEXT NOT NULL, status TEXT NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          UNIQUE(workspace_id,slug), UNIQUE(workspace_id,project_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_threads(
          thread_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL,
          title TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, takeover_by TEXT,
          created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL, visibility TEXT NOT NULL DEFAULT 'Active',
          UNIQUE(workspace_id,thread_id), FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS app_bot ON app_threads(project_id) WHERE kind='Bot';
        CREATE INDEX IF NOT EXISTS app_project_threads ON app_threads(workspace_id,project_id,updated_at_ms);
        CREATE TABLE IF NOT EXISTS app_messages(
          seq INTEGER PRIMARY KEY AUTOINCREMENT, message_id TEXT NOT NULL UNIQUE, thread_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL, role TEXT NOT NULL, author_id TEXT, author_name TEXT NOT NULL, markdown TEXT NOT NULL,
          kind TEXT NOT NULL, status TEXT NOT NULL, client_command_id TEXT, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          FOREIGN KEY(workspace_id,thread_id) REFERENCES app_threads(workspace_id,thread_id)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS app_message_commands ON app_messages(thread_id,client_command_id)
          WHERE client_command_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS app_transcript ON app_messages(thread_id,seq);
        CREATE TABLE IF NOT EXISTS app_needs_you(
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, thread_id TEXT, kind TEXT NOT NULL,
          title TEXT NOT NULL, body TEXT NOT NULL, urgency INTEGER NOT NULL, status TEXT NOT NULL, claimed_by TEXT,
          claimed_by_name TEXT, resolution TEXT, revision INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
          FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id),
          FOREIGN KEY(workspace_id,thread_id) REFERENCES app_threads(workspace_id,thread_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_requests ON app_needs_you(workspace_id,project_id,status);
        CREATE TABLE IF NOT EXISTS app_drive_docs(
          doc_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, path TEXT NOT NULL,
          title TEXT NOT NULL, content TEXT NOT NULL, version INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL,
          UNIQUE(project_id,path), FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_drive_versions(
          doc_id TEXT NOT NULL REFERENCES app_drive_docs(doc_id), version INTEGER NOT NULL, content TEXT NOT NULL,
          updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, PRIMARY KEY(doc_id,version)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_drive_proposals(
          id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES app_projects(project_id), path TEXT NOT NULL,
          content TEXT NOT NULL, expected_version INTEGER NOT NULL, status TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_library_pages(
          page_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, slug TEXT NOT NULL,
          title TEXT NOT NULL, content TEXT NOT NULL, pinned INTEGER NOT NULL, version INTEGER NOT NULL,
          updated_by TEXT NOT NULL, updated_at_ms INTEGER NOT NULL, UNIQUE(project_id,slug),
          FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
        ) STRICT;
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
        CREATE TABLE IF NOT EXISTS app_audit_log(
          id INTEGER PRIMARY KEY, workspace_id TEXT NOT NULL, actor_id TEXT, actor_name TEXT NOT NULL, action TEXT NOT NULL,
          target TEXT NOT NULL, detail TEXT NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS app_audit_workspace ON app_audit_log(workspace_id,id);
        CREATE TABLE IF NOT EXISTS app_usage(
          workspace_id TEXT NOT NULL, thread_id TEXT NOT NULL, model TEXT NOT NULL, input INTEGER NOT NULL,
          output INTEGER NOT NULL, cached INTEGER NOT NULL, cost REAL NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_receipts(
          workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, operation TEXT NOT NULL, command_id TEXT NOT NULL,
          fingerprint TEXT NOT NULL, result_id TEXT NOT NULL, PRIMARY KEY(workspace_id,user_id,operation,command_id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS app_events(
          workspace_id TEXT NOT NULL, project_id TEXT NOT NULL, event_id TEXT PRIMARY KEY, kind TEXT NOT NULL,
          routing TEXT NOT NULL, operation TEXT NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        """;
}

internal sealed record LiveThread(WorkspaceId Workspace, ProjectId Project, string Slug, ThreadId Id, string Title,
    ThreadKind Kind, ThreadStatus Status, string? Holder, string? Repo, string Accent, ThreadVisibility Visibility);

internal static class LiveColumns
{
    internal static string? Optional(this SqliteDataReader reader, int index) => reader.IsDBNull(index) ? null : reader.GetString(index);
    internal static DateTimeOffset Date(this SqliteDataReader reader, int index) => DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(index));
}

internal sealed class LiveCommandException(string code, int status = 400) : Exception(code)
{
    internal int Status { get; } = status;
}
