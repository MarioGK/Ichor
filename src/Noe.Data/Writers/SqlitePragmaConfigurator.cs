using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;

namespace Noe.Data.Writers;

public sealed class SqlitePragmaConfigurator
{
    private const string ReaderQueryOnlySql = "PRAGMA query_only=ON;";

    private sealed class ReaderHandleState
    {
        public volatile string? AppliedSql;
        public volatile bool Configuring;
        public volatile bool Dirty;
        public volatile bool AuthorizerInstalled;
    }

    // Track configured native sqlite3 handles by object identity so closed/reopened handles
    // always receive full reader PRAGMA configuration without leaking pooled handle references.
    private static readonly ConditionalWeakTable<SQLitePCL.sqlite3, object> ConfiguredReaderHandles = new();

    // Detects any PRAGMA execution outside ConfigureReader so pooled leases that mutate PRAGMAs
    // still get restored on the next checkout, while normal read queries stay zero-overhead.
    private static readonly SQLitePCL.delegate_authorizer ReaderPragmaAuthorizer =
        static (userData, actionCode, _, _, _, _) =>
        {
            if (actionCode == SQLitePCL.raw.SQLITE_PRAGMA &&
                userData is ReaderHandleState state &&
                !state.Configuring)
            {
                state.Dirty = true;
            }

            return SQLitePCL.raw.SQLITE_OK;
        };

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
        if (connection.Handle is { IsInvalid: false, IsClosed: false } handle &&
            ConfiguredReaderHandles.TryGetValue(handle, out var cached) &&
            cached is ReaderHandleState state)
        {
            state.Dirty = true;
        }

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
        ArgumentNullException.ThrowIfNull(connection);
        if (connection.Handle is { IsInvalid: false, IsClosed: false } handle)
        {
            ConfigureReader(connection, handle);
            return;
        }

        if (connection.DefaultTimeout != 5)
            connection.DefaultTimeout = 5;
        Execute(connection, _readerSql);
    }

    internal void ConfigureReader(SqliteConnection connection, SQLitePCL.sqlite3 handle)
    {
        if (connection.DefaultTimeout != 5)
            connection.DefaultTimeout = 5;

        ReaderHandleState? state = null;
        if (ConfiguredReaderHandles.TryGetValue(handle, out var cached) && cached is ReaderHandleState existing)
        {
            if (existing.AuthorizerInstalled &&
                !existing.Dirty &&
                string.Equals(existing.AppliedSql, _readerSql, StringComparison.Ordinal))
            {
                return;
            }

            state = existing;
        }

        if (state is null)
        {
            state = new ReaderHandleState();
            ConfiguredReaderHandles.AddOrUpdate(handle, state);
        }

        state.Configuring = true;
        try
        {
            int rc = SQLitePCL.raw.sqlite3_exec(handle, _readerSql);
            if (rc != SQLitePCL.raw.SQLITE_OK)
                SqliteException.ThrowExceptionForRC(rc, handle);

            if (!state.AuthorizerInstalled)
            {
                int authRc = SQLitePCL.raw.sqlite3_set_authorizer(handle, ReaderPragmaAuthorizer, state);
                if (authRc == SQLitePCL.raw.SQLITE_OK)
                    state.AuthorizerInstalled = true;
            }

            state.AppliedSql = _readerSql;
            state.Dirty = false;
        }
        catch
        {
            state.Dirty = true;
            throw;
        }
        finally
        {
            state.Configuring = false;
        }
    }

    public static void Optimize(SqliteConnection connection) => Execute(connection, "PRAGMA optimize;");

    private static void Execute(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }
}
