using Microsoft.Data.Sqlite;

namespace Noe.Data.Writers;

public sealed class SqlitePragmaConfigurator
{
    private readonly SqliteWriterOptions _options;

    public SqlitePragmaConfigurator(SqliteWriterOptions? options = null)
    {
        _options = options ?? new();
        _options.Validate();
    }

    /// <summary>Run before migrations. Never rebuild a populated database on startup.</summary>
    public static void InitializeDatabase(SqliteConnection connection)
    {
        if (!HasSchema(connection))
            Execute(connection, "PRAGMA page_size=4096; PRAGMA auto_vacuum=INCREMENTAL;");
        else if (AutoVacuumMode(connection) == 1) // FULL already has the required pointer map.
            Execute(connection, "PRAGMA auto_vacuum=INCREMENTAL;");

        using var command = connection.CreateCommand();
        command.CommandText = "PRAGMA journal_mode=WAL;";
        if (command.ExecuteScalar() is not "wal")
            throw new InvalidOperationException($"Could not enable WAL for '{connection.DataSource}'.");
    }

    /// <summary>For an existing NONE database, schedule PRAGMA auto_vacuum=INCREMENTAL followed by VACUUM.</summary>
    public static bool NeedsVacuumForIncremental(SqliteConnection connection) =>
        AutoVacuumMode(connection) == 0 && HasSchema(connection);

    private static bool HasSchema(SqliteConnection connection)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT EXISTS(SELECT 1 FROM sqlite_schema);";
        return command.ExecuteScalar() is 1L;
    }

    private static long AutoVacuumMode(SqliteConnection connection)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "PRAGMA auto_vacuum;";
        return (long)command.ExecuteScalar()!;
    }

    public void ConfigureWriter(SqliteConnection connection, bool stream = false, bool migration = false)
    {
        ConfigureCommon(connection, migration);
        Execute(connection, $"""
            PRAGMA synchronous={(stream ? "NORMAL" : "FULL")};
            PRAGMA checkpoint_fullfsync=ON;
            PRAGMA journal_size_limit={_options.JournalSizeLimitMb * 1048576L};
            PRAGMA optimize=0x10002;
            """);
    }

    public void ConfigureReader(SqliteConnection connection)
    {
        ConfigureCommon(connection, migration: false);
        Execute(connection, "PRAGMA query_only=ON;");
    }

    private void ConfigureCommon(SqliteConnection connection, bool migration)
    {
        // Bound the provider's own retry loop as well as SQLite's busy handler.
        connection.DefaultTimeout = 5;
        Execute(connection, $"""
            PRAGMA busy_timeout=5000;
            PRAGMA foreign_keys=ON;
            PRAGMA temp_store={(migration ? "FILE" : "MEMORY")};
            PRAGMA cache_size=-{_options.CacheSizeMb * 1024L};
            PRAGMA mmap_size={_options.MmapSizeMb * 1048576L};
            """);
    }

    public static void Optimize(SqliteConnection connection) => Execute(connection, "PRAGMA optimize;");

    private static void Execute(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }
}
