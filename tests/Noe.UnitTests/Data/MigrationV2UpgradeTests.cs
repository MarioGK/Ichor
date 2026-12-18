using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Time.Testing;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Ledger;

namespace Noe.UnitTests.Data;

/// <summary>
/// R-REAUTH2 H3: upgrading a schema v1 <c>noe.db</c> to v2 (<c>AddAlignedStoreColumns</c>) when a store initializer
/// (<see cref="LedgerSchemaInitializer"/>) already added some v2 columns before <see cref="NoeDbInitializer"/> migrated it.
/// SQLite refuses a duplicate <c>ADD COLUMN</c>, and the <c>inbox_receipts</c> rebuild copies only the v1 columns, so the
/// initializer sets the pre-added columns aside and restores their values around the migration.
/// </summary>
public sealed class MigrationV2UpgradeTests : IDisposable
{
    private const string InitialCreateId = "20261218000001_InitialCreate";
    private const string AddAlignedStoreColumnsId = "20261218000002_AddAlignedStoreColumns";
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 18, 0, 0, TimeSpan.Zero);
    private static readonly string[] V2Tables = ["effects", "inbox_receipts", "provider_grants"];
    private static readonly string PayloadDigest = new('d', 64);

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-v2-upgrade-");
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

    [Fact]
    public async Task V1_database_already_opened_by_the_ledger_upgrades_to_v2_and_keeps_every_pre_added_value()
    {
        await CreateV1DatabaseAsync();
        await RunLedgerSchemaInitializerAsync();

        using (var v1 = OpenRaw(DbPath))
        {
            // The ledger added the v2 columns to the v1 tables: exactly what made AddAlignedStoreColumns fail before.
            Assert.Equal(1L, Scalar(v1, "PRAGMA user_version;"));
            Assert.Equal(2L, Scalar(v1, "SELECT count(*) FROM pragma_table_info('effects') WHERE name IN ('payload_digest', 'external_idempotency_key');"));
            Assert.Equal(2L, Scalar(v1, "SELECT count(*) FROM pragma_table_info('inbox_receipts') WHERE name IN ('status', 'expires_at_ms');"));

            // A store may also have added provider_grants.project_id; it must not break the upgrade either.
            Execute(v1, "ALTER TABLE provider_grants ADD COLUMN project_id TEXT;");
            InsertV1Rows(v1, withV2Values: true);
        }

        var result = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);

        Assert.Equal([AddAlignedStoreColumnsId], result.AppliedMigrations);
        Assert.Equal(1, result.SchemaVersionBefore);
        Assert.Equal(2, result.SchemaVersionAfter);
        Assert.NotNull(result.BackupPath);

        using (var v2 = OpenRaw(DbPath))
        {
            AssertPreAddedValuesKept(v2);
            AssertNoCarryLeftovers(v2);
            Assert.Equal("ok", Scalar(v2, "PRAGMA integrity_check;"));
        }

        // The pre-migration backup still holds the database exactly as the ledger left it.
        using (var backup = OpenRaw(result.BackupPath!, SqliteOpenMode.ReadOnly))
        {
            Assert.Equal(1L, Scalar(backup, "PRAGMA user_version;"));
            Assert.Equal(["processed", 999_999L], Row(backup, "SELECT status, expires_at_ms FROM inbox_receipts WHERE delivery_id = 'd-ledger';"));
        }

        // The upgraded tables have the exact shape a fresh v2 database has.
        await AssertSameV2TableShapesAsFreshDatabaseAsync();
        await using (var db = OpenContext())
            Assert.False(db.Database.HasPendingModelChanges());

        // Idempotent afterwards, and the ledger reopens the upgraded database without changes.
        _time.Advance(TimeSpan.FromMinutes(1));
        var rerun = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Assert.Empty(rerun.AppliedMigrations);
        Assert.Null(rerun.BackupPath);
        await RunLedgerSchemaInitializerAsync();
        using (var reopened = OpenRaw(DbPath))
            AssertPreAddedValuesKept(reopened);
    }

    [Fact]
    public async Task Clean_v1_database_and_brand_new_database_still_migrate()
    {
        await CreateV1DatabaseAsync();
        using (var v1 = OpenRaw(DbPath))
            InsertV1Rows(v1, withV2Values: false);

        var upgraded = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Assert.Equal([AddAlignedStoreColumnsId], upgraded.AppliedMigrations);
        using (var v2 = OpenRaw(DbPath))
        {
            Assert.Equal(2L, Scalar(v2, "PRAGMA user_version;"));
            Assert.Equal([null, null], Row(v2, "SELECT status, expires_at_ms FROM inbox_receipts WHERE delivery_id = 'd-ledger';"));
            Assert.Equal(["wh-1", "push", 7L], Row(v2, "SELECT webhook_id, event_name, authority_term FROM inbox_receipts WHERE delivery_id = 'd-ledger';"));
            Assert.Equal([null, null], Row(v2, "SELECT payload_digest, external_idempotency_key FROM effects WHERE effect_id = 'eff-1';"));
            AssertNoCarryLeftovers(v2);
        }

        await AssertSameV2TableShapesAsFreshDatabaseAsync();

        var freshPath = Path.Combine(_root.FullName, "fresh", "noe.db");
        var fresh = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(freshPath, Path.Combine(_root.FullName, "fresh", "backups"));
        Assert.True(fresh.Created);
        Assert.Equal([InitialCreateId, AddAlignedStoreColumnsId], fresh.AppliedMigrations);
        Assert.Null(fresh.BackupPath);
    }

    [Fact]
    public async Task Migrating_down_to_v1_then_letting_the_ledger_run_then_up_again_keeps_the_values()
    {
        var created = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Assert.Equal([InitialCreateId, AddAlignedStoreColumnsId], created.AppliedMigrations);

        await using (var db = OpenContext())
            await db.GetService<IMigrator>().MigrateAsync(InitialCreateId);
        using (var down = OpenRaw(DbPath))
        {
            Assert.Equal(1L, Scalar(down, "PRAGMA user_version;"));
            Assert.Equal(0L, Scalar(down, "SELECT count(*) FROM pragma_table_info('inbox_receipts') WHERE name IN ('status', 'expires_at_ms');"));
        }

        // An older build's ledger re-adds the v2 columns to the downgraded database and writes them.
        await RunLedgerSchemaInitializerAsync();
        using (var v1 = OpenRaw(DbPath))
            InsertV1Rows(v1, withV2Values: true);

        _time.Advance(TimeSpan.FromMinutes(1));
        var up = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Assert.Equal([AddAlignedStoreColumnsId], up.AppliedMigrations);
        using var v2 = OpenRaw(DbPath);
        AssertPreAddedValuesKept(v2, withProjectId: false);
        AssertNoCarryLeftovers(v2);
        Assert.Equal("ok", Scalar(v2, "PRAGMA integrity_check;"));
    }

    [Fact]
    public async Task An_upgrade_interrupted_after_setting_columns_aside_is_completed_at_the_next_start()
    {
        await CreateV1DatabaseAsync();
        await RunLedgerSchemaInitializerAsync();
        using (var v1 = OpenRaw(DbPath))
        {
            InsertV1Rows(v1, withV2Values: true);

            // Exactly what the set-aside step commits before AddAlignedStoreColumns runs: the migration then failed.
            Execute(v1, """
                ALTER TABLE effects RENAME COLUMN payload_digest TO __noe_v2_carry_payload_digest;
                ALTER TABLE effects RENAME COLUMN external_idempotency_key TO __noe_v2_carry_external_idempotency_key;
                CREATE TABLE "__noe_v2_carry_inbox_receipts" (
                    "source" TEXT NOT NULL, "delivery_id" TEXT NOT NULL, "status" TEXT NULL, "expires_at_ms" INTEGER NULL,
                    PRIMARY KEY ("source", "delivery_id"));
                INSERT INTO "__noe_v2_carry_inbox_receipts" SELECT source, delivery_id, status, expires_at_ms FROM inbox_receipts;
                ALTER TABLE inbox_receipts DROP COLUMN status;
                ALTER TABLE inbox_receipts DROP COLUMN expires_at_ms;
                """);
        }

        var result = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);

        Assert.Equal([AddAlignedStoreColumnsId], result.AppliedMigrations);
        using var v2 = OpenRaw(DbPath);
        AssertPreAddedValuesKept(v2, withProjectId: false);
        AssertNoCarryLeftovers(v2);
    }

    // ---- Helpers -----------------------------------------------------------------------------------------------

    private async Task CreateV1DatabaseAsync()
    {
        Directory.CreateDirectory(DataDir);
        await using var db = OpenContext();
        await db.GetService<IMigrator>().MigrateAsync(InitialCreateId);
    }

    /// <summary>Runs the D07 ledger's schema initializer on <c>noe.db</c> through a real writer, as a node start does.</summary>
    private async Task RunLedgerSchemaInitializerAsync()
    {
        await using var writer = new MainSqliteWriterActor(DbPath, new CommitNotifier());
        await new LedgerSchemaInitializer(writer).InitializeAsync();
    }

    private static void InsertV1Rows(SqliteConnection connection, bool withV2Values)
    {
        Execute(connection, """
            INSERT INTO inbox_receipts (source, delivery_id, webhook_id, event_name, payload_digest, payload_ref, content_length,
                signature_verified, event_id, origin_effect_id, authority_term, received_at_ms)
            VALUES ('ledger', 'd-ledger', 'wh-1', 'push', 'digest-1', NULL, 1, 1, NULL, NULL, 7, 1000),
                   ('ledger', 'd-plain', 'wh-2', 'push', 'digest-2', NULL, 2, 1, NULL, NULL, 7, 2000);
            INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, attempts, payload_json,
                correlation_id, created_at_ms, updated_at_ms)
            VALUES ('eff-1', 'merge:repo:1', 'github.merge', 'proj-1', 'planned', 1, 0, '{}', 'corr-1', 1, 1);
            """);

        if (!withV2Values)
            return;

        Execute(connection, $"""
            UPDATE inbox_receipts SET status = 'processed', expires_at_ms = 999999 WHERE delivery_id = 'd-ledger';
            UPDATE effects SET payload_digest = '{PayloadDigest}', external_idempotency_key = 'merge:repo:1' WHERE effect_id = 'eff-1';
            """);
        if (Scalar(connection, "SELECT count(*) FROM pragma_table_info('provider_grants') WHERE name = 'project_id';") is 1L)
        {
            Execute(connection, """
                INSERT INTO provider_grants (grant_id, provider_account_id, owner_user_id, grantee, scope, project_id, created_at_ms)
                VALUES ('grant-1', 'pa-1', 'u-1', 'workspace:w-1', 'use', 'proj-1', 1);
                """);
        }
    }

    private static void AssertPreAddedValuesKept(SqliteConnection connection, bool withProjectId = true)
    {
        Assert.Equal(2L, Scalar(connection, "PRAGMA user_version;"));
        Assert.Equal(["processed", 999_999L], Row(connection, "SELECT status, expires_at_ms FROM inbox_receipts WHERE delivery_id = 'd-ledger';"));
        Assert.Equal([null, null], Row(connection, "SELECT status, expires_at_ms FROM inbox_receipts WHERE delivery_id = 'd-plain';"));
        Assert.Equal(["wh-1", "push", "digest-1", 1L, 1L, 7L, 1000L], Row(connection, """
            SELECT webhook_id, event_name, payload_digest, content_length, signature_verified, authority_term, received_at_ms
            FROM inbox_receipts WHERE delivery_id = 'd-ledger';
            """));
        Assert.Equal([PayloadDigest, "merge:repo:1"], Row(connection, "SELECT payload_digest, external_idempotency_key FROM effects WHERE effect_id = 'eff-1';"));
        if (withProjectId)
            Assert.Equal("proj-1", Scalar(connection, "SELECT project_id FROM provider_grants WHERE grant_id = 'grant-1';"));
    }

    private static void AssertNoCarryLeftovers(SqliteConnection connection)
    {
        Assert.Equal(0L, Scalar(connection, "SELECT count(*) FROM sqlite_schema WHERE name LIKE '\\_\\_noe\\_v2\\_carry%' ESCAPE '\\';"));
        foreach (string table in V2Tables)
        {
            Assert.Equal(0L, Scalar(connection,
                $"SELECT count(*) FROM pragma_table_info('{table}') WHERE name LIKE '\\_\\_noe\\_v2\\_carry%' ESCAPE '\\';"));
        }
    }

    /// <summary>The upgraded v2 tables have the columns (order, type, nullability, default, key) of a brand-new v2 database.</summary>
    private async Task AssertSameV2TableShapesAsFreshDatabaseAsync()
    {
        var referencePath = Path.Combine(_root.FullName, "reference-" + Guid.NewGuid().ToString("N"), "noe.db");
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(referencePath, Path.Combine(Path.GetDirectoryName(referencePath)!, "backups"));

        using var reference = OpenRaw(referencePath, SqliteOpenMode.ReadOnly);
        using var upgraded = OpenRaw(DbPath, SqliteOpenMode.ReadOnly);
        foreach (string table in V2Tables)
        {
            string shape = $"""SELECT name, type, "notnull", dflt_value, pk FROM pragma_table_info('{table}') ORDER BY cid""";
            Assert.Equal(Rows(reference, shape), Rows(upgraded, shape));
        }
    }

    private NoeDbContext OpenContext() =>
        new(NoeDbContext.CreateOptions(new SqliteConnectionStringBuilder { DataSource = DbPath, Pooling = false }.ToString()));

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
        var value = command.ExecuteScalar();
        return value is DBNull ? null : value;
    }

    private static object?[] Row(SqliteConnection connection, string sql) => Assert.Single(Rows(connection, sql));

    private static void Execute(SqliteConnection connection, string sql)
    {
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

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
}
