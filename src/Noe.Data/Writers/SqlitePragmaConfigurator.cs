using Microsoft.Data.Sqlite;

namespace Noe.Data.Writers;

public sealed class SqlitePragmaConfigurator
{
    private const string ReaderQueryOnlySql = "PRAGMA query_only=ON;";

    private readonly string _readerSql;
    private readonly string _writerMainSql;
    private readonly string _writerStreamSql;
    private readonly string _writerMainMigrationSql;
    private readonly string _writerStreamMigrationSql;

    public SqlitePragmaConfigurator(SqliteWriterOptions? options = null)
    {
        var validated = options ?? new();
        validated.Validate();

        long cacheKb = validated.CacheSizeMb * 1024L;
        long mmapBytes = validated.MmapSizeMb * 1048576L;
        long journalLimitBytes = validated.JournalSizeLimitMb * 1048576L;

        string commonMemory = $"""
            PRAGMA busy_timeout=5000;
            PRAGMA foreign_keys=ON;
            PRAGMA temp_store=MEMORY;
            PRAGMA cache_size=-{cacheKb};
            PRAGMA mmap_size={mmapBytes};
            """;
        string commonFile = $"""
            PRAGMA busy_timeout=5000;
            PRAGMA foreign_keys=ON;
            PRAGMA temp_store=FILE;
            PRAGMA cache_size=-{cacheKb};
            PRAGMA mmap_size={mmapBytes};
            """;

        _readerSql = $"{commonMemory}\n{ReaderQueryOnlySql}";
        _writerMainSql = BuildWriterSql(commonMemory, stream: false, journalLimitBytes);
        _writerStreamSql = BuildWriterSql(commonMemory, stream: true, journalLimitBytes);
        _writerMainMigrationSql = BuildWriterSql(commonFile, stream: false, journalLimitBytes);
        _writerStreamMigrationSql = BuildWriterSql(commonFile, stream: true, journalLimitBytes);
    }

    private static string BuildWriterSql(string common, bool stream, long journalLimitBytes) => $"""
        {common}
        PRAGMA synchronous={(stream ? "NORMAL" : "FULL")};
        PRAGMA checkpoint_fullfsync=ON;
        PRAGMA journal_size_limit={journalLimitBytes};
        PRAGMA optimize=0x10002;
        """;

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
        // Bound the provider's own retry loop as well as SQLite's busy handler.
        connection.DefaultTimeout = 5;
        string sql = (stream, migration) switch
        {
            (false, false) => _writerMainSql,
            (true, false) => _writerStreamSql,
            (false, true) => _writerMainMigrationSql,
            (true, true) => _writerStreamMigrationSql,
        };
        Execute(connection, sql);
    }

    public void ConfigureReader(SqliteConnection connection)
    {
        connection.DefaultTimeout = 5;
        Execute(connection, _readerSql);
    }

    internal static void EnsureReaderQueryOnly(SqliteConnection connection, SQLitePCL.sqlite3 handle)
    {
        connection.DefaultTimeout = 5;
        int rc = SQLitePCL.raw.sqlite3_exec(handle, ReaderQueryOnlySql);
        if (rc != SQLitePCL.raw.SQLITE_OK)
            SqliteException.ThrowExceptionForRC(rc, handle);
    }

    public static void Optimize(SqliteConnection connection) => Execute(connection, "PRAGMA optimize;");

    private static void Execute(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }
}
