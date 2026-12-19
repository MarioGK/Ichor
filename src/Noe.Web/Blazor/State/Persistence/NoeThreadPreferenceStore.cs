using System.Collections.Concurrent;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.State.Persistence;

/// <summary>
/// Owner of a set of personal thread preferences: one viewer, in one workspace, for one project. Built only from the
/// authenticated <see cref="ViewerContext"/>, never from request input, so one viewer can neither read nor change
/// another viewer's preferences.
/// </summary>
public readonly record struct NoeThreadPreferenceScope(string WorkspaceId, string UserId, string ProjectId)
{
    public static NoeThreadPreferenceScope For(ViewerContext viewer, ProjectId projectId)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        return new(viewer.WorkspaceId.Value, viewer.UserId.Value, projectId.Value);
    }
}

/// <summary>
/// One viewer's personal view of a thread. These are sidebar preferences only: archiving or snoozing here hides the
/// row for this viewer and never changes the thread's lifecycle, status or title for anyone else.
/// </summary>
public sealed record NoeThreadPreference(
    string ThreadId,
    DateTimeOffset? PinnedAt = null,
    bool MarkedUnread = false,
    DateTimeOffset? SeenAt = null,
    DateTimeOffset? ArchivedAt = null,
    DateTimeOffset? SnoozedUntil = null,
    string? Alias = null)
{
    public const int MaxAliasChars = 120;

    public bool IsPinned => PinnedAt is not null;

    public bool IsArchived => ArchivedAt is not null;

    public bool IsSnoozed(DateTimeOffset now) => SnoozedUntil is { } until && until > now;

    /// <summary>True when nothing is stored, so the row can be deleted.</summary>
    public bool IsDefault =>
        PinnedAt is null && !MarkedUnread && SeenAt is null && ArchivedAt is null && SnoozedUntil is null && Alias is null;

    /// <summary>Trims a personal title and refuses empty, over-long or credential-looking values (returns null).</summary>
    public static string? NormalizeAlias(string? alias)
    {
        var trimmed = alias?.ReplaceLineEndings(" ").Trim();
        if (string.IsNullOrEmpty(trimmed) || NoeUiSecretFilter.ContainsSecret(trimmed))
            return null;
        if (trimmed.Any(char.IsControl))
            trimmed = new string(trimmed.Where(c => !char.IsControl(c)).ToArray()).Trim();
        return trimmed.Length == 0 ? null : trimmed.Length > MaxAliasChars ? trimmed[..MaxAliasChars].TrimEnd() : trimmed;
    }
}

/// <summary>Personal thread preferences per (workspace, viewer, project). Implementations must be thread-safe.</summary>
public interface INoeThreadPreferenceStore
{
    IReadOnlyDictionary<string, NoeThreadPreference> Load(NoeThreadPreferenceScope scope);

    /// <summary>Upserts <paramref name="preference"/>; a default preference deletes the row.</summary>
    void Save(NoeThreadPreferenceScope scope, NoeThreadPreference preference);
}

/// <summary>Process-lifetime fallback used when no data directory is configured.</summary>
public sealed class InMemoryNoeThreadPreferenceStore : INoeThreadPreferenceStore
{
    private const int MaxRows = 16_384;
    private readonly ConcurrentDictionary<(NoeThreadPreferenceScope Scope, string ThreadId), NoeThreadPreference> _rows = new();

    public IReadOnlyDictionary<string, NoeThreadPreference> Load(NoeThreadPreferenceScope scope) =>
        _rows.Where(r => r.Key.Scope == scope).ToDictionary(r => r.Key.ThreadId, r => r.Value, StringComparer.Ordinal);

    public void Save(NoeThreadPreferenceScope scope, NoeThreadPreference preference)
    {
        ArgumentNullException.ThrowIfNull(preference);
        var key = (scope, preference.ThreadId);
        if (preference.IsDefault)
        {
            _rows.TryRemove(key, out _);
            return;
        }

        if (_rows.Count >= MaxRows && !_rows.ContainsKey(key))
            return;
        _rows[key] = preference;
    }
}

/// <summary>SQLite-backed preferences in their own database file, apart from the workspace and UI-state schemas.</summary>
public sealed class SqliteNoeThreadPreferenceStore : INoeThreadPreferenceStore
{
    /// <summary>Rows returned for one scope; far above any real sidebar.</summary>
    public const int MaxRowsPerScope = 5_000;

    private const string SchemaSql = """
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS thread_prefs(
            workspace_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            project_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            pinned_at_ms INTEGER NULL,
            marked_unread INTEGER NOT NULL DEFAULT 0,
            seen_at_ms INTEGER NULL,
            archived_at_ms INTEGER NULL,
            snoozed_until_ms INTEGER NULL,
            alias TEXT NULL,
            updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY(workspace_id, user_id, project_id, thread_id)
        ) WITHOUT ROWID;
        PRAGMA user_version=1;
        """;

    private readonly string _connection;
    private readonly TimeProvider _clock;

    public SqliteNoeThreadPreferenceStore(string databasePath, TimeProvider? clock = null)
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

    public IReadOnlyDictionary<string, NoeThreadPreference> Load(NoeThreadPreferenceScope scope)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            SELECT thread_id, pinned_at_ms, marked_unread, seen_at_ms, archived_at_ms, snoozed_until_ms, alias
            FROM thread_prefs WHERE workspace_id=$w AND user_id=$u AND project_id=$p
            ORDER BY updated_at_ms DESC LIMIT $limit
            """;
        Bind(cmd, scope);
        cmd.Parameters.AddWithValue("$limit", MaxRowsPerScope);
        var result = new Dictionary<string, NoeThreadPreference>(StringComparer.Ordinal);
        using var reader = cmd.ExecuteReader();
        while (reader.Read())
        {
            var id = reader.GetString(0);
            result[id] = new NoeThreadPreference(
                id,
                Time(reader, 1),
                !reader.IsDBNull(2) && reader.GetInt64(2) != 0,
                Time(reader, 3),
                Time(reader, 4),
                Time(reader, 5),
                reader.IsDBNull(6) ? null : reader.GetString(6));
        }

        return result;
    }

    public void Save(NoeThreadPreferenceScope scope, NoeThreadPreference preference)
    {
        ArgumentNullException.ThrowIfNull(preference);
        ArgumentException.ThrowIfNullOrWhiteSpace(preference.ThreadId);
        using var db = Open();
        using var cmd = db.CreateCommand();
        Bind(cmd, scope);
        cmd.Parameters.AddWithValue("$t", preference.ThreadId);
        if (preference.IsDefault)
        {
            cmd.CommandText = "DELETE FROM thread_prefs WHERE workspace_id=$w AND user_id=$u AND project_id=$p AND thread_id=$t";
            cmd.ExecuteNonQuery();
            return;
        }

        cmd.CommandText = """
            INSERT INTO thread_prefs(workspace_id,user_id,project_id,thread_id,pinned_at_ms,marked_unread,seen_at_ms,
                                     archived_at_ms,snoozed_until_ms,alias,updated_at_ms)
            VALUES($w,$u,$p,$t,$pin,$unread,$seen,$arch,$snooze,$alias,$now)
            ON CONFLICT(workspace_id,user_id,project_id,thread_id) DO UPDATE SET
                pinned_at_ms=excluded.pinned_at_ms, marked_unread=excluded.marked_unread, seen_at_ms=excluded.seen_at_ms,
                archived_at_ms=excluded.archived_at_ms, snoozed_until_ms=excluded.snoozed_until_ms, alias=excluded.alias,
                updated_at_ms=excluded.updated_at_ms
            """;
        cmd.Parameters.AddWithValue("$pin", Ms(preference.PinnedAt));
        cmd.Parameters.AddWithValue("$unread", preference.MarkedUnread ? 1 : 0);
        cmd.Parameters.AddWithValue("$seen", Ms(preference.SeenAt));
        cmd.Parameters.AddWithValue("$arch", Ms(preference.ArchivedAt));
        cmd.Parameters.AddWithValue("$snooze", Ms(preference.SnoozedUntil));
        cmd.Parameters.AddWithValue("$alias", (object?)NoeThreadPreference.NormalizeAlias(preference.Alias) ?? DBNull.Value);
        cmd.Parameters.AddWithValue("$now", _clock.GetUtcNow().ToUnixTimeMilliseconds());
        cmd.ExecuteNonQuery();
    }

    private static object Ms(DateTimeOffset? value) => value is { } v ? v.ToUnixTimeMilliseconds() : DBNull.Value;

    private static DateTimeOffset? Time(SqliteDataReader reader, int ordinal) =>
        reader.IsDBNull(ordinal) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(ordinal));

    private static void Bind(SqliteCommand cmd, NoeThreadPreferenceScope scope)
    {
        cmd.Parameters.AddWithValue("$w", scope.WorkspaceId);
        cmd.Parameters.AddWithValue("$u", scope.UserId);
        cmd.Parameters.AddWithValue("$p", scope.ProjectId);
    }
}

/// <summary>Chooses the preference store: next to a configured UI-state path, in the live data directory, or memory.</summary>
internal static class NoeThreadPreferenceStoreFactory
{
    public const string FileName = "thread-prefs.db";

    public static INoeThreadPreferenceStore Create(IServiceProvider services)
    {
        var options = services.GetService<IOptions<NoeUiStateOptions>>()?.Value ?? new NoeUiStateOptions();
        var logger = services.GetService<ILoggerFactory>()?.CreateLogger(typeof(NoeThreadPreferenceStoreFactory).FullName!);
        string? path = null;
        if (options.Enabled)
        {
            if (!string.IsNullOrWhiteSpace(options.DatabasePath))
            {
                path = Path.Combine(Path.GetDirectoryName(Path.GetFullPath(options.DatabasePath)) ?? ".", FileName);
            }
            else
            {
                try
                {
                    if (services.GetService<SqliteLiveWorkspaceStore>() is { } live)
                        path = Path.Combine(live.DataDirectory, FileName);
                }
                catch (Exception ex) when (ex is InvalidOperationException or IOException or UnauthorizedAccessException or SqliteException)
                {
                    logger?.LogDebug(ex, "Live workspace store unavailable; thread preferences stay in memory.");
                }
            }
        }

        if (!string.IsNullOrWhiteSpace(path))
        {
            try
            {
                return new SqliteNoeThreadPreferenceStore(path, services.GetService<TimeProvider>());
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or SqliteException or ArgumentException)
            {
                logger?.LogWarning(ex, "Thread preference database {Path} is unavailable; falling back to memory.", path);
            }
        }

        return new InMemoryNoeThreadPreferenceStore();
    }
}
