using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Reflection;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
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

    private static readonly HashSet<string> KnownMigrations = DiscoverKnownMigrations();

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
        string dataDir = Path.GetDirectoryName(path)!;
        EnsureDirectoryDurable(dataDir);

        using var ownerLock = new SqliteDatabaseLockFile(path);

        // 1. Newer-schema guard on a read-only connection: a refused database is never written.
        //    When an existing non-empty database is already at CurrentSchemaVersion with all known migrations applied,
        //    WAL active, auto_vacuum not FULL, and no leftover __noe_v2_carry_* state, return on the warm-restart fast
        //    path without opening a second read-write connection, constructing NoeDbContext, or running PRAGMA optimize.
        long versionBefore = 0;
        var existing = new FileInfo(path);
        if (existing.Exists && existing.Length > 0)
        {
            var probe = await ProbeAsync(path, KnownMigrations, ct).ConfigureAwait(false);
            if (probe.SchemaVersion > NoeSchemaMetadata.CurrentSchemaVersion || probe.UnknownMigrationId is not null)
            {
                LogRefusedNewerSchema(path, probe.SchemaVersion, NoeSchemaMetadata.CurrentSchemaVersion);
                throw new NoeNewerSchemaException(path, probe.SchemaVersion, NoeSchemaMetadata.CurrentSchemaVersion, probe.UnknownMigrationId);
            }

            versionBefore = probe.SchemaVersion;

            if (probe.CanFastPath(KnownMigrations.Count))
            {
                var fastPruned = ScavengeIncompleteBackups(backups);
                return new NoeDbInitializationResult(
                    path,
                    Created: false,
                    versionBefore,
                    NoeSchemaMetadata.CurrentSchemaVersion,
                    Array.Empty<string>(),
                    BackupPath: null,
                    fastPruned,
                    NeedsIncrementalVacuum: probe.AutoVacuumMode == 0);
            }
        }

        await using var connection = new SqliteConnection(ConnectionString(path, SqliteOpenMode.ReadWriteCreate));
        await using var db = new NoeDbContext(NoeDbContext.CreateOptions(connection));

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
            // A v1 database the store initializers already opened carries some schema-v2 columns (R-REAUTH2 H3): set them
            // aside so AddAlignedStoreColumns adds them cleanly, then put their values back below.
            if (hadSchema && IsSchemaV2UpgradePending(KnownMigrations, pending))
                await SetAsidePreAddedV2ColumnsAsync(connection, path, ct).ConfigureAwait(false);

            await db.Database.MigrateAsync(ct).ConfigureAwait(false);
            await UpsertAppVersionAsync(connection, ct).ConfigureAwait(false);
            LogMigrated(path, pending.Count, versionBefore);
        }

        // Also completes an upgrade that was interrupted after the set-aside step: a no-op when nothing was set aside.
        await RestoreSetAsideV2ColumnsAsync(connection, path, ct).ConfigureAwait(false);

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
            // A symlink (even a dangling one, or one to a directory) is unlinked itself, never its target.
            if (!FileOrLinkExists(file))
                continue;
            UnlinkFileOrLink(file);
            deleted.Add(file);
        }

        return deleted;
    }

    /// <summary>True when <paramref name="path"/> is an existing file or any symlink, whether or not its target exists (R-REDATA L1).</summary>
    private static bool FileOrLinkExists(string path) => File.Exists(path) || new FileInfo(path).LinkTarget is not null;

    /// <summary>Creates <paramref name="directory"/> and flushes the parent of each newly created segment (R-REXFER5 M5).</summary>
    private static void EnsureDirectoryDurable(string directory)
    {
        if (Directory.Exists(directory))
            return;

        var parentsToFlush = new List<string>();
        string? cursor = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        while (!string.IsNullOrEmpty(cursor) && !Directory.Exists(cursor))
        {
            string? parent = Path.GetDirectoryName(cursor);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, cursor, StringComparison.Ordinal))
                break;
            parentsToFlush.Add(parent);
            cursor = Path.TrimEndingDirectorySeparator(parent);
        }

        Directory.CreateDirectory(directory);
        foreach (string parent in parentsToFlush)
            Backup.BackupPathGuard.FlushDirectory(parent);
    }

    /// <summary>Unlinks a file or symlink (including directory symlinks/junctions on Windows) without following it.</summary>
    private static void UnlinkFileOrLink(string path)
    {
        if (OperatingSystem.IsWindows())
        {
            var attrs = new DirectoryInfo(path).Attributes;
            if (attrs != (FileAttributes)(-1) && (attrs & FileAttributes.Directory) != 0)
            {
                Directory.Delete(path, recursive: false);
                return;
            }
        }

        File.Delete(path);
    }

    /// <summary>
    /// Refuses a pre-migration backup directory that is itself a symlink or junction (R-REDATA L1): backups, scavenging and
    /// pruning must never write or delete through a redirected directory.
    /// </summary>
    private static void RejectLinkedBackupDirectory(string directory)
    {
        // Trim any trailing separator so POSIX lstat/readlink inspects the link itself instead of dereferencing it.
        string normalized = Path.TrimEndingDirectorySeparator(Path.GetFullPath(directory));
        var info = new DirectoryInfo(normalized);
        if (info.LinkTarget is not null || (info.Exists && info.Attributes.HasFlag(FileAttributes.ReparsePoint)))
            throw new IOException($"Backup directory '{directory}' is a symbolic link or junction; refusing to write or delete through it.");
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
        string targetDirectory = Path.GetDirectoryName(target)!;
        RejectLinkedBackupDirectory(targetDirectory);
        if (new FileInfo(target).LinkTarget is not null)
            throw new IOException($"Backup target '{target}' is a symbolic link; refusing to write through it.");
        if (File.Exists(target))
            throw new IOException($"Backup target '{target}' already exists.");
        Directory.CreateDirectory(targetDirectory);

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
        string fullBackupDir = Path.GetFullPath(backupDir);
        RejectLinkedBackupDirectory(fullBackupDir);
        var directory = new DirectoryInfo(fullBackupDir);
        if (!directory.Exists)
            return [];

        var deleted = new List<string>();
        // File system entries, not just files: a leftover that is a symlink to a directory is reported as a directory.
        foreach (var entry in directory.EnumerateFileSystemInfos("noe-v*").ToList())
        {
            if (entry is DirectoryInfo && entry.LinkTarget is null)
                continue; // a real directory is never a backup leftover

            var match = BackupNamePattern().Match(entry.Name);
            if (!match.Success)
                continue;

            bool isPartial = match.Groups["partial"].Success;
            bool isSidecar = match.Groups["sidecar"].Success;
            string dbFile = isSidecar ? entry.FullName[..^match.Groups["sidecar"].Length] : entry.FullName;
            if (isPartial)
            {
                deleted.AddRange(DeleteDatabaseFiles(dbFile));
            }
            else if (isSidecar && !FileOrLinkExists(dbFile) && FileOrLinkExists(entry.FullName))
            {
                // Unlinks a (possibly dangling) symlink itself, never its target.
                UnlinkFileOrLink(entry.FullName);
                deleted.Add(entry.FullName);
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
        RejectLinkedBackupDirectory(Path.GetFullPath(backupDir));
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

    // ---- R-REAUTH2 H3: schema v2 upgrade of a v1 database the store initializers already touched ---------------------

    /// <summary>
    /// Columns <see cref="Migrations.AddAlignedStoreColumns"/> adds with <c>ALTER TABLE ... ADD COLUMN</c>, which SQLite
    /// refuses for a column that already exists. <c>LedgerSchemaInitializer</c> adds the <c>effects</c> pair to an
    /// <c>InitialCreate</c> database before it is migrated.
    /// </summary>
    private static readonly (string Table, string Column)[] V2AddedColumns =
    [
        ("provider_grants", "project_id"),
        ("effects", "payload_digest"),
        ("effects", "external_idempotency_key"),
    ];

    /// <summary>
    /// <c>inbox_receipts</c> columns the v2 rebuild (<see cref="Migrations.AddAlignedStoreColumns.InboxReceiptsV2RebuildSql"/>)
    /// appends empty: the rebuild copies only the 12 v1 columns, so values a store already wrote there would be lost.
    /// </summary>
    private static readonly string[] V2InboxColumns = ["status", "expires_at_ms"];

    /// <summary>Prefix of a pre-added v2 column renamed aside while <c>AddAlignedStoreColumns</c> runs.</summary>
    internal const string V2CarryColumnPrefix = "__noe_v2_carry_";

    /// <summary>Table holding pre-added <c>inbox_receipts</c> v2 values while <c>AddAlignedStoreColumns</c> rebuilds the table.</summary>
    internal const string V2InboxCarryTable = "__noe_v2_carry_inbox_receipts";

    private static readonly string CarryColumnsExistSql = BuildCarryColumnsExistSql();

    /// <summary>True when <c>AddAlignedStoreColumns</c> is about to run on top of an already applied <c>InitialCreate</c>.</summary>
    private static bool IsSchemaV2UpgradePending(HashSet<string> knownMigrations, List<string> pending)
    {
        string? initialCreate = knownMigrations.SingleOrDefault(id => id.EndsWith("_" + nameof(Migrations.InitialCreate), StringComparison.Ordinal));
        string? alignedStoreColumns = knownMigrations.SingleOrDefault(id => id.EndsWith("_" + nameof(Migrations.AddAlignedStoreColumns), StringComparison.Ordinal));
        return alignedStoreColumns is not null && pending.Contains(alignedStoreColumns) &&
            (initialCreate is null || !pending.Contains(initialCreate));
    }

    /// <summary>
    /// Makes a v1 database whose stores already added schema-v2 columns look like plain v1 to
    /// <see cref="Migrations.AddAlignedStoreColumns"/>, without losing a value (R-REAUTH2 H3), in one transaction:
    /// each pre-added <see cref="V2AddedColumns"/> column is renamed to <c>__noe_v2_carry_&lt;column&gt;</c>, and pre-added
    /// <c>inbox_receipts</c> <c>status</c>/<c>expires_at_ms</c> values are copied to <see cref="V2InboxCarryTable"/> before the
    /// columns are dropped. <see cref="RestoreSetAsideV2ColumnsAsync"/> puts everything back once the migration has run.
    /// Resumable: carry state left by an interrupted upgrade is merged, never overwritten with nothing.
    /// </summary>
    private static async Task SetAsidePreAddedV2ColumnsAsync(SqliteConnection connection, string path, CancellationToken ct)
    {
        var statements = new List<string>();
        foreach (var (table, column) in V2AddedColumns)
        {
            var columns = await TableColumnsAsync(connection, table, ct).ConfigureAwait(false);
            if (!columns.Contains(column))
                continue;

            string carry = V2CarryColumnPrefix + column;
            if (columns.Contains(carry))
            {
                // An earlier interrupted upgrade already set the column aside and something re-added it since.
                statements.Add($"""UPDATE "{table}" SET "{carry}" = coalesce("{column}", "{carry}");""");
                statements.Add($"""ALTER TABLE "{table}" DROP COLUMN "{column}";""");
            }
            else
            {
                statements.Add($"""ALTER TABLE "{table}" RENAME COLUMN "{column}" TO "{carry}";""");
            }
        }

        var inboxColumns = await TableColumnsAsync(connection, "inbox_receipts", ct).ConfigureAwait(false);
        var preAddedInbox = V2InboxColumns.Where(inboxColumns.Contains).ToArray();
        if (preAddedInbox.Length > 0)
        {
            string Value(string column) => preAddedInbox.Contains(column) ? $"\"{column}\"" : "NULL";
            statements.Add($"""
                CREATE TABLE IF NOT EXISTS "{V2InboxCarryTable}" (
                    "source" TEXT NOT NULL,
                    "delivery_id" TEXT NOT NULL,
                    "status" TEXT NULL,
                    "expires_at_ms" INTEGER NULL,
                    PRIMARY KEY ("source", "delivery_id")
                );
                """);
            statements.Add($"""
                INSERT INTO "{V2InboxCarryTable}" ("source", "delivery_id", "status", "expires_at_ms")
                SELECT "source", "delivery_id", {Value("status")}, {Value("expires_at_ms")} FROM "inbox_receipts"
                WHERE {string.Join(" OR ", preAddedInbox.Select(c => $"\"{c}\" IS NOT NULL"))}
                ON CONFLICT ("source", "delivery_id") DO UPDATE SET
                    "status" = coalesce(excluded."status", "status"),
                    "expires_at_ms" = coalesce(excluded."expires_at_ms", "expires_at_ms");
                """);
            statements.AddRange(preAddedInbox.Select(c => $"""ALTER TABLE "inbox_receipts" DROP COLUMN "{c}";"""));
        }

        if (statements.Count > 0)
            await ExecuteInTransactionAsync(connection, path, "set aside columns that already exist before the schema v2 migration", statements, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Puts the values <see cref="SetAsidePreAddedV2ColumnsAsync"/> set aside back into the migrated v2 columns and removes
    /// the carry columns and table, in one transaction. Values already present in the v2 columns win. A no-op when nothing
    /// was set aside, or while the v2 columns do not exist yet.
    /// </summary>
    private static async Task RestoreSetAsideV2ColumnsAsync(SqliteConnection connection, string path, CancellationToken ct)
    {
        var statements = new List<string>();
        foreach (var (table, column) in V2AddedColumns)
        {
            var columns = await TableColumnsAsync(connection, table, ct).ConfigureAwait(false);
            string carry = V2CarryColumnPrefix + column;
            if (!columns.Contains(carry) || !columns.Contains(column))
                continue;

            statements.Add($"""UPDATE "{table}" SET "{column}" = coalesce("{column}", "{carry}") WHERE "{carry}" IS NOT NULL;""");
            statements.Add($"""ALTER TABLE "{table}" DROP COLUMN "{carry}";""");
        }

        if (await TableExistsAsync(connection, V2InboxCarryTable, ct).ConfigureAwait(false))
        {
            var inboxColumns = await TableColumnsAsync(connection, "inbox_receipts", ct).ConfigureAwait(false);
            if (V2InboxColumns.All(inboxColumns.Contains))
            {
                statements.Add($"""
                    UPDATE "inbox_receipts" SET
                        "status" = coalesce("inbox_receipts"."status", c."status"),
                        "expires_at_ms" = coalesce("inbox_receipts"."expires_at_ms", c."expires_at_ms")
                    FROM "{V2InboxCarryTable}" AS c
                    WHERE c."source" = "inbox_receipts"."source" AND c."delivery_id" = "inbox_receipts"."delivery_id";
                    """);
                statements.Add($"""DROP TABLE "{V2InboxCarryTable}";""");
            }
        }

        if (statements.Count > 0)
            await ExecuteInTransactionAsync(connection, path, "restore columns set aside for the schema v2 migration", statements, ct).ConfigureAwait(false);
    }

    private static async Task ExecuteInTransactionAsync(
        SqliteConnection connection, string path, string purpose, IReadOnlyList<string> statements, CancellationToken ct)
    {
        try
        {
            await using var tx = (SqliteTransaction)await connection.BeginTransactionAsync(ct).ConfigureAwait(false);
            foreach (string sql in statements)
            {
                await using var command = connection.CreateCommand();
                command.Transaction = tx;
                command.CommandText = sql;
                await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
            }

            await tx.CommitAsync(ct).ConfigureAwait(false);
        }
        catch (SqliteException ex)
        {
            throw new InvalidOperationException($"Could not {purpose} in '{path}': {ex.Message}", ex);
        }
    }

    private static async Task<HashSet<string>> TableColumnsAsync(SqliteConnection connection, string table, CancellationToken ct)
    {
        var columns = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        await using var command = connection.CreateCommand();
        command.CommandText = "SELECT name FROM pragma_table_info($table);";
        command.Parameters.AddWithValue("$table", table);
        await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
            columns.Add(reader.GetString(0));
        return columns;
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

    private readonly record struct SchemaProbe(
        long UserVersion,
        long SchemaVersion,
        string? UnknownMigrationId,
        int AppliedKnownMigrationCount,
        bool HasMetaTable,
        bool IsWal,
        long AutoVacuumMode,
        bool HasV2CarryLeftovers)
    {
        public bool CanFastPath(int knownMigrationCount) =>
            HasMetaTable
            && UserVersion == NoeSchemaMetadata.CurrentSchemaVersion
            && SchemaVersion == NoeSchemaMetadata.CurrentSchemaVersion
            && UnknownMigrationId is null
            && knownMigrationCount > 0
            && AppliedKnownMigrationCount == knownMigrationCount
            && IsWal
            && AutoVacuumMode != 1 // FULL (1) needs one-time switch to INCREMENTAL (2) on the RW path.
            && !HasV2CarryLeftovers;
    }

    private static HashSet<string> DiscoverKnownMigrations()
    {
        var migrations = new HashSet<string>(StringComparer.Ordinal);
        foreach (var type in typeof(NoeDbContext).Assembly.GetTypes())
        {
            if (!typeof(Migration).IsAssignableFrom(type) || type.IsAbstract)
                continue;

            var contextAttr = type.GetCustomAttribute<DbContextAttribute>();
            if (contextAttr?.ContextType != typeof(NoeDbContext))
                continue;

            var migrationAttr = type.GetCustomAttribute<MigrationAttribute>();
            if (migrationAttr is not null)
                migrations.Add(migrationAttr.Id);
        }

        return migrations;
    }

    private static string BuildCarryColumnsExistSql()
    {
        var checks = V2AddedColumns
            .GroupBy(static item => item.Table, StringComparer.Ordinal)
            .Select(group =>
            {
                string carries = string.Join(", ", group.Select(item => $"'{V2CarryColumnPrefix}{item.Column}'"));
                return $"SELECT 1 FROM pragma_table_info('{group.Key}') WHERE name IN ({carries})";
            });
        return $"SELECT EXISTS({string.Join(" UNION ALL ", checks)});";
    }

    private static async Task<SchemaProbe> ProbeAsync(string path, HashSet<string> knownMigrations, CancellationToken ct)
    {
        await using var connection = new SqliteConnection(ConnectionString(path, SqliteOpenMode.ReadOnly));
        await connection.OpenAsync(ct).ConfigureAwait(false);

        long userVersion = 0;
        bool isWal = false;
        long autoVacuum = 0;
        bool hasMetaTable = false;
        bool hasHistoryTable = false;
        bool hasInboxCarryTable = false;

        await using (var headerCmd = connection.CreateCommand())
        {
            headerCmd.CommandText = $"""
                PRAGMA user_version;
                PRAGMA journal_mode;
                PRAGMA auto_vacuum;
                SELECT name FROM sqlite_schema
                WHERE type = 'table' AND name IN ('{NoeSchemaMetadata.MetaTableName}', '__EFMigrationsHistory', '{V2InboxCarryTable}');
                """;
            await using var reader = await headerCmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (await reader.ReadAsync(ct).ConfigureAwait(false))
                userVersion = reader.GetInt64(0);
            if (await reader.NextResultAsync(ct).ConfigureAwait(false) && await reader.ReadAsync(ct).ConfigureAwait(false))
                isWal = string.Equals(reader.GetString(0), "wal", StringComparison.OrdinalIgnoreCase);
            if (await reader.NextResultAsync(ct).ConfigureAwait(false) && await reader.ReadAsync(ct).ConfigureAwait(false))
                autoVacuum = reader.GetInt64(0);
            if (await reader.NextResultAsync(ct).ConfigureAwait(false))
            {
                while (await reader.ReadAsync(ct).ConfigureAwait(false))
                {
                    string name = reader.GetString(0);
                    if (string.Equals(name, NoeSchemaMetadata.MetaTableName, StringComparison.Ordinal))
                        hasMetaTable = true;
                    else if (string.Equals(name, "__EFMigrationsHistory", StringComparison.Ordinal))
                        hasHistoryTable = true;
                    else if (string.Equals(name, V2InboxCarryTable, StringComparison.Ordinal))
                        hasInboxCarryTable = true;
                }
            }
        }

        long version = userVersion;
        string? unknown = null;
        int appliedKnownCount = 0;
        bool hasCarryColumns = false;

        if (hasMetaTable && hasHistoryTable)
        {
            // Common warm-restart path: read schema_version, applied migrations, and carry-column check in one round-trip.
            await using var command = connection.CreateCommand();
            command.CommandText = $"""
                SELECT "value" FROM "{NoeSchemaMetadata.MetaTableName}" WHERE "key" = $key;
                SELECT DISTINCT "MigrationId" FROM "__EFMigrationsHistory" ORDER BY "MigrationId";
                {CarryColumnsExistSql}
                """;
            command.Parameters.AddWithValue("$key", NoeSchemaMetadata.SchemaVersionKey);
            await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);

            if (await reader.ReadAsync(ct).ConfigureAwait(false) && !reader.IsDBNull(0)
                && long.TryParse(reader.GetString(0), NumberStyles.Integer, CultureInfo.InvariantCulture, out long metaVersion))
            {
                version = Math.Max(version, metaVersion);
            }

            if (await reader.NextResultAsync(ct).ConfigureAwait(false))
            {
                while (await reader.ReadAsync(ct).ConfigureAwait(false))
                {
                    string id = reader.GetString(0);
                    if (!knownMigrations.Contains(id))
                    {
                        unknown = id;
                        break;
                    }

                    appliedKnownCount++;
                }
            }

            if (unknown is null && await reader.NextResultAsync(ct).ConfigureAwait(false)
                && await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                hasCarryColumns = reader.GetInt64(0) == 1L;
            }
        }
        else
        {
            if (hasMetaTable)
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

            if (hasHistoryTable)
            {
                await using var command = connection.CreateCommand();
                command.CommandText = """SELECT DISTINCT "MigrationId" FROM "__EFMigrationsHistory" ORDER BY "MigrationId";""";
                await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);
                while (await reader.ReadAsync(ct).ConfigureAwait(false))
                {
                    string id = reader.GetString(0);
                    if (!knownMigrations.Contains(id))
                    {
                        unknown = id;
                        break;
                    }

                    appliedKnownCount++;
                }
            }
        }

        return new SchemaProbe(
            userVersion,
            version,
            unknown,
            appliedKnownCount,
            hasMetaTable,
            isWal,
            autoVacuum,
            hasInboxCarryTable || hasCarryColumns);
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
