using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Migrations.Operations;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Data;
using Noe.Data.Configurations;
using Noe.Data.Entities;
using Noe.Data.Migrations;
using Noe.Queues.Engine;
using Noe.Queues.Stream;

namespace Noe.UnitTests.Data;

public sealed class NoeDbContextTests : IDisposable
{
    private const string InitialCreateId = "20261218000001_InitialCreate";
    private const string AddAlignedStoreColumnsId = "20261218000002_AddAlignedStoreColumns";
    private static readonly string[] AllMigrations = [InitialCreateId, AddAlignedStoreColumnsId];
    private const string Hlc = "0000000000000000001:0000000000:peer-a";
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-d03-");
    private readonly FakeTimeProvider _time = new(Now);

    private string DataDir => Path.Combine(_root.FullName, "data");
    private string DbPath => Path.Combine(DataDir, "noe.db");
    private string BackupDir => Path.Combine(DataDir, "backups");

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (_root.Exists)
            _root.Delete(recursive: true);
    }

    // ---- Model -------------------------------------------------------------------------------------------------

    [Fact]
    public void Model_combines_part1_and_part2_without_table_or_index_name_collisions()
    {
        using var db = OpenContext();
        var entityTypes = db.Model.GetEntityTypes().ToList();
        var tables = entityTypes.Select(e => e.GetTableName()!).ToList();

        Assert.Equal(NoeDbContext.EfTableCount, entityTypes.Count);
        Assert.Equal(97, entityTypes.Count(e => e.ClrType.Namespace == "Noe.Data.Entities"));
        Assert.Equal(tables.Count, tables.Distinct(StringComparer.Ordinal).Count());
        Assert.Contains(NoeSchemaMetadata.MetaTableName, tables);
        Assert.Subset(tables.ToHashSet(StringComparer.Ordinal), Part1ModelBuilderExtensions.TableNames.ToHashSet(StringComparer.Ordinal));
        Assert.Equal(48, tables.Except(Part1ModelBuilderExtensions.TableNames).Count(t => t != NoeSchemaMetadata.MetaTableName));
        Assert.Empty(tables.Intersect(NoeSchemaMetadata.RawSqlTableNames));

        // SQLite index names are database-wide: Part 1 and Part 2 must not reuse one.
        var indexNames = entityTypes.SelectMany(e => e.GetIndexes()).Select(i => i.GetDatabaseName()!).ToList();
        Assert.Equal(indexNames.Count, indexNames.Distinct(StringComparer.Ordinal).Count());

        // Every DbSet property maps one entity type.
        var dbSets = typeof(NoeDbContext).GetProperties()
            .Where(p => p.PropertyType.IsGenericType && p.PropertyType.GetGenericTypeDefinition() == typeof(DbSet<>))
            .Select(p => p.PropertyType.GetGenericArguments()[0])
            .ToList();
        Assert.Equal(NoeDbContext.EfTableCount, dbSets.Count);
        Assert.True(entityTypes.Select(e => e.ClrType).ToHashSet().SetEquals(dbSets));
    }

    [Fact]
    public void Snapshot_matches_the_model_and_the_migrations_are_InitialCreate_then_AddAlignedStoreColumns()
    {
        using var db = OpenContext();
        Assert.False(db.Database.HasPendingModelChanges());
        Assert.Equal(AllMigrations, db.Database.GetMigrations());

        using var designTime = new NoeDbDesignTimeFactory().CreateDbContext([]);
        Assert.False(designTime.Database.HasPendingModelChanges());
    }

    // ---- New database ------------------------------------------------------------------------------------------

    [Fact]
    public async Task InitializeAsync_creates_a_new_database_with_creation_time_pragmas_and_all_100_tables()
    {
        var result = await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);

        Assert.Equal(DbPath, result.DatabasePath);
        Assert.True(result.Created);
        Assert.Equal(0, result.SchemaVersionBefore);
        Assert.Equal(2, result.SchemaVersionAfter);
        Assert.Equal(AllMigrations, result.AppliedMigrations);
        Assert.Null(result.BackupPath);
        Assert.Empty(result.PrunedBackups);
        Assert.False(result.NeedsIncrementalVacuum);
        Assert.False(Directory.Exists(BackupDir));

        using var connection = OpenRaw(DbPath);
        Assert.Equal(4096L, Scalar(connection, "PRAGMA page_size;"));
        Assert.Equal(2L, Scalar(connection, "PRAGMA auto_vacuum;")); // INCREMENTAL
        Assert.Equal("wal", Scalar(connection, "PRAGMA journal_mode;"));
        Assert.Equal((long)NoeSchemaMetadata.CurrentSchemaVersion, Scalar(connection, "PRAGMA user_version;"));

        var actual = Strings(connection, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'");
        Assert.Contains("__EFMigrationsHistory", actual);
        Assert.Contains(NoeSchemaMetadata.MetaTableName, actual);
        // Schema v2 adds the companion store tables; they are not domain tables.
        Assert.Subset(actual.ToHashSet(StringComparer.Ordinal), NoeSchemaMetadata.CompanionStoreTableNames.ToHashSet(StringComparer.Ordinal));
        var domain = actual
            .Where(t => !t.StartsWith("__EF", StringComparison.Ordinal) && t != NoeSchemaMetadata.MetaTableName)
            .Except(NoeSchemaMetadata.CompanionStoreTableNames, StringComparer.Ordinal)
            .ToHashSet(StringComparer.Ordinal);
        Assert.Equal(NoeDbContext.DomainTableCount, domain.Count);
        Assert.Equal(ExpectedDomainTables().Order(StringComparer.Ordinal), domain.Order(StringComparer.Ordinal));

        // Every EF index was created.
        using (var db = OpenContext())
        {
            var indexes = Strings(connection, "SELECT name FROM sqlite_schema WHERE type = 'index'").ToHashSet(StringComparer.Ordinal);
            foreach (var index in db.Model.GetEntityTypes().SelectMany(e => e.GetIndexes()))
                Assert.Contains(index.GetDatabaseName()!, indexes);
        }

        // The D05/D06 tables are STRICT; dedupe_receipts is also WITHOUT ROWID.
        var strict = Rows(connection, "SELECT name, strict, wr FROM pragma_table_list WHERE name IN ('queue_items', 'dedupe_receipts', 'ui_outbox') ORDER BY name");
        Assert.Equal(
            [["dedupe_receipts", 1L, 1L], ["queue_items", 1L, 0L], ["ui_outbox", 1L, 0L]],
            strict);
        Assert.Equal(
            ["ix_queue_dispatch", "ix_queue_group_head", "ix_queue_lease_expiry", "ix_queue_leased", "ux_queue_idem"],
            Strings(connection, "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'queue_items' AND sql IS NOT NULL ORDER BY name"));

        // Schema identity, written in the migration transaction.
        var meta = Rows(connection, """SELECT "key", "value" FROM noe_schema_meta ORDER BY "key" """)
            .ToDictionary(r => (string)r[0]!, r => (string)r[1]!);
        Assert.Equal(3, meta.Count);
        Assert.Equal("2", meta[NoeSchemaMetadata.SchemaVersionKey]);
        Assert.Equal(NoeSchemaMetadata.AppVersion, meta[NoeSchemaMetadata.AppVersionKey]);
        long createdAtMs = long.Parse(meta[NoeSchemaMetadata.CreatedAtMsKey], System.Globalization.CultureInfo.InvariantCulture);
        Assert.InRange(createdAtMs, DateTimeOffset.UtcNow.AddMinutes(-10).ToUnixTimeMilliseconds(), DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds());

        var full = await NoeDbInitializer.CheckIntegrityAsync(DbPath, quick: false, CancellationToken.None);
        Assert.True(full.IsOk);
        Assert.Equal(["ok"], full.Messages);
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(DbPath, quick: true, CancellationToken.None)).IsOk);
    }

    [Fact]
    public async Task Rerunning_InitializeAsync_is_idempotent_with_no_pending_changes_and_no_backup_churn()
    {
        var initializer = NewInitializer();
        await initializer.InitializeAsync(DbPath, BackupDir, CancellationToken.None);
        _time.Advance(TimeSpan.FromMinutes(5));

        var second = await initializer.InitializeAsync(DbPath, BackupDir, CancellationToken.None);
        _time.Advance(TimeSpan.FromMinutes(5));
        var third = await initializer.InitializeAsync(DbPath, BackupDir, CancellationToken.None);

        foreach (var rerun in new[] { second, third })
        {
            Assert.False(rerun.Created);
            Assert.Equal(2, rerun.SchemaVersionBefore);
            Assert.Equal(2, rerun.SchemaVersionAfter);
            Assert.Empty(rerun.AppliedMigrations);
            Assert.Null(rerun.BackupPath);
            Assert.Empty(rerun.PrunedBackups);
            Assert.False(rerun.NeedsIncrementalVacuum);
        }

        Assert.False(Directory.Exists(BackupDir));

        await using (var db = OpenContext())
        {
            Assert.False(db.Database.HasPendingModelChanges());
            Assert.Empty(await db.Database.GetPendingMigrationsAsync());
            Assert.Equal(AllMigrations, await db.Database.GetAppliedMigrationsAsync());
            Assert.Equal(3, await db.SchemaMeta.CountAsync());
            Assert.Equal(0, await db.Peers.CountAsync());
        }

        using var connection = OpenRaw(DbPath);
        Assert.Equal(2L, Scalar(connection, "SELECT count(*) FROM __EFMigrationsHistory;"));
        Assert.Equal(2L, Scalar(connection, "PRAGMA user_version;"));
        Assert.Equal("wal", Scalar(connection, "PRAGMA journal_mode;"));
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(DbPath, quick: false, CancellationToken.None)).IsOk);
    }

    // ---- Newer-schema refusal ------------------------------------------------------------------------------------

    [Theory]
    [InlineData("PRAGMA user_version = 999;", 999L, null)]
    [InlineData("UPDATE noe_schema_meta SET \"value\" = '7' WHERE \"key\" = 'schema_version';", 7L, null)]
    [InlineData("INSERT INTO __EFMigrationsHistory (MigrationId, ProductVersion) VALUES ('20991231000000_FromTheFuture', '99.0.0');", 2L, "20991231000000_FromTheFuture")]
    public async Task InitializeAsync_refuses_a_newer_schema_without_modifying_the_database(string tamperSql, long expectedVersion, string? unknownMigration)
    {
        await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);
        using (var connection = OpenRaw(DbPath))
            Execute(connection, tamperSql);

        byte[] before = HashFile(DbPath);
        _time.Advance(TimeSpan.FromMinutes(1));

        var error = await Assert.ThrowsAsync<NoeNewerSchemaException>(
            () => NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None));

        Assert.Equal(DbPath, error.DatabasePath);
        Assert.Equal(expectedVersion, error.DatabaseSchemaVersion);
        Assert.Equal(NoeSchemaMetadata.CurrentSchemaVersion, error.SupportedSchemaVersion);
        Assert.Equal(unknownMigration, error.UnknownMigrationId);
        Assert.Contains("Refusing to open", error.Message, StringComparison.Ordinal);

        Assert.Equal(before, HashFile(DbPath));
        Assert.False(Directory.Exists(BackupDir));
        using var after = OpenRaw(DbPath, SqliteOpenMode.ReadOnly);
        Assert.Equal(expectedVersion == 999 ? 999L : 2L, Scalar(after, "PRAGMA user_version;"));
        Assert.Equal(expectedVersion == 7 ? "7" : "2", Scalar(after, "SELECT \"value\" FROM noe_schema_meta WHERE \"key\" = 'schema_version';"));
        Assert.Equal(unknownMigration is null ? 2L : 3L, Scalar(after, "SELECT count(*) FROM __EFMigrationsHistory;"));
    }

    // ---- Pre-migration backup --------------------------------------------------------------------------------------

    [Fact]
    public async Task Existing_database_is_backed_up_before_migrating_and_only_the_newest_three_backups_are_kept()
    {
        Directory.CreateDirectory(DataDir);
        using (var legacy = OpenRaw(DbPath))
        {
            // An older database: it has data but none of the InitialCreate schema (and predates auto_vacuum).
            Execute(legacy, "PRAGMA journal_mode=WAL; CREATE TABLE legacy_marker (id INTEGER PRIMARY KEY, note TEXT NOT NULL); INSERT INTO legacy_marker VALUES (1, 'before');");
        }

        Directory.CreateDirectory(BackupDir);
        string[] older =
        [
            "noe-v0-20250101T000000000Z.db",
            "noe-v0-20250201T000000000Z.db",
            "noe-v0-20250301T000000000Z.db",
            "noe-v0-20250401T000000000Z.db",
        ];
        foreach (string name in older)
            await File.WriteAllTextAsync(Path.Combine(BackupDir, name), name);
        string stalePartial = Path.Combine(BackupDir, "noe-v0-20250102T000000000Z.db.partial");
        await File.WriteAllTextAsync(stalePartial, "interrupted");
        string[] foreign = ["manual-snapshot.db", "noe-v0-not-a-timestamp.db", "notes.txt"];
        foreach (string name in foreign)
            await File.WriteAllTextAsync(Path.Combine(BackupDir, name), name);

        var result = await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);

        string expectedBackup = Path.Combine(BackupDir, "noe-v0-20261218T120000000Z.db");
        Assert.Equal(expectedBackup, result.BackupPath);
        Assert.Equal(NoeDbInitializer.BackupFileName(0, Now), Path.GetFileName(result.BackupPath));
        Assert.False(result.Created);
        Assert.Equal(0, result.SchemaVersionBefore);
        Assert.Equal(2, result.SchemaVersionAfter);
        Assert.Equal(AllMigrations, result.AppliedMigrations);
        Assert.True(result.NeedsIncrementalVacuum); // reported, never rebuilt at startup
        Assert.Equal(
            new[] { stalePartial, Path.Combine(BackupDir, older[1]), Path.Combine(BackupDir, older[0]) }.Order(StringComparer.Ordinal),
            result.PrunedBackups.Order(StringComparer.Ordinal));

        // Newest three kept; files that are not pre-migration backups are untouched.
        Assert.Equal(
            new[] { "noe-v0-20250301T000000000Z.db", "noe-v0-20250401T000000000Z.db", "noe-v0-20261218T120000000Z.db" }
                .Concat(foreign).Order(StringComparer.Ordinal),
            Directory.EnumerateFiles(BackupDir).Select(f => Path.GetFileName(f)).Order(StringComparer.Ordinal));

        // The backup is the pre-migration database, intact.
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(expectedBackup, quick: false, CancellationToken.None)).IsOk);
        using (var backup = OpenRaw(expectedBackup, SqliteOpenMode.ReadOnly))
        {
            Assert.Equal("before", Scalar(backup, "SELECT note FROM legacy_marker WHERE id = 1;"));
            Assert.Equal("delete", Scalar(backup, "PRAGMA journal_mode;"));
            Assert.Equal(0L, Scalar(backup, "PRAGMA user_version;"));
            Assert.Equal(0L, Scalar(backup, "SELECT count(*) FROM sqlite_schema WHERE name IN ('queue_items', 'peers', 'noe_schema_meta');"));
        }

        // The live database kept its data and gained the full schema.
        using (var live = OpenRaw(DbPath))
        {
            Assert.Equal("before", Scalar(live, "SELECT note FROM legacy_marker WHERE id = 1;"));
            Assert.Equal(2L, Scalar(live, "PRAGMA user_version;"));
            string companions = string.Join(", ", NoeSchemaMetadata.CompanionStoreTableNames.Select(t => $"'{t}'"));
            Assert.Equal((long)NoeDbContext.DomainTableCount, Scalar(live,
                "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_EF%' ESCAPE '\\' AND name NOT IN ('noe_schema_meta', 'legacy_marker', " + companions + ");"));
        }

        // Re-running does not back up again.
        _time.Advance(TimeSpan.FromHours(1));
        var rerun = await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);
        Assert.Null(rerun.BackupPath);
        Assert.Empty(rerun.PrunedBackups);
        // Still 3 backups + 3 foreign files: no new backup, and reading a backup left no -wal/-shm behind.
        Assert.Equal(6, Directory.EnumerateFiles(BackupDir).Count());
    }

    [Fact]
    public async Task CreateBackupAsync_refuses_to_overwrite_and_PruneBackups_keeps_the_newest_by_timestamp()
    {
        await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);
        string target = Path.Combine(BackupDir, NoeDbInitializer.BackupFileName(1, Now));

        using (var source = OpenRaw(DbPath))
        {
            await NoeDbInitializer.CreateBackupAsync(source, target, CancellationToken.None);
            await Assert.ThrowsAsync<IOException>(() => NoeDbInitializer.CreateBackupAsync(source, target, CancellationToken.None));
        }

        Assert.False(File.Exists(target + ".partial"));
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(target, quick: false, CancellationToken.None)).IsOk);
        using (var copy = OpenRaw(target, SqliteOpenMode.ReadOnly))
        {
            // A backup is one self-contained file: rollback journal, not WAL, so reading it leaves no -wal/-shm behind.
            Assert.Equal("delete", Scalar(copy, "PRAGMA journal_mode;"));
            Assert.Equal(2L, Scalar(copy, "PRAGMA user_version;"));
            Assert.Equal(1L, Scalar(copy, "SELECT count(*) FROM sqlite_schema WHERE name = 'queue_items';"));
        }

        // Version prefix does not decide recency: the timestamp does.
        Assert.Equal([Path.GetFileName(target)], Directory.EnumerateFiles(BackupDir).Select(f => Path.GetFileName(f)));
        foreach (string name in new[] { "noe-v2-20240101T000000000Z.db", "noe-v2-20240101T000000000Z.db-wal", "noe-v1-20250101T000000000Z.db", "noe-v1-20240601T000000000Z.db" })
            await File.WriteAllTextAsync(Path.Combine(BackupDir, name), name);
        var deleted = NoeDbInitializer.PruneBackups(BackupDir, keep: 2);
        Assert.Equal(
            new[] { "noe-v1-20240601T000000000Z.db", "noe-v2-20240101T000000000Z.db", "noe-v2-20240101T000000000Z.db-wal" },
            deleted.Select(f => Path.GetFileName(f)).Order(StringComparer.Ordinal));
        Assert.Equal(
            new[] { "noe-v1-20250101T000000000Z.db", Path.GetFileName(target) }.Order(StringComparer.Ordinal),
            Directory.EnumerateFiles(BackupDir).Select(f => Path.GetFileName(f)).Order(StringComparer.Ordinal));
    }

    // ---- Nullable uniqueness (§5.11) -------------------------------------------------------------------------------

    [Theory]
    [InlineData("secrets", "ux_secrets_global", "ux_secrets_scoped", "scope_id")]
    [InlineData("mcp_servers", "ux_mcp_servers_global", "ux_mcp_servers_scoped", "scope_id")]
    [InlineData("skills", "ux_skills_global", "ux_skills_scoped", "scope_id")]
    [InlineData("provider_instances", "ux_provider_instances_global_name", "ux_provider_instances_project_name", "project_id")]
    [InlineData("provider_accounts", "ux_provider_accounts_shared_ref", "ux_provider_accounts_owner_ref", "owner_user_id")]
    public async Task Nullable_scope_uniqueness_holds_on_both_the_NULL_and_non_NULL_paths_of_the_migrated_database(
        string table, string globalIndex, string scopedIndex, string scopeColumn)
    {
        await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);

        using (var connection = OpenRaw(DbPath))
        {
            Assert.Contains($"WHERE {scopeColumn} IS NULL", IndexSql(connection, table, globalIndex), StringComparison.Ordinal);
            Assert.Contains($"WHERE {scopeColumn} IS NOT NULL", IndexSql(connection, table, scopedIndex), StringComparison.Ordinal);
        }

        var rows = ScopedRows(table);
        await using var db = OpenContext();

        // The same name may exist once globally (NULL scope) and once per scope.
        db.AddRange(rows.Global, rows.ScopeA, rows.ScopeB);
        await db.SaveChangesAsync();
        db.ChangeTracker.Clear();

        // NULL path: a second global row collides (no reliance on SQLite's "NULLs are distinct").
        db.Add(rows.GlobalDuplicate);
        AssertUniqueViolation(await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync()), globalIndex, table);
        db.ChangeTracker.Clear();

        // Non-NULL path: a second row in the same scope collides.
        db.Add(rows.ScopeADuplicate);
        AssertUniqueViolation(await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync()), scopedIndex, table);
        db.ChangeTracker.Clear();

        using var check = OpenRaw(DbPath);
        Assert.Equal(3L, Scalar(check, $"SELECT count(*) FROM {table};"));
        Assert.Equal(1L, Scalar(check, $"SELECT count(*) FROM {table} WHERE {scopeColumn} IS NULL;"));
    }

    // ---- Queue engine (F06) on the migrated database ---------------------------------------------------------------

    [Fact]
    public async Task Queue_dequeue_and_idempotency_plans_use_the_F06_indexes_on_the_migrated_database()
    {
        await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);
        using var connection = OpenRaw(DbPath);

        Assert.Equal(1, Enqueue(connection, seq: 1, priority: 1, orderingKey: "g1", idempotencyKey: "k1"));
        Assert.Equal(1, Enqueue(connection, seq: 2, priority: 9, orderingKey: "g1", idempotencyKey: "k2"));
        Assert.Equal(1, Enqueue(connection, seq: 3, priority: 5, orderingKey: null, idempotencyKey: "k3"));
        // Nullable UNIQUE: a repeated key is a no-op; NULL keys never collide.
        Assert.Equal(0, Enqueue(connection, seq: 4, priority: 0, orderingKey: null, idempotencyKey: "k1"));
        Assert.Equal(1, Enqueue(connection, seq: 5, priority: 0, orderingKey: null, idempotencyKey: null));
        Assert.Equal(1, Enqueue(connection, seq: 6, priority: 0, orderingKey: null, idempotencyKey: null));
        Assert.Equal(5L, Scalar(connection, "SELECT count(*) FROM queue_items;"));

        var dequeue = Explain(connection, QueueSqlStatements.Dequeue, command =>
        {
            command.Parameters.AddWithValue("@owner", "worker-1");
            command.Parameters.AddWithValue("@token", 1L);
            command.Parameters.AddWithValue("@lease_expires_ms", 1000L);
            command.Parameters.AddWithValue("@now", 500L);
            command.Parameters.AddWithValue("@q", "jobs");
            command.Parameters.AddWithValue("@lane", "default");
            command.Parameters.AddWithValue("@batch", 4);
        });
        AssertSearchOnly(dequeue);
        Assert.Contains(dequeue, line => line.StartsWith("SEARCH queue_items USING INTEGER PRIMARY KEY", StringComparison.Ordinal));
        // Candidate rows come from the partial dispatch index, already in (priority DESC, seq) order: no TEMP B-TREE.
        Assert.Contains(dequeue, line => line.StartsWith("SEARCH q USING COVERING INDEX ix_queue_dispatch (queue_name=? AND lane=?)", StringComparison.Ordinal));
        Assert.Contains(dequeue, line => line.StartsWith("SEARCH l USING COVERING INDEX ix_queue_leased", StringComparison.Ordinal));
        Assert.Contains(dequeue, line => line.StartsWith("SEARCH h USING INDEX ix_queue_group_head", StringComparison.Ordinal));

        var idempotency = Explain(connection, QueueSqlStatements.LookupByIdempotencyKey, command =>
        {
            command.Parameters.AddWithValue("@q", "jobs");
            command.Parameters.AddWithValue("@idem", "k1");
        });
        AssertSearchOnly(idempotency);
        Assert.Contains(idempotency, line => line.StartsWith("SEARCH queue_items USING INDEX ux_queue_idem", StringComparison.Ordinal));

        var expiry = Explain(connection, QueueSqlStatements.RecoverExpiredLeases, command => command.Parameters.AddWithValue("@now", 1000L));
        AssertSearchOnly(expiry);
        Assert.Contains(expiry, line => line.Contains("ix_queue_lease_expiry", StringComparison.Ordinal));
    }

    // ---- D05/D06 alignment -----------------------------------------------------------------------------------------

    [Fact]
    public async Task InitialCreate_raw_sql_is_byte_identical_to_D05_queue_sql_and_D06_ui_outbox()
    {
        string queueSqlFile = Path.Combine(FindRepoRoot(), "src", "Noe.Queues", "Sql", "queue.sql");
        byte[] fileBytes = await File.ReadAllBytesAsync(queueSqlFile);

        Assert.Equal(fileBytes, Encoding.UTF8.GetBytes(InitialCreate.QueueSchemaSql));
        Assert.Equal(QueueSchemaSql.SchemaSql, InitialCreate.QueueSchemaSql);
        Assert.Equal(StreamSchemaSql.UiOutboxSchemaSql, InitialCreate.UiOutboxSchemaSql);

        // InitialCreate.Up executes exactly that SQL, after every EF table and index.
        var operations = new InitialCreate().UpOperations;
        var sql = operations.OfType<SqlOperation>().ToList();
        Assert.Equal(3, sql.Count);
        Assert.Equal(InitialCreate.QueueSchemaSql, sql[0].Sql);
        Assert.Equal(InitialCreate.UiOutboxSchemaSql, sql[1].Sql);
        Assert.Contains("PRAGMA user_version = 1;", sql[2].Sql, StringComparison.Ordinal);
        Assert.Contains("INSERT INTO \"noe_schema_meta\"", sql[2].Sql, StringComparison.Ordinal);
        int lastEfOperation = operations.ToList().FindLastIndex(o => o is CreateTableOperation or CreateIndexOperation);
        Assert.True(operations.ToList().IndexOf(sql[0]) > lastEfOperation);
        Assert.Equal(NoeDbContext.EfTableCount, operations.OfType<CreateTableOperation>().Count());
        Assert.Contains(new InitialCreate().DownOperations.OfType<SqlOperation>(), o => o.Sql == InitialCreate.DropRawSchemaSql);
    }

    [Fact]
    public async Task Migrated_raw_tables_match_what_the_D05_and_D06_initializers_create()
    {
        await NewInitializer().InitializeAsync(DbPath, BackupDir, CancellationToken.None);

        await using var reference = new SqliteConnection("Data Source=:memory:");
        await reference.OpenAsync();
        await QueueSchemaInitializer.InitializeAsync(reference);
        await StreamSchemaSql.InitializeUiOutboxAsync(reference);

        const string objects = """
            SELECT type || '|' || name || '|' || tbl_name || '|' || coalesce(sql, '')
            FROM sqlite_schema WHERE tbl_name IN ('queue_items', 'dedupe_receipts', 'ui_outbox') ORDER BY type, name
            """;
        using var migrated = OpenRaw(DbPath);
        var expected = Strings(reference, objects);
        Assert.Equal(
            [
                "index|ix_queue_dispatch", "index|ix_queue_group_head", "index|ix_queue_lease_expiry", "index|ix_queue_leased",
                "index|ix_ui_outbox_pending", "index|ux_queue_idem", "table|dedupe_receipts", "table|queue_items", "table|ui_outbox",
            ],
            expected.Select(o => string.Join('|', o.Split('|').Take(2))));
        Assert.Equal(expected, Strings(migrated, objects));
    }

    // ---- Stream database and DI ------------------------------------------------------------------------------------

    [Fact]
    public async Task EnsureStreamDatabaseInitializedAsync_applies_creation_pragmas_before_the_D06_schema()
    {
        string streamPath = Path.Combine(DataDir, "noe-stream.db");
        var initializer = NewInitializer();
        await initializer.EnsureStreamDatabaseInitializedAsync(streamPath, StreamSchemaSql.InitializeStreamDbAsync, CancellationToken.None);
        await initializer.EnsureStreamDatabaseInitializedAsync(streamPath, StreamSchemaSql.InitializeStreamDbAsync, CancellationToken.None);

        using var connection = OpenRaw(streamPath);
        Assert.Equal(4096L, Scalar(connection, "PRAGMA page_size;"));
        Assert.Equal(2L, Scalar(connection, "PRAGMA auto_vacuum;"));
        Assert.Equal("wal", Scalar(connection, "PRAGMA journal_mode;"));
        Assert.Equal(
            ["presence", "stream_events", "stream_meta"],
            Strings(connection, "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"));
    }

    [Fact]
    public async Task AddNoeData_registers_paths_the_initializer_and_a_read_only_context_factory()
    {
        var services = new ServiceCollection()
            .AddSingleton<TimeProvider>(_time)
            .AddNoeData(DataDir);
        await using var provider = services.BuildServiceProvider();

        var paths = provider.GetRequiredService<NoeDataPaths>();
        Assert.Equal(DbPath, paths.DatabasePath);
        Assert.Equal(Path.Combine(DataDir, "noe-stream.db"), paths.StreamDatabasePath);
        Assert.Equal(BackupDir, paths.BackupDirectory);

        var result = await provider.InitializeNoeDatabaseAsync(CancellationToken.None);
        Assert.True(result.Created);
        Assert.Equal(DbPath, result.DatabasePath);

        var factory = provider.GetRequiredService<IDbContextFactory<NoeDbContext>>();
        await using var db = await factory.CreateDbContextAsync();
        Assert.Equal(QueryTrackingBehavior.NoTracking, db.ChangeTracker.QueryTrackingBehavior);
        Assert.Equal("2", (await db.SchemaMeta.SingleAsync(m => m.Key == NoeSchemaMetadata.SchemaVersionKey)).Value);
        Assert.Equal(0, await db.Threads.CountAsync());

        db.Add(new NoeSchemaMetaEntry { Key = "probe", Value = "x" });
        var error = await Assert.ThrowsAsync<DbUpdateException>(() => db.SaveChangesAsync());
        Assert.Equal(8, Assert.IsType<SqliteException>(error.InnerException).SqliteErrorCode); // SQLITE_READONLY
    }

    // ---- Helpers ---------------------------------------------------------------------------------------------------

    private NoeDbInitializer NewInitializer() => new(timeProvider: _time);

    private NoeDbContext OpenContext() =>
        new(NoeDbContext.CreateOptions(new SqliteConnectionStringBuilder { DataSource = DbPath, Pooling = false }.ToString()));

    private static HashSet<string> ExpectedDomainTables()
    {
        using var db = new NoeDbContext(NoeDbContext.CreateOptions("Data Source=:memory:"));
        return db.Model.GetEntityTypes()
            .Select(e => e.GetTableName()!)
            .Where(t => t != NoeSchemaMetadata.MetaTableName)
            .Concat(NoeSchemaMetadata.RawSqlTableNames)
            .ToHashSet(StringComparer.Ordinal);
    }

    private sealed record ScopedRowSet(object Global, object GlobalDuplicate, object ScopeA, object ScopeB, object ScopeADuplicate);

    private static ScopedRowSet ScopedRows(string table) => table switch
    {
        "secrets" => new(
            Secret("sec-g", null), Secret("sec-g2", null), Secret("sec-a", "proj-1"), Secret("sec-b", "proj-2"), Secret("sec-a2", "proj-1")),
        "mcp_servers" => new(
            Mcp("mcp-g", null), Mcp("mcp-g2", null), Mcp("mcp-a", "proj-1"), Mcp("mcp-b", "proj-2"), Mcp("mcp-a2", "proj-1")),
        "skills" => new(
            Skill("sk-g", null), Skill("sk-g2", null), Skill("sk-a", "proj-1"), Skill("sk-b", "proj-2"), Skill("sk-a2", "proj-1")),
        "provider_instances" => new(
            Instance("pi-g", null), Instance("pi-g2", null), Instance("pi-a", "proj-1"), Instance("pi-b", "proj-2"), Instance("pi-a2", "proj-1")),
        "provider_accounts" => new(
            Account("pa-g", null), Account("pa-g2", null), Account("pa-a", "user-1"), Account("pa-b", "user-2"), Account("pa-a2", "user-1")),
        _ => throw new ArgumentOutOfRangeException(nameof(table), table, null),
    };

    private static SecretEntity Secret(string id, string? scopeId) => new()
    {
        SecretId = id, KeyId = "kg-1", FormatVersion = 1,
        Nonce = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], Ciphertext = [10, 20, 30],
        Tag = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
        AadIdentity = $"{id}|project|{scopeId ?? ""}|TOKEN|1", Scope = "project", ScopeId = scopeId, Name = "TOKEN",
        Version = 1, AuthorityTerm = 1, CreatedAtMs = 1_000, UpdatedAtMs = 1_000,
    };

    private static McpServerEntity Mcp(string id, string? scopeId) => new()
    {
        ServerId = id, Scope = "project", ScopeId = scopeId, Name = "github", Transport = "http",
        Endpoint = "https://mcp.example.local", OriginPeerId = "peer-anchor", AuthorityTerm = 1, HlcPhysicalMs = 1_000,
        CreatedAtMs = 1_000, UpdatedAtMs = 1_000,
    };

    private static SkillEntity Skill(string id, string? scopeId) => new()
    {
        SkillId = id, Origin = "project", ScopeId = scopeId, Name = "review", Digest = "sha256:abc", Permissions = "read",
        IsPrivileged = false, ApprovalState = "approved", OriginPeerId = "peer-anchor", AuthorityTerm = 1, HlcPhysicalMs = 1_000,
        CreatedAtMs = 1_000, UpdatedAtMs = 1_000,
    };

    private static ProviderInstanceEntity Instance(string id, string? projectId) => new()
    {
        InstanceId = id, ProjectId = projectId, Name = "claude", ProviderKind = "claude_code", HarnessParity = "claude_code",
        ConfigJson = "{}", Enabled = true, LwwHlc = Hlc, CreatedAtMs = 1, UpdatedAtMs = 1,
    };

    private static ProviderAccountEntity Account(string id, string? ownerUserId) => new()
    {
        AccountId = id, ProviderKind = "claude_code", DisplayName = id, OwnerUserId = ownerUserId,
        ExternalAccountRef = "acct", AuthKind = "subscription", CreatedAtMs = 1, UpdatedAtMs = 1,
    };

    /// <summary>Asserts a UNIQUE violation whose column list is exactly the key of <paramref name="index"/>.</summary>
    private static void AssertUniqueViolation(DbUpdateException error, string index, string table)
    {
        var sqlite = Assert.IsType<SqliteException>(error.InnerException);
        Assert.Equal(19, sqlite.SqliteErrorCode); // SQLITE_CONSTRAINT
        Assert.Equal(2067, sqlite.SqliteExtendedErrorCode); // SQLITE_CONSTRAINT_UNIQUE

        using var db = new NoeDbContext(NoeDbContext.CreateOptions("Data Source=:memory:"));
        var key = db.Model.GetEntityTypes().SelectMany(e => e.GetIndexes()).Single(i => i.GetDatabaseName() == index);
        var storeObject = Microsoft.EntityFrameworkCore.Metadata.StoreObjectIdentifier.Table(table);
        string columns = string.Join(", ", key.Properties.Cast<Microsoft.EntityFrameworkCore.Metadata.IReadOnlyProperty>().Select(p => $"{table}.{p.GetColumnName(storeObject)}"));
        Assert.Contains($"UNIQUE constraint failed: {columns}'", sqlite.Message, StringComparison.Ordinal);
    }

    private static string IndexSql(SqliteConnection connection, string table, string index)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT sql FROM sqlite_schema WHERE type = 'index' AND name = $name AND tbl_name = $table;";
        command.Parameters.AddWithValue("$name", index);
        command.Parameters.AddWithValue("$table", table);
        var sql = Assert.IsType<string>(command.ExecuteScalar());
        Assert.StartsWith("CREATE UNIQUE INDEX", sql, StringComparison.Ordinal);
        return sql;
    }

    private static int Enqueue(SqliteConnection connection, long seq, int priority, string? orderingKey, string? idempotencyKey)
    {
        string payload = $"{{\"n\":{seq}}}";
        using var command = connection.CreateCommand();
        command.CommandText = QueueSqlStatements.Enqueue;
        command.Parameters.AddWithValue("@seq", seq);
        command.Parameters.AddWithValue("@q", "jobs");
        command.Parameters.AddWithValue("@lane", "default");
        command.Parameters.AddWithValue("@prio", priority);
        command.Parameters.AddWithValue("@okey", (object?)orderingKey ?? DBNull.Value);
        command.Parameters.AddWithValue("@idem", (object?)idempotencyKey ?? DBNull.Value);
        command.Parameters.AddWithValue("@payload", payload);
        command.Parameters.AddWithValue("@digest", SHA256.HashData(Encoding.UTF8.GetBytes(payload)));
        command.Parameters.AddWithValue("@visible", 0L);
        command.Parameters.AddWithValue("@max", 8);
        command.Parameters.AddWithValue("@term", 1L);
        command.Parameters.AddWithValue("@actor", DBNull.Value);
        command.Parameters.AddWithValue("@runAs", DBNull.Value);
        command.Parameters.AddWithValue("@corr", DBNull.Value);
        command.Parameters.AddWithValue("@now", 100L);
        int returned = 0;
        using var reader = command.ExecuteReader();
        while (reader.Read())
            returned++;
        return returned;
    }

    private static List<string> Explain(SqliteConnection connection, string sql, Action<SqliteCommand> bind)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "EXPLAIN QUERY PLAN " + sql;
        bind(command);
        var lines = new List<string>();
        using var reader = command.ExecuteReader();
        while (reader.Read())
            lines.Add(reader.GetString(3));
        return lines;
    }

    private static void AssertSearchOnly(IReadOnlyList<string> plan)
    {
        Assert.NotEmpty(plan);
        Assert.Contains(plan, line => line.StartsWith("SEARCH ", StringComparison.Ordinal));
        Assert.DoesNotContain(plan, line => line.Contains("SCAN ", StringComparison.Ordinal));
        Assert.DoesNotContain(plan, line => line.Contains("TEMP B-TREE", StringComparison.Ordinal));
    }

    private static SqliteConnection OpenRaw(string path, SqliteOpenMode mode = SqliteOpenMode.ReadWriteCreate)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = path, Mode = mode, Pooling = false }.ToString());
        connection.Open();
        return connection;
    }

    private static object? Scalar(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    private static void Execute(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    private static List<string> Strings(SqliteConnection connection, string sql) =>
        Rows(connection, sql).Select(r => (string)r[0]!).ToList();

    private static List<object?[]> Rows(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        using var reader = command.ExecuteReader();
        var rows = new List<object?[]>();
        while (reader.Read())
        {
            var row = new object?[reader.FieldCount];
            for (int i = 0; i < row.Length; i++)
                row[i] = reader.IsDBNull(i) ? null : reader.GetValue(i);
            rows.Add(row);
        }

        return rows;
    }

    private static byte[] HashFile(string path) => SHA256.HashData(File.ReadAllBytes(path));

    private static string FindRepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir is not null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
                return dir.FullName;
        }

        throw new InvalidOperationException("Could not locate the repository root (Noe.slnx).");
    }
}
