using System.Collections.Concurrent;
using System.Text.Json.Serialization;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State.Persistence;

/// <summary>Durable UI-state settings for the Blazor circuit (drafts, pane, transcript cache).</summary>
public sealed class NoeUiStateOptions
{
    /// <summary>Turns UI-state persistence off entirely (no store is used).</summary>
    public bool Enabled { get; set; } = true;

    /// <summary>
    /// SQLite file for UI state. When empty, <c>ui-state.db</c> next to the live workspace database is used, and
    /// without a live store the state is kept in memory for the life of the process.
    /// </summary>
    public string? DatabasePath { get; set; }

    /// <summary>Coalescing window for writes: changes inside it are written once.</summary>
    public TimeSpan WriteDelay { get; set; } = TimeSpan.FromMilliseconds(750);

    /// <summary>Most recent completed messages cached per project for instant hydration.</summary>
    public int TranscriptEntries { get; set; } = 60;

    /// <summary>Rows not touched for this long are pruned when the store opens.</summary>
    public TimeSpan Retention { get; set; } = TimeSpan.FromDays(30);
}

/// <summary>
/// One stored UI-state row. Every row is owned by exactly one (workspace, user) pair; <see cref="Scope"/> is
/// <c>workspace</c> or <c>project:{projectId}</c>.
/// </summary>
public readonly record struct NoeUiStateKey(string WorkspaceId, string UserId, string Scope)
{
    public const string WorkspaceScope = "workspace";

    public static NoeUiStateKey ForProject(string workspaceId, string userId, string projectId) =>
        new(workspaceId, userId, "project:" + projectId);

    public static NoeUiStateKey ForWorkspace(string workspaceId, string userId) =>
        new(workspaceId, userId, WorkspaceScope);
}

/// <summary>Key/value persistence for per-user UI state. Implementations must be thread-safe.</summary>
public interface INoeUiStateStore
{
    string? Load(NoeUiStateKey key);

    void Save(NoeUiStateKey key, string payloadJson);

    void Delete(NoeUiStateKey key);
}

/// <summary>Process-lifetime fallback: survives circuit loss and refresh, not a server restart.</summary>
public sealed class InMemoryNoeUiStateStore : INoeUiStateStore
{
    private const int MaxRows = 4096;
    private readonly ConcurrentDictionary<NoeUiStateKey, string> _rows = new();

    public int Count => _rows.Count;

    public string? Load(NoeUiStateKey key) => _rows.TryGetValue(key, out var value) ? value : null;

    public void Save(NoeUiStateKey key, string payloadJson)
    {
        if (_rows.Count >= MaxRows && !_rows.ContainsKey(key))
            return;
        _rows[key] = payloadJson;
    }

    public void Delete(NoeUiStateKey key) => _rows.TryRemove(key, out _);
}

/// <summary>SQLite-backed UI state in its own database file so it never contends with the workspace schema.</summary>
public sealed class SqliteNoeUiStateStore : INoeUiStateStore
{
    /// <summary>Rows above this size are refused; the UI then simply restores less.</summary>
    public const int MaxPayloadChars = 512 * 1024;

    private const string SchemaSql = """
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS ui_state(
            workspace_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            scope TEXT NOT NULL,
            payload TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY(workspace_id, user_id, scope)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ui_state_age ON ui_state(updated_at_ms);
        PRAGMA user_version=1;
        """;

    private readonly string _connection;
    private readonly TimeProvider _clock;

    public SqliteNoeUiStateStore(string databasePath, TimeProvider? clock = null, TimeSpan? retention = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(databasePath);
        _clock = clock ?? TimeProvider.System;
        DatabasePath = Path.GetFullPath(databasePath);
        Directory.CreateDirectory(Path.GetDirectoryName(DatabasePath)!);
        _connection = new SqliteConnectionStringBuilder
        {
            DataSource = DatabasePath,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = true,
            DefaultTimeout = 5
        }.ToString();

        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = SchemaSql;
        cmd.ExecuteNonQuery();
        if (retention is { } keep && keep > TimeSpan.Zero)
        {
            cmd.CommandText = "DELETE FROM ui_state WHERE updated_at_ms < $cutoff";
            cmd.Parameters.AddWithValue("$cutoff", (_clock.GetUtcNow() - keep).ToUnixTimeMilliseconds());
            cmd.ExecuteNonQuery();
        }
    }

    public string DatabasePath { get; }

    private SqliteConnection Open()
    {
        var db = new SqliteConnection(_connection);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;";
        cmd.ExecuteNonQuery();
        return db;
    }

    public string? Load(NoeUiStateKey key)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT payload FROM ui_state WHERE workspace_id=$w AND user_id=$u AND scope=$s";
        Bind(cmd, key);
        return cmd.ExecuteScalar() as string;
    }

    public void Save(NoeUiStateKey key, string payloadJson)
    {
        ArgumentNullException.ThrowIfNull(payloadJson);
        if (payloadJson.Length > MaxPayloadChars)
            return;

        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            INSERT INTO ui_state(workspace_id,user_id,scope,payload,updated_at_ms) VALUES($w,$u,$s,$p,$t)
            ON CONFLICT(workspace_id,user_id,scope) DO UPDATE SET payload=excluded.payload, updated_at_ms=excluded.updated_at_ms
            """;
        Bind(cmd, key);
        cmd.Parameters.AddWithValue("$p", payloadJson);
        cmd.Parameters.AddWithValue("$t", _clock.GetUtcNow().ToUnixTimeMilliseconds());
        cmd.ExecuteNonQuery();
    }

    public void Delete(NoeUiStateKey key)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "DELETE FROM ui_state WHERE workspace_id=$w AND user_id=$u AND scope=$s";
        Bind(cmd, key);
        cmd.ExecuteNonQuery();
    }

    private static void Bind(SqliteCommand cmd, NoeUiStateKey key)
    {
        cmd.Parameters.AddWithValue("$w", key.WorkspaceId);
        cmd.Parameters.AddWithValue("$u", key.UserId);
        cmd.Parameters.AddWithValue("$s", key.Scope);
    }
}

/// <summary>Chooses the UI-state store: configured SQLite path, the live data directory, or memory.</summary>
internal static class NoeUiStateStoreFactory
{
    public const string FileName = "ui-state.db";

    public static INoeUiStateStore Create(IServiceProvider services)
    {
        var options = services.GetService<IOptions<NoeUiStateOptions>>()?.Value ?? new NoeUiStateOptions();
        var logger = services.GetService<ILoggerFactory>()?.CreateLogger(typeof(NoeUiStateStoreFactory).FullName!);
        var path = options.DatabasePath;
        if (string.IsNullOrWhiteSpace(path))
        {
            try
            {
                if (services.GetService<SqliteLiveWorkspaceStore>() is { } live)
                    path = Path.Combine(live.DataDirectory, FileName);
            }
            catch (Exception ex) when (ex is InvalidOperationException or IOException or UnauthorizedAccessException or SqliteException)
            {
                logger?.LogDebug(ex, "Live workspace store unavailable; UI state stays in memory.");
            }
        }

        if (!string.IsNullOrWhiteSpace(path))
        {
            try
            {
                return new SqliteNoeUiStateStore(path, services.GetService<TimeProvider>(), options.Retention);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or SqliteException or ArgumentException)
            {
                logger?.LogWarning(ex, "UI state database {Path} is unavailable; falling back to memory.", path);
            }
        }

        return new InMemoryNoeUiStateStore();
    }
}

// ---------------------------------------------------------------------- payloads

/// <summary>Per (workspace, user, project) state. Never carries editor contents, attachments or audio.</summary>
internal sealed record NoeUiProjectState(
    string? Draft = null,
    bool PaneOpen = false,
    string? PaneTab = null,
    IReadOnlyList<NoeUiCachedEntry>? Transcript = null,
    int V = 1);

internal sealed record NoeUiCachedEntry(
    string Id,
    DateTimeOffset At,
    string Role,
    string Label,
    string Md,
    bool Aside = false,
    string? Voice = null);

/// <summary>Per (workspace, user) state.</summary>
internal sealed record NoeUiWorkspaceState(string? LastProjectSlug = null, int V = 1);

[JsonSourceGenerationOptions(DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(NoeUiProjectState))]
[JsonSerializable(typeof(NoeUiWorkspaceState))]
internal sealed partial class NoeUiStateJson : JsonSerializerContext;
