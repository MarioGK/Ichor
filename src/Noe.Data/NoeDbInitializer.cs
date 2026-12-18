using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Data.Writers;

namespace Noe.Data;

/// <summary>Outcome of <see cref="NoeDbInitializer.InitializeAsync"/>.</summary>
/// <param name="DatabasePath">Full path of <c>noe.db</c>.</param>
/// <param name="Created">The database had no schema before this call, so the creation-time PRAGMAs were applied.</param>
/// <param name="SchemaVersionBefore"><c>PRAGMA user_version</c> before migrating (0 for a new database).</param>
/// <param name="SchemaVersionAfter"><c>PRAGMA user_version</c> after migrating.</param>
/// <param name="AppliedMigrations">Migrations applied by this call, oldest first. Empty when the schema was current.</param>
/// <param name="BackupPath">Pre-migration backup written by this call, if any.</param>
/// <param name="PrunedBackups">
/// Files this call deleted from the backup directory: older pre-migration backups beyond the newest
/// <see cref="NoeDbInitializer.BackupsToKeep"/>, plus leftovers of interrupted backups (<c>.partial</c> files, their
/// SQLite sidecars, and sidecars whose backup no longer exists).
/// </param>
/// <param name="NeedsIncrementalVacuum">
/// The database predates <c>auto_vacuum=INCREMENTAL</c> and needs a one-time <c>VACUUM</c> (never run at startup).
/// </param>
public sealed record NoeDbInitializationResult(
    string DatabasePath,
    bool Created,
    long SchemaVersionBefore,
    long SchemaVersionAfter,
    IReadOnlyList<string> AppliedMigrations,
    string? BackupPath,
    IReadOnlyList<string> PrunedBackups,
    bool NeedsIncrementalVacuum);

/// <summary>Outcome of <see cref="NoeDbInitializer.CheckIntegrityAsync"/>: <c>IsOk</c> when SQLite answered exactly <c>ok</c>.</summary>
public sealed record NoeIntegrityCheckResult(bool IsOk, IReadOnlyList<string> Messages);

/// <summary>
/// Opens <c>noe.db</c> safely before anything else touches it (Plan §5.2, Astra M01/M02):
/// <list type="number">
/// <item><description>refuses a database written by a newer Noe (<see cref="NoeNewerSchemaException"/>) without modifying it;</description></item>
/// <item><description>applies the creation-time PRAGMAs (<c>page_size=4096</c>, <c>auto_vacuum=INCREMENTAL</c>, <c>journal_mode=WAL</c>) before any table exists;</description></item>
/// <item><description>backs up an existing database with <see cref="SqliteConnection.BackupDatabase(SqliteConnection)"/> before migrating it and keeps the newest 3 backups;</description></item>
/// <item><description>migrates with <c>temp_store=FILE</c>, then runs <c>PRAGMA optimize</c> and restores <c>temp_store=MEMORY</c>.</description></item>
/// </list>
/// </summary>
/// <remarks>
/// Run it once at startup, before the D04 writer actors open the database: it holds the same <c>noe.db.lock</c> file
/// lock while it works, so a second Noe process (or a writer already running) makes it fail instead of racing a migration.
/// </remarks>
public sealed partial class NoeDbInitializer
{
    /// <summary>Pre-migration backups kept in the backup directory (§5.2).</summary>
    public const int BackupsToKeep = 3;

    private const string BackupTimestampFormat = "yyyyMMdd'T'HHmmssfff'Z'";

    private readonly SqlitePragmaConfigurator _pragmas;
    private readonly TimeProvider _timeProvider;
    private readonly ILogger _logger;

    public NoeDbInitializer(SqliteWriterOptions? options = null, TimeProvider? timeProvider = null, ILogger<NoeDbInitializer>? logger = null)
    {
        _pragmas = new SqlitePragmaConfigurator(options);
        _timeProvider = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
    }

    /// <summary>File name of a pre-migration backup: <c>noe-v&lt;from&gt;-&lt;yyyyMMddTHHmmssfffZ&gt;.db</c>.</summary>
    public static string BackupFileName(long fromSchemaVersion, DateTimeOffset utcNow) =>
        string.Create(CultureInfo.InvariantCulture,
            $"noe-v{fromSchemaVersion}-{utcNow.UtcDateTime.ToString(BackupTimestampFormat, CultureInfo.InvariantCulture)}.db");

    /// <summary>Creates or upgrades <c>noe.db</c> at <paramref name="dbPath"/>. See the class summary for the steps.</summary>
    /// <exception cref="NoeNewerSchemaException">The database was written by a newer Noe build.</exception>
    public async Task<NoeDbInitializationResult> InitializeAsync(string dbPath, string backupDir, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dbPath);
        ArgumentException.ThrowIfNullOrWhiteSpace(backupDir);
        string path = Path.GetFullPath(dbPath);
        string backups = Path.GetFullPath(backupDir);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);

        using var ownerLock = new SqliteDatabaseLockFile(path);

        await using var connection = new SqliteConnection(ConnectionString(path, SqliteOpenMode.ReadWriteCreate));
        await using var db = new NoeDbContext(NoeDbContext.CreateOptions(connection));
        var knownMigrations = db.Database.GetMigrations().ToHashSet(StringComparer.Ordinal);

        // 1. Newer-schema guard on a read-only connection: a refused database is never written.
        long versionBefore = 0;
        var existing = new FileInfo(path);
        if (existing.Exists && existing.Length > 0)
        {
            var probe = await ProbeAsync(path, knownMigrations, ct).ConfigureAwait(false);
            if (probe.SchemaVersion > NoeSchemaMetadata.CurrentSchemaVersion || probe.UnknownMigrationId is not null)
            {
                LogRefusedNewerSchema(path, probe.SchemaVersion, NoeSchemaMetadata.CurrentSchemaVersion);
                throw new NoeNewerSchemaException(path, probe.SchemaVersion, NoeSchemaMetadata.CurrentSchemaVersion, probe.UnknownMigrationId);
            }

            versionBefore = probe.SchemaVersion;
        }

        await connection.OpenAsync(ct).ConfigureAwait(false);
        bool hadSchema = await HasSchemaAsync(connection, ct).ConfigureAwait(false);
        var pending = (await db.Database.GetPendingMigrationsAsync(ct).ConfigureAwait(false)).ToList();

        // 2. Scavenge leftovers of backups interrupted by a crash (.partial files and every SQLite sidecar), then back
        //    up an existing database before its schema changes.
        var pruned = new List<string>(ScavengeIncompleteBackups(backups));
        string? backupPath = null;
        if (hadSchema && pending.Count > 0)
        {
            backupPath = Path.Combine(backups, BackupFileName(versionBefore, _timeProvider.GetUtcNow()));
            await CreateBackupAsync(connection, backupPath, ct).ConfigureAwait(false);
            pruned.AddRange(PruneBackups(backups));
            LogBackedUp(path, backupPath, pending.Count);
        }

        // 3. Creation-time PRAGMAs. On a new database no table exists yet, so page_size and auto_vacuum take effect;
        //    on an existing one this only confirms WAL (an auto_vacuum=NONE database is reported, never rebuilt here).
        SqlitePragmaConfigurator.InitializeDatabase(connection);
        bool needsVacuum = SqlitePragmaConfigurator.NeedsVacuumForIncremental(connection);

        // 4. Migrate with temp_store=FILE, then refresh statistics and go back to temp_store=MEMORY.
        //    (temp_store is per connection: after a failure the connection is simply disposed.)
        _pragmas.ConfigureWriter(connection, stream: false, migration: true);
        if (pending.Count > 0)
        {
            await db.Database.MigrateAsync(ct).ConfigureAwait(false);
            await UpsertAppVersionAsync(connection, ct).ConfigureAwait(false);
            LogMigrated(path, pending.Count, versionBefore);
        }

        SqlitePragmaConfigurator.Optimize(connection);
        await ExecuteAsync(connection, "PRAGMA temp_store=MEMORY;", ct).ConfigureAwait(false);

        long versionAfter = await ScalarInt64Async(connection, "PRAGMA user_version;", ct).ConfigureAwait(false);
        if (versionAfter != NoeSchemaMetadata.CurrentSchemaVersion)
        {
            throw new InvalidOperationException(
                $"'{path}' reports schema version {versionAfter} after migrating; this build expects {NoeSchemaMetadata.CurrentSchemaVersion}. " +
                "The newest migration must set PRAGMA user_version.");
        }

        return new NoeDbInitializationResult(path, !hadSchema, versionBefore, versionAfter, pending, backupPath, pruned, needsVacuum);
    }

    /// <summary>
    /// Creates <c>noe-stream.db</c> with the same creation-time PRAGMAs, then runs the D06 schema
    /// (<c>Noe.Queues.Stream.StreamSchemaSql.InitializeStreamDbAsync</c>), which <c>Noe.Data</c> cannot reference directly.
    /// The stream tier is transient (§5.1): it has no migrations, schema guard or backups.
    /// </summary>
    public async Task EnsureStreamDatabaseInitializedAsync(
        string streamDbPath, Func<DbConnection, CancellationToken, ValueTask> applyStreamSchema, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(streamDbPath);
        ArgumentNullException.ThrowIfNull(applyStreamSchema);
        string path = Path.GetFullPath(streamDbPath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);

        using var ownerLock = new SqliteDatabaseLockFile(path);
        await using var connection = new SqliteConnection(ConnectionString(path, SqliteOpenMode.ReadWriteCreate));
        await connection.OpenAsync(ct).ConfigureAwait(false);
        SqlitePragmaConfigurator.InitializeDatabase(connection);
        _pragmas.ConfigureWriter(connection, stream: true);
        await applyStreamSchema(connection, ct).ConfigureAwait(false);
    }

    /// <summary>Runs <c>PRAGMA quick_check</c> (<paramref name="quick"/>) or <c>PRAGMA integrity_check</c> on a read-only connection.</summary>
    public static async Task<NoeIntegrityCheckResult> CheckIntegrityAsync(string dbPath, bool quick = true, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dbPath);
        string path = Path.GetFullPath(dbPath);
        if (!File.Exists(path))
            throw new FileNotFoundException($"SQLite database '{path}' does not exist.", path);

        await using var connection = new SqliteConnection(ConnectionString(path, SqliteOpenMode.ReadOnly));
        await connection.OpenAsync(ct).ConfigureAwait(false);
        await using var command = connection.CreateCommand();
        command.CommandText = quick ? "PRAGMA quick_check;" : "PRAGMA integrity_check;";
        var messages = new List<string>();
        await using (var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false))
        {
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
                messages.Add(reader.GetString(0));
        }

        return new NoeIntegrityCheckResult(messages is ["ok"], messages);
    }

    /// <summary>SQLite sidecar suffixes of a database file: write-ahead log, shared memory and rollback journal.</summary>
    public static IReadOnlyList<string> SqliteSidecarSuffixes { get; } = ["-wal", "-shm", "-journal"];

    /// <summary>
    /// Deletes the SQLite database file at <paramref name="dbPath"/> and its <c>-wal</c>, <c>-shm</c> and <c>-journal</c>
    /// sidecars, whichever exist. The single cleanup path for partial and pruned backups (RDUR-L1).
    /// </summary>
    /// <returns>Full paths of the deleted files.</returns>
    public static IReadOnlyList<string> DeleteDatabaseFiles(string dbPath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dbPath);
        string full = Path.GetFullPath(dbPath);
        var deleted = new List<string>(4);
        string[] files = [full, .. SqliteSidecarSuffixes.Select(suffix => full + suffix)];
        foreach (string file in files)
        {
            if (!File.Exists(file))
                continue;
            File.Delete(file);
            deleted.Add(file);
        }

        return deleted;
    }

    /// <summary>
    /// Copies the database behind the open <paramref name="source"/> connection to <paramref name="destPath"/> with
    /// <see cref="SqliteConnection.BackupDatabase(SqliteConnection)"/>. The copy is written to <c>&lt;destPath&gt;.partial</c>
    /// and renamed when complete, so <paramref name="destPath"/> only ever holds a whole backup; the partial file and its
    /// SQLite sidecars are removed on every path. Reused by D14.
    /// </summary>
    /// <exception cref="IOException"><paramref name="destPath"/> already exists.</exception>
    public static async Task CreateBackupAsync(SqliteConnection source, string destPath, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(source);
        ArgumentException.ThrowIfNullOrWhiteSpace(destPath);
        if (source.State != ConnectionState.Open)
            throw new InvalidOperationException("The source connection must be open.");

        string target = Path.GetFullPath(destPath);
        if (File.Exists(target))
            throw new IOException($"Backup target '{target}' already exists.");
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);

        string partial = target + ".partial";
        DeleteDatabaseFiles(partial);
        try
        {
            await Task.Run(() =>
            {
                using var destination = new SqliteConnection(ConnectionString(partial, SqliteOpenMode.ReadWriteCreate));
                destination.Open();
                source.BackupDatabase(destination);
                // The copy inherits WAL mode from the source. Switch it to a rollback journal so the backup stays one
                // self-contained file that can be opened read-only without creating -wal/-shm files next to it.
                using var command = destination.CreateCommand();
                command.CommandText = "PRAGMA journal_mode=DELETE;";
                if (command.ExecuteScalar() is not "delete")
                    throw new InvalidOperationException($"Could not take backup '{target}' out of WAL mode.");
            }, ct).ConfigureAwait(false);
            File.Move(partial, target);
            // The copy was closed in rollback-journal mode, so no sidecar should remain; never leave one orphaned.
            DeleteDatabaseFiles(partial);
        }
        catch
        {
            DeleteDatabaseFiles(partial);
            throw;
        }
    }

    /// <summary>
    /// Deletes what interrupted backups left in <paramref name="backupDir"/>: every <c>noe-v&lt;n&gt;-&lt;timestamp&gt;.db.partial</c>
    /// with its <c>-wal</c>/<c>-shm</c>/<c>-journal</c> sidecars, and sidecars of a backup whose <c>.db</c> file no longer
    /// exists. Complete backups and files that are not pre-migration backups are never touched. Runs at every
    /// <see cref="InitializeAsync"/>.
    /// </summary>
    /// <returns>Full paths of the deleted files.</returns>
    public static IReadOnlyList<string> ScavengeIncompleteBackups(string backupDir)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(backupDir);
        var directory = new DirectoryInfo(Path.GetFullPath(backupDir));
        if (!directory.Exists)
            return [];

        var deleted = new List<string>();
        foreach (var file in directory.EnumerateFiles("noe-v*").ToList())
        {
            var match = BackupNamePattern().Match(file.Name);
            if (!match.Success)
                continue;

            bool isPartial = match.Groups["partial"].Success;
            bool isSidecar = match.Groups["sidecar"].Success;
            string dbFile = isSidecar ? file.FullName[..^match.Groups["sidecar"].Length] : file.FullName;
            if (isPartial)
            {
                deleted.AddRange(DeleteDatabaseFiles(dbFile));
            }
            else if (isSidecar && !File.Exists(dbFile) && File.Exists(file.FullName))
            {
                File.Delete(file.FullName);
                deleted.Add(file.FullName);
            }
        }

        return deleted;
    }

    /// <summary>
    /// Deletes pre-migration backups (<c>noe-v&lt;n&gt;-&lt;timestamp&gt;.db</c>) beyond the newest <paramref name="keep"/>, ordered by
    /// the timestamp in their name, with their <c>-wal</c>/<c>-shm</c>/<c>-journal</c> sidecars, plus everything
    /// <see cref="ScavengeIncompleteBackups"/> removes (<c>.partial</c> leftovers with their sidecars, orphaned sidecars).
    /// Other files are never touched.
    /// </summary>
    /// <returns>Full paths of the deleted files.</returns>
    public static IReadOnlyList<string> PruneBackups(string backupDir, int keep = BackupsToKeep)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(backupDir);
        ArgumentOutOfRangeException.ThrowIfNegative(keep);
        var directory = new DirectoryInfo(Path.GetFullPath(backupDir));
        if (!directory.Exists)
            return [];

        var deleted = new List<string>(ScavengeIncompleteBackups(directory.FullName));
        var backups = new List<(FileInfo File, string Timestamp, long Version)>();
        foreach (var file in directory.EnumerateFiles("noe-v*").ToList())
        {
            var match = BackupNamePattern().Match(file.Name);
            if (!match.Success || match.Groups["partial"].Success || match.Groups["sidecar"].Success)
                continue;

            backups.Add((file, match.Groups["ts"].Value, long.Parse(match.Groups["ver"].Value, CultureInfo.InvariantCulture)));
        }

        foreach (var (file, _, _) in backups
                     .OrderByDescending(b => b.Timestamp, StringComparer.Ordinal)
                     .ThenByDescending(b => b.Version)
                     .Skip(keep))
        {
            deleted.AddRange(DeleteDatabaseFiles(file.FullName));
        }

        return deleted;
    }

    private static string ConnectionString(string path, SqliteOpenMode mode) =>
        new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = mode,
            // Unpooled: the file handle closes with the connection, so backups, renames and the writer see a quiet file.
            Pooling = false,
            DefaultTimeout = 5,
        }.ToString();

    private readonly record struct SchemaProbe(long SchemaVersion, string? UnknownMigrationId);

    private static async Task<SchemaProbe> ProbeAsync(string path, HashSet<string> knownMigrations, CancellationToken ct)
    {
        await using var connection = new SqliteConnection(ConnectionString(path, SqliteOpenMode.ReadOnly));
        await connection.OpenAsync(ct).ConfigureAwait(false);

        long version = await ScalarInt64Async(connection, "PRAGMA user_version;", ct).ConfigureAwait(false);
        if (await TableExistsAsync(connection, NoeSchemaMetadata.MetaTableName, ct).ConfigureAwait(false))
        {
            await using var command = connection.CreateCommand();
            command.CommandText = $"""SELECT "value" FROM "{NoeSchemaMetadata.MetaTableName}" WHERE "key" = $key;""";
            command.Parameters.AddWithValue("$key", NoeSchemaMetadata.SchemaVersionKey);
            if (await command.ExecuteScalarAsync(ct).ConfigureAwait(false) is string text
                && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out long metaVersion))
            {
                version = Math.Max(version, metaVersion);
            }
        }

        string? unknown = null;
        if (await TableExistsAsync(connection, "__EFMigrationsHistory", ct).ConfigureAwait(false))
        {
            await using var command = connection.CreateCommand();
            command.CommandText = """SELECT "MigrationId" FROM "__EFMigrationsHistory" ORDER BY "MigrationId";""";
            await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                string id = reader.GetString(0);
                if (!knownMigrations.Contains(id))
                {
                    unknown = id;
                    break;
                }
            }
        }

        return new SchemaProbe(version, unknown);
    }

    private static async Task UpsertAppVersionAsync(SqliteConnection connection, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = $"""
            INSERT INTO "{NoeSchemaMetadata.MetaTableName}" ("key", "value") VALUES ($key, $value)
            ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value";
            """;
        command.Parameters.AddWithValue("$key", NoeSchemaMetadata.AppVersionKey);
        command.Parameters.AddWithValue("$value", NoeSchemaMetadata.AppVersion);
        await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    private static async Task<bool> HasSchemaAsync(SqliteConnection connection, CancellationToken ct) =>
        await ScalarInt64Async(connection, "SELECT EXISTS(SELECT 1 FROM sqlite_schema);", ct).ConfigureAwait(false) == 1;

    private static async Task<bool> TableExistsAsync(SqliteConnection connection, string table, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = $name);";
        command.Parameters.AddWithValue("$name", table);
        return await command.ExecuteScalarAsync(ct).ConfigureAwait(false) is 1L;
    }

    private static async Task<long> ScalarInt64Async(SqliteConnection connection, string sql, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        return Convert.ToInt64(await command.ExecuteScalarAsync(ct).ConfigureAwait(false), CultureInfo.InvariantCulture);
    }

    private static async Task ExecuteAsync(SqliteConnection connection, string sql, CancellationToken ct)
    {
        await using var command = connection.CreateCommand();
        command.CommandText = sql;
        await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    [GeneratedRegex(@"^noe-v(?<ver>\d+)-(?<ts>\d{8}T\d{9}Z)\.db(?<partial>\.partial)?(?<sidecar>-wal|-shm|-journal)?$", RegexOptions.CultureInvariant)]
    private static partial Regex BackupNamePattern();

    [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Backed up {Database} to {Backup} before applying {Count} migration(s).")]
    private partial void LogBackedUp(string database, string backup, int count);

    [LoggerMessage(EventId = 2, Level = LogLevel.Information, Message = "Applied {Count} migration(s) to {Database} (schema version {FromVersion} before).")]
    private partial void LogMigrated(string database, int count, long fromVersion);

    [LoggerMessage(EventId = 3, Level = LogLevel.Error, Message = "Refusing to open {Database}: schema version {DatabaseVersion} is newer than supported version {SupportedVersion}.")]
    private partial void LogRefusedNewerSchema(string database, long databaseVersion, int supportedVersion);
}
