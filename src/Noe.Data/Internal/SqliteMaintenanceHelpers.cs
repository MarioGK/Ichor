using System.Data;
using Microsoft.Data.Sqlite;

namespace Noe.Data.Internal;

/// <summary>
/// Shared SQLite maintenance primitives used across initialization, backup, restore, and restore drills:
/// unpooled connections, verified online backups in rollback-journal mode, integrity checks, and parameterized
/// schema inspection.
/// </summary>
internal static class SqliteMaintenanceHelpers
{
    public const int DefaultTimeoutSeconds = 5;

    public static string BuildUnpooledConnectionString(
        string dbPath,
        SqliteOpenMode mode,
        int defaultTimeoutSeconds = DefaultTimeoutSeconds) =>
        new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Mode = mode,
            // Unpooled: the file handle closes with the connection, so backups, renames and the writer see a quiet file.
            Pooling = false,
            DefaultTimeout = defaultTimeoutSeconds,
        }.ToString();

    public static SqliteConnection OpenUnpooled(
        string dbPath,
        SqliteOpenMode mode,
        int defaultTimeoutSeconds = DefaultTimeoutSeconds)
    {
        var connection = new SqliteConnection(BuildUnpooledConnectionString(dbPath, mode, defaultTimeoutSeconds));
        try
        {
            connection.Open();
            return connection;
        }
        catch
        {
            connection.Dispose();
            throw;
        }
    }

    public static async ValueTask<SqliteConnection> OpenUnpooledAsync(
        string dbPath,
        SqliteOpenMode mode,
        CancellationToken ct = default,
        int defaultTimeoutSeconds = DefaultTimeoutSeconds)
    {
        var connection = new SqliteConnection(BuildUnpooledConnectionString(dbPath, mode, defaultTimeoutSeconds));
        try
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
            return connection;
        }
        catch
        {
            await connection.DisposeAsync().ConfigureAwait(false);
            throw;
        }
    }

    /// <summary>
    /// Copies <paramref name="sourceConnection"/> into a fresh unpooled database at <paramref name="destinationDbPath"/>
    /// via SQLite's online backup API, then switches the copy to rollback-journal mode (<c>PRAGMA journal_mode=DELETE</c>)
    /// and verifies the returned journal mode so the backup stays one self-contained file.
    /// </summary>
    public static void BackupOnlineToFile(
        SqliteConnection sourceConnection,
        string destinationDbPath,
        string? failureContextPath = null)
    {
        ArgumentNullException.ThrowIfNull(sourceConnection);
        ArgumentException.ThrowIfNullOrWhiteSpace(destinationDbPath);
        if (sourceConnection.State != ConnectionState.Open)
            throw new InvalidOperationException("The source connection must be open.");

        using var destination = OpenUnpooled(destinationDbPath, SqliteOpenMode.ReadWriteCreate);
        sourceConnection.BackupDatabase(destination);

        // The copy inherits WAL mode from the source. Switch it to a rollback journal so the backup stays one
        // self-contained file that can be opened read-only without creating -wal/-shm files next to it.
        using var command = destination.CreateCommand();
        command.CommandText = "PRAGMA journal_mode=DELETE;";
        if (command.ExecuteScalar() is not string mode || !string.Equals(mode, "delete", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException(
                $"Could not take backup '{failureContextPath ?? destinationDbPath}' out of WAL mode.");
        }
    }

    /// <summary>Runs <c>PRAGMA quick_check</c> or <c>PRAGMA integrity_check</c> synchronously on a read-only unpooled connection.</summary>
    public static List<string> RunIntegrityCheckMessages(string dbPath, bool quick = false)
    {
        using var connection = OpenUnpooled(dbPath, SqliteOpenMode.ReadOnly);
        using var command = connection.CreateCommand();
        command.CommandText = quick ? "PRAGMA quick_check;" : "PRAGMA integrity_check;";

        var rows = new List<string>();
        using var reader = command.ExecuteReader();
        while (reader.Read())
            rows.Add(reader.GetString(0));
        return rows;
    }

    /// <summary>Runs <c>PRAGMA quick_check</c> or <c>PRAGMA integrity_check</c> asynchronously on a read-only unpooled connection.</summary>
    public static async Task<List<string>> RunIntegrityCheckMessagesAsync(
        string dbPath,
        bool quick = false,
        CancellationToken ct = default)
    {
        await using var connection = await OpenUnpooledAsync(dbPath, SqliteOpenMode.ReadOnly, ct).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = quick ? "PRAGMA quick_check;" : "PRAGMA integrity_check;";

        var rows = new List<string>();
        await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
            rows.Add(reader.GetString(0));
        return rows;
    }

    /// <summary>Formats <c>PRAGMA integrity_check</c> output into <c>"ok"</c> or a semicolon-joined error summary.</summary>
    public static string RunIntegrityCheckSummary(string dbPath, bool quick = false)
    {
        var rows = RunIntegrityCheckMessages(dbPath, quick);
        if (rows.Count == 1 && string.Equals(rows[0], "ok", StringComparison.OrdinalIgnoreCase))
            return "ok";

        return rows.Count == 0 ? "empty integrity_check result" : string.Join("; ", rows);
    }

    public static bool TableExists(SqliteConnection connection, string tableName, SqliteTransaction? transaction = null)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = $name);";
        command.Parameters.AddWithValue("$name", tableName);
        return command.ExecuteScalar() is 1L;
    }

    public static async Task<bool> TableExistsAsync(
        SqliteConnection connection,
        string tableName,
        CancellationToken ct = default,
        SqliteTransaction? transaction = null)
    {
        await using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = $name);";
        command.Parameters.AddWithValue("$name", tableName);
        return await command.ExecuteScalarAsync(ct).ConfigureAwait(false) is 1L;
    }

    public static HashSet<string> GetTableColumns(
        SqliteConnection connection,
        string tableName,
        SqliteTransaction? transaction = null)
    {
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT name FROM pragma_table_info($table);";
        command.Parameters.AddWithValue("$table", tableName);
        using var reader = command.ExecuteReader();
        while (reader.Read())
            columns.Add(reader.GetString(0));
        return columns;
    }

    public static async Task<HashSet<string>> GetTableColumnsAsync(
        SqliteConnection connection,
        string tableName,
        CancellationToken ct = default,
        SqliteTransaction? transaction = null)
    {
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "SELECT name FROM pragma_table_info($table);";
        command.Parameters.AddWithValue("$table", tableName);
        await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
            columns.Add(reader.GetString(0));
        return columns;
    }
}
