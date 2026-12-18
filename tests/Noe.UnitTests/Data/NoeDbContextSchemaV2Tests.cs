using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.EntityFrameworkCore.Migrations.Operations;
using Microsoft.Extensions.Time.Testing;
using Noe.Authority.ModeA;
using Noe.Data;
using Noe.Data.Entities;
using Noe.Data.Migrations;
using Noe.GitHub.Ingress;
using Noe.Ledger;

namespace Noe.UnitTests.Data;

/// <summary>
/// FX-SQL-1 / RSEC-H1: schema v2 (<c>AddAlignedStoreColumns</c>) on fresh and upgraded databases, its <c>Down</c>, and
/// RDUR-L1: cleanup of interrupted pre-migration backups and their SQLite sidecars.
/// </summary>
public sealed class NoeDbContextSchemaV2Tests : IDisposable
{
    private const string InitialCreateId = "20261218000001_InitialCreate";
    private const string AddAlignedStoreColumnsId = "20261218000002_AddAlignedStoreColumns";
    private static readonly DateTimeOffset Now = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);

    private static readonly string[] V1InboxColumns =
    [
        "source", "delivery_id", "webhook_id", "event_name", "payload_digest", "payload_ref", "content_length",
        "signature_verified", "event_id", "origin_effect_id", "authority_term", "received_at_ms",
    ];

    private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-fx-sql-1-");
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

    // ---- FX-SQL-1: fresh database ------------------------------------------------------------------------------

    [Fact]
    public async Task Fresh_database_gets_v2_columns_inbox_defaults_companion_tables_and_no_pending_model_changes()
    {
        var result = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Assert.Equal([InitialCreateId, AddAlignedStoreColumnsId], result.AppliedMigrations);
        Assert.Equal(NoeSchemaMetadata.CurrentSchemaVersion, result.SchemaVersionAfter);
        Assert.Equal(2, NoeSchemaMetadata.CurrentSchemaVersion);

        await using (var db = OpenContext())
            Assert.False(db.Database.HasPendingModelChanges());

        using var connection = OpenRaw(DbPath);
        Assert.Equal(2L, Scalar(connection, "PRAGMA user_version;"));
        Assert.Equal("2", Scalar(connection, "SELECT value FROM noe_schema_meta WHERE key = 'schema_version';"));
        AssertV2Columns(connection);

        // Every companion store table exists, created from the stores' own STRICT DDL.
        var strict = Rows(connection, $"SELECT name, strict FROM pragma_table_list WHERE name IN ({Quoted(NoeSchemaMetadata.CompanionStoreTableNames)}) ORDER BY name");
        Assert.Equal(NoeSchemaMetadata.CompanionStoreTableNames.Order(StringComparer.Ordinal), strict.Select(r => (string)r[0]!));
        Assert.All(strict, r => Assert.Equal(1L, r[1]));

        AssertLedgerAndWebhookInserts(connection);
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(DbPath, quick: false)).IsOk);
    }

    [Fact]
    public async Task Provider_grant_project_id_effect_columns_and_inbox_status_round_trip_through_ef_core()
    {
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);

        await using (var db = OpenContext())
        {
            db.ProviderGrants.Add(new ProviderGrantEntity
            {
                GrantId = "grant-p", ProviderAccountId = "pa-1", OwnerUserId = "u-1", Grantee = "workspace:w-1",
                Scope = "use", ProjectId = "proj-1", CreatedAtMs = 1_000,
            });
            db.ProviderGrants.Add(new ProviderGrantEntity
            {
                GrantId = "grant-g", ProviderAccountId = "pa-1", OwnerUserId = "u-1", Grantee = "user:u-2", Scope = "use", CreatedAtMs = 1_000,
            });
            db.Effects.Add(new EffectEntity
            {
                EffectId = "eff-1", IntentKey = "merge:repo:1", EffectKind = "github.merge", ProjectId = "proj-1",
                PlannedTerm = 3, PayloadJson = "{}", CorrelationId = "corr-1", CreatedAtMs = 1, UpdatedAtMs = 1,
                PayloadDigest = new string('a', 64), ExternalIdempotencyKey = "merge:repo:1",
            });
            db.InboxReceipts.Add(new InboxReceiptEntity
            {
                Source = "ledger", DeliveryId = "d-ef", PayloadDigest = "digest", ReceivedAtMs = 5, Status = "accepted", ExpiresAtMs = 99,
            });
            await db.SaveChangesAsync();
        }

        await using (var db = OpenContext())
        {
            Assert.Equal("proj-1", (await db.ProviderGrants.SingleAsync(g => g.GrantId == "grant-p")).ProjectId);
            Assert.Null((await db.ProviderGrants.SingleAsync(g => g.GrantId == "grant-g")).ProjectId);
            var effect = await db.Effects.SingleAsync();
            Assert.Equal(new string('a', 64), effect.PayloadDigest);
            Assert.Equal("merge:repo:1", effect.ExternalIdempotencyKey);
            var receipt = await db.InboxReceipts.SingleAsync();
            Assert.Equal(("accepted", 99L, "", "", 0L, false, 0L),
                (receipt.Status, receipt.ExpiresAtMs, receipt.WebhookId, receipt.EventName, receipt.ContentLength, receipt.SignatureVerified, receipt.AuthorityTerm));
        }

        // The multiplayer store's provider_grants upsert (RSEC-H1) now persists project_id on the migrated schema.
        using var connection = OpenRaw(DbPath);
        Execute(connection, """
            INSERT INTO provider_grants
              (grant_id, provider_account_id, owner_user_id, grantee, scope, project_id, created_at_ms, expires_at_ms, revoked_at_ms)
            VALUES ('grant-raw', 'pa-2', 'u-1', 'workspace:w-1', 'use', 'proj-2', 1, NULL, NULL)
            ON CONFLICT (grant_id) DO UPDATE SET project_id = excluded.project_id;
            """);
        Assert.Equal("proj-2", Scalar(connection, "SELECT project_id FROM provider_grants WHERE grant_id = 'grant-raw';"));
    }

    // ---- FX-SQL-1: v1 -> v2 upgrade ----------------------------------------------------------------------------

    [Fact]
    public async Task Upgrading_a_v1_database_keeps_every_row_backs_up_first_and_adds_the_v2_schema()
    {
        await CreateV1DatabaseAsync();
        using (var v1 = OpenRaw(DbPath))
        {
            Assert.Equal(1L, Scalar(v1, "PRAGMA user_version;"));
            Execute(v1, """
                INSERT INTO inbox_receipts (source, delivery_id, webhook_id, event_name, payload_digest, payload_ref, content_length,
                    signature_verified, event_id, origin_effect_id, authority_term, received_at_ms)
                VALUES ('github', 'd-1', 'wh-1', 'pull_request', 'digest-1', 'blob/1', 42, 1, 'evt-1', NULL, 7, 1000);
                INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, attempts, payload_json,
                    correlation_id, created_at_ms, updated_at_ms)
                VALUES ('eff-1', 'intent-1', 'github.merge', 'proj-1', 'planned', 1, 0, '{}', 'corr-1', 1000, 1000);
                INSERT INTO provider_grants (grant_id, provider_account_id, owner_user_id, grantee, scope, created_at_ms)
                VALUES ('g-1', 'pa-1', 'u-1', 'workspace:w-1', 'use', 1000);
                CREATE TABLE IF NOT EXISTS authority_local_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                ) STRICT, WITHOUT ROWID;
                INSERT INTO authority_local_state (key, value) VALUES ('local_peer_id', 'peer-a');
                """);
        }

        var result = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);

        Assert.Equal(1, result.SchemaVersionBefore);
        Assert.Equal(2, result.SchemaVersionAfter);
        Assert.Equal([AddAlignedStoreColumnsId], result.AppliedMigrations);
        Assert.NotNull(result.BackupPath);
        Assert.Equal(NoeDbInitializer.BackupFileName(1, Now), Path.GetFileName(result.BackupPath));
        using (var backup = OpenRaw(result.BackupPath, SqliteOpenMode.ReadOnly))
        {
            Assert.Equal(1L, Scalar(backup, "PRAGMA user_version;"));
            Assert.Equal(0L, Scalar(backup, "SELECT count(*) FROM pragma_table_info('provider_grants') WHERE name = 'project_id';"));
        }

        using var connection = OpenRaw(DbPath);
        Assert.Equal(2L, Scalar(connection, "PRAGMA user_version;"));
        Assert.Equal("2", Scalar(connection, "SELECT value FROM noe_schema_meta WHERE key = 'schema_version';"));
        Assert.Equal(2L, Scalar(connection, "SELECT count(*) FROM __EFMigrationsHistory;"));
        AssertV2Columns(connection);

        // v1 rows survive the inbox_receipts rebuild and the added columns, with NULL in the new columns.
        Assert.Equal(
            ["github", "d-1", "wh-1", "pull_request", "digest-1", "blob/1", 42L, 1L, "evt-1", null, 7L, 1000L, null, null],
            Rows(connection, "SELECT * FROM inbox_receipts;").Single());
        Assert.Equal(["planned", null, null],
            Rows(connection, "SELECT effect_state, payload_digest, external_idempotency_key FROM effects WHERE effect_id = 'eff-1';").Single());
        Assert.Null(Scalar(connection, "SELECT project_id FROM provider_grants WHERE grant_id = 'g-1';"));
        // A companion table a store created before the upgrade is kept as is (CREATE TABLE IF NOT EXISTS).
        Assert.Equal("peer-a", Scalar(connection, "SELECT value FROM authority_local_state WHERE key = 'local_peer_id';"));
        Assert.Equal(["ix_inbox_receipts_received_at", "ix_inbox_receipts_webhook_id"],
            Strings(connection, "SELECT name FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'inbox_receipts' AND sql IS NOT NULL ORDER BY name"));

        AssertLedgerAndWebhookInserts(connection);
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(DbPath, quick: false)).IsOk);
        await using (var db = OpenContext())
            Assert.Empty(await db.Database.GetPendingMigrationsAsync());
    }

    [Fact]
    public async Task Down_reverts_to_the_exact_v1_schema_and_the_database_upgrades_again()
    {
        await CreateV1DatabaseAsync();
        List<object?[]> v1InboxShape;
        List<string> v1Indexes;
        using (var v1 = OpenRaw(DbPath))
        {
            v1InboxShape = Rows(v1, "SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('inbox_receipts') ORDER BY cid");
            v1Indexes = Strings(v1, "SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name");
        }

        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        using (var v2 = OpenRaw(DbPath))
        {
            Execute(v2, """
                INSERT INTO inbox_receipts (source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms)
                VALUES ('ledger', 'd-1', 'digest-1', 'accepted', 10, 20);
                """);
        }

        await using (var db = OpenContext())
            await db.GetService<IMigrator>().MigrateAsync(InitialCreateId);

        using (var down = OpenRaw(DbPath))
        {
            Assert.Equal(1L, Scalar(down, "PRAGMA user_version;"));
            Assert.Equal("1", Scalar(down, "SELECT value FROM noe_schema_meta WHERE key = 'schema_version';"));
            Assert.Equal([InitialCreateId], Strings(down, "SELECT MigrationId FROM __EFMigrationsHistory"));
            Assert.Equal(v1InboxShape, Rows(down, "SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('inbox_receipts') ORDER BY cid"));
            Assert.Equal(v1Indexes, Strings(down, "SELECT name FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL ORDER BY name"));
            Assert.Equal(0L, Scalar(down, "SELECT count(*) FROM pragma_table_info('provider_grants') WHERE name = 'project_id';"));
            Assert.Equal(0L, Scalar(down, "SELECT count(*) FROM pragma_table_info('effects') WHERE name IN ('payload_digest', 'external_idempotency_key');"));
            Assert.Equal(0L, Scalar(down, $"SELECT count(*) FROM sqlite_schema WHERE name IN ({Quoted(NoeSchemaMetadata.CompanionStoreTableNames)});"));
            // The row written through the v2 defaults keeps its v1 columns.
            Assert.Equal(["ledger", "d-1", "", "", "digest-1", null, 0L, 0L, null, null, 0L, 10L],
                Rows(down, "SELECT * FROM inbox_receipts;").Single());
            Assert.Equal("ok", Scalar(down, "PRAGMA integrity_check;"));
        }

        _time.Advance(TimeSpan.FromMinutes(1));
        var again = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Assert.Equal(1, again.SchemaVersionBefore);
        Assert.Equal(2, again.SchemaVersionAfter);
        Assert.Equal([AddAlignedStoreColumnsId], again.AppliedMigrations);
        using var upgraded = OpenRaw(DbPath);
        AssertV2Columns(upgraded);
    }

    // ---- FX-SQL-1: migration shape -----------------------------------------------------------------------------

    [Fact]
    public void AddAlignedStoreColumns_runs_in_one_transaction_and_copies_the_companion_ddl_verbatim()
    {
        // Verbatim, frozen copies of the stores' DDL.
        Assert.Contains(AddAlignedStoreColumns.AuthorityCompanionSchemaSql, ModeAAuthoritySchemaSql.Create, StringComparison.Ordinal);
        Assert.Contains(AddAlignedStoreColumns.HandlerCallsSchemaSql, LedgerSchemaSql.Create, StringComparison.Ordinal);
        Assert.Equal(GitHubIngressSchemaSql.Create, AddAlignedStoreColumns.GitHubInboxDeliveriesSchemaSql);
        Assert.DoesNotContain("queue_items", AddAlignedStoreColumns.CompanionSchemaSql, StringComparison.Ordinal);
        Assert.DoesNotContain("dedupe_receipts", AddAlignedStoreColumns.CompanionSchemaSql, StringComparison.Ordinal);
        Assert.DoesNotContain("ui_outbox", AddAlignedStoreColumns.CompanionSchemaSql, StringComparison.Ordinal);

        // No EF Core AlterColumn: its SQLite table rebuild commits around PRAGMA foreign_keys, splitting the migration.
        var up = new AddAlignedStoreColumns().UpOperations;
        Assert.DoesNotContain(up, o => o is AlterColumnOperation);
        var sql = up.OfType<SqlOperation>().Select(o => o.Sql).ToList();
        Assert.Equal(AddAlignedStoreColumns.InboxReceiptsV2RebuildSql, sql[0]);
        Assert.Contains("PRAGMA user_version = 2;", sql[^1], StringComparison.Ordinal);
        Assert.Contains(new AddAlignedStoreColumns().DownOperations.OfType<SqlOperation>(), o => o.Sql.Contains("PRAGMA user_version = 1;", StringComparison.Ordinal));

        using var db = new NoeDbContext(NoeDbContext.CreateOptions("Data Source=:memory:"));
        var migrator = db.GetService<IMigrator>();
        foreach (var script in new[]
                 {
                     migrator.GenerateScript(InitialCreateId, AddAlignedStoreColumnsId),
                     migrator.GenerateScript(AddAlignedStoreColumnsId, InitialCreateId),
                 })
        {
            Assert.Equal(1, CountOccurrences(script, "BEGIN TRANSACTION;"));
            Assert.DoesNotContain("PRAGMA foreign_keys", script, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task Migrated_companion_tables_match_what_the_store_initializers_create()
    {
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);

        await using var reference = new SqliteConnection("Data Source=:memory:");
        await reference.OpenAsync();
        foreach (string ddl in new[] { ModeAAuthoritySchemaSql.Create, LedgerSchemaSql.Create, GitHubIngressSchemaSql.Create })
            Execute(reference, ddl);

        string objects = $"""
            SELECT type || '|' || name || '|' || coalesce(sql, '')
            FROM sqlite_schema WHERE tbl_name IN ({Quoted(NoeSchemaMetadata.CompanionStoreTableNames)}) ORDER BY type, name
            """;
        using var migrated = OpenRaw(DbPath);
        var expected = Strings(reference, objects);
        Assert.Equal(NoeSchemaMetadata.CompanionStoreTableNames.Count, expected.Count(o => o.StartsWith("table|", StringComparison.Ordinal)));
        Assert.Contains(expected, o => o.StartsWith("index|ix_handler_calls_run|", StringComparison.Ordinal));
        Assert.Contains(expected, o => o.StartsWith("index|ix_github_inbox_deliveries_received|", StringComparison.Ordinal));
        Assert.Equal(expected, Strings(migrated, objects));
    }

    // ---- RDUR-L1: partial backups and sidecars -----------------------------------------------------------------

    [Fact]
    public async Task CreateBackupAsync_removes_the_partial_file_and_every_sidecar_on_success_and_on_failure()
    {
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Directory.CreateDirectory(BackupDir);
        string target = Path.Combine(BackupDir, NoeDbInitializer.BackupFileName(2, Now));
        string partial = target + ".partial";

        // A failed backup (here: cancelled before the copy) leaves neither the partial file nor any sidecar.
        foreach (string suffix in new[] { "", "-wal", "-shm", "-journal" })
            await File.WriteAllTextAsync(partial + suffix, "stale");
        using (var source = OpenRaw(DbPath))
        {
            await Assert.ThrowsAnyAsync<OperationCanceledException>(
                () => NoeDbInitializer.CreateBackupAsync(source, target, new CancellationToken(canceled: true)));
        }

        Assert.Empty(Directory.EnumerateFiles(BackupDir));

        // A successful backup leaves only the backup itself, even when stale partial sidecars were lying around.
        await File.WriteAllTextAsync(partial + "-shm", "stale");
        await File.WriteAllTextAsync(partial + "-journal", "stale");
        using (var source = OpenRaw(DbPath))
            await NoeDbInitializer.CreateBackupAsync(source, target);

        Assert.Equal([Path.GetFileName(target)], Directory.EnumerateFiles(BackupDir).Select(Path.GetFileName));
        Assert.True((await NoeDbInitializer.CheckIntegrityAsync(target, quick: false)).IsOk);

        // DeleteDatabaseFiles removes a database with whatever sidecars it has, and is idempotent.
        await File.WriteAllTextAsync(target + "-journal", "hot");
        Assert.Equal([target, target + "-journal"], NoeDbInitializer.DeleteDatabaseFiles(target));
        Assert.Empty(NoeDbInitializer.DeleteDatabaseFiles(target));
        Assert.Empty(Directory.EnumerateFiles(BackupDir));
    }

    [Fact]
    public async Task InitializeAsync_scavenges_interrupted_backups_and_orphaned_sidecars_at_every_startup()
    {
        await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);
        Directory.CreateDirectory(BackupDir);

        string[] leftovers =
        [
            "noe-v1-20250101T000000000Z.db.partial",
            "noe-v1-20250101T000000000Z.db.partial-wal",
            "noe-v1-20250101T000000000Z.db.partial-shm",
            "noe-v1-20250101T000000000Z.db.partial-journal",
            "noe-v1-20250102T000000000Z.db.partial-wal", // sidecar of a partial already removed
            "noe-v1-20250201T000000000Z.db-wal",         // sidecar of a backup that no longer exists
            "noe-v1-20250201T000000000Z.db-journal",
        ];
        string[] kept =
        [
            "noe-v1-20250301T000000000Z.db",
            "noe-v1-20250301T000000000Z.db-wal", // its backup still exists
            "manual-snapshot.db.partial-wal",
            "noe-v1-not-a-timestamp.db-wal",
            "notes.txt",
        ];
        foreach (string name in leftovers.Concat(kept))
            await File.WriteAllTextAsync(Path.Combine(BackupDir, name), name);

        // No migration is pending: startup still scavenges, and only leftovers go.
        _time.Advance(TimeSpan.FromMinutes(1));
        var rerun = await new NoeDbInitializer(timeProvider: _time).InitializeAsync(DbPath, BackupDir);

        Assert.Empty(rerun.AppliedMigrations);
        Assert.Null(rerun.BackupPath);
        Assert.Equal(
            leftovers.Select(n => Path.Combine(BackupDir, n)).Order(StringComparer.Ordinal),
            rerun.PrunedBackups.Order(StringComparer.Ordinal));
        Assert.Equal(kept.Order(StringComparer.Ordinal), Directory.EnumerateFiles(BackupDir).Select(f => Path.GetFileName(f)!).Order(StringComparer.Ordinal));

        // PruneBackups removes a pruned backup's sidecars and scavenges too.
        await File.WriteAllTextAsync(Path.Combine(BackupDir, "noe-v1-20250102T000000000Z.db.partial-shm"), "x");
        var pruned = NoeDbInitializer.PruneBackups(BackupDir, keep: 0);
        Assert.Equal(
            new[] { "noe-v1-20250102T000000000Z.db.partial-shm", "noe-v1-20250301T000000000Z.db", "noe-v1-20250301T000000000Z.db-wal" },
            pruned.Select(f => Path.GetFileName(f)!).Order(StringComparer.Ordinal));
        Assert.Equal(
            new[] { "manual-snapshot.db.partial-wal", "noe-v1-not-a-timestamp.db-wal", "notes.txt" },
            Directory.EnumerateFiles(BackupDir).Select(f => Path.GetFileName(f)!).Order(StringComparer.Ordinal));
    }

    // ---- Helpers -----------------------------------------------------------------------------------------------

    private async Task CreateV1DatabaseAsync()
    {
        Directory.CreateDirectory(DataDir);
        await using var db = OpenContext();
        await db.GetService<IMigrator>().MigrateAsync(InitialCreateId);
    }

    private static void AssertV2Columns(SqliteConnection connection)
    {
        Assert.Equal(["project_id|TEXT|0|"], Strings(connection,
            "SELECT name || '|' || type || '|' || \"notnull\" || '|' || coalesce(dflt_value, '') FROM pragma_table_info('provider_grants') WHERE name = 'project_id'"));
        Assert.Equal(["external_idempotency_key|TEXT|0|", "payload_digest|TEXT|0|"], Strings(connection,
            "SELECT name || '|' || type || '|' || \"notnull\" || '|' || coalesce(dflt_value, '') FROM pragma_table_info('effects') WHERE name IN ('payload_digest', 'external_idempotency_key') ORDER BY name"));

        // inbox_receipts: the 12 v1 columns in v1 order (NOT NULL kept, defaults added), then status and expires_at_ms.
        var inbox = Rows(connection, "SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('inbox_receipts') ORDER BY cid");
        Assert.Equal([.. V1InboxColumns, "status", "expires_at_ms"], inbox.Select(r => (string)r[0]!));
        var byName = inbox.ToDictionary(r => (string)r[0]!);
        Assert.Equal(["webhook_id", "TEXT", 1L, "''", 0L], byName["webhook_id"]);
        Assert.Equal(["event_name", "TEXT", 1L, "''", 0L], byName["event_name"]);
        Assert.Equal(["content_length", "INTEGER", 1L, "0", 0L], byName["content_length"]);
        Assert.Equal(["signature_verified", "INTEGER", 1L, "0", 0L], byName["signature_verified"]);
        Assert.Equal(["authority_term", "INTEGER", 1L, "0", 0L], byName["authority_term"]);
        Assert.Equal(["status", "TEXT", 0L, null, 0L], byName["status"]);
        Assert.Equal(["expires_at_ms", "INTEGER", 0L, null, 0L], byName["expires_at_ms"]);
        Assert.Equal(["source", "TEXT", 1L, null, 1L], byName["source"]);
        Assert.Equal(["delivery_id", "TEXT", 1L, null, 2L], byName["delivery_id"]);
        Assert.Equal(["payload_digest", "TEXT", 1L, null, 0L], byName["payload_digest"]);
        Assert.Equal(["received_at_ms", "INTEGER", 1L, null, 0L], byName["received_at_ms"]);
    }

    /// <summary>The D07 ledger's generic receipt insert and the G01 12-column webhook insert both succeed on v2.</summary>
    private static void AssertLedgerAndWebhookInserts(SqliteConnection connection)
    {
        using (var ledger = connection.CreateCommand())
        {
            // Exactly SqliteExecutionLedger.RecordInboxReceipt's statement.
            ledger.CommandText = """
                INSERT INTO inbox_receipts (source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms)
                VALUES ($source, $delivery, $digest, $status, $now, $expires)
                ON CONFLICT(source, delivery_id) DO NOTHING
                """;
            ledger.Parameters.AddWithValue("$source", "ledger");
            ledger.Parameters.AddWithValue("$delivery", "d-ledger");
            ledger.Parameters.AddWithValue("$digest", "digest-ledger");
            ledger.Parameters.AddWithValue("$status", "accepted");
            ledger.Parameters.AddWithValue("$now", 2_000L);
            ledger.Parameters.AddWithValue("$expires", 3_000L);
            Assert.Equal(1, ledger.ExecuteNonQuery());
        }

        Assert.Equal(["", "", 0L, 0L, 0L, "accepted", 3_000L], Rows(connection, """
            SELECT webhook_id, event_name, content_length, signature_verified, authority_term, status, expires_at_ms
            FROM inbox_receipts WHERE source = 'ledger' AND delivery_id = 'd-ledger';
            """).Single());

        Execute(connection, """
            INSERT INTO inbox_receipts (source, delivery_id, webhook_id, event_name, payload_digest, payload_ref, content_length,
                signature_verified, event_id, origin_effect_id, authority_term, received_at_ms)
            VALUES ('github', 'd-webhook', 'wh-9', 'push', 'digest-9', 'blob/9', 9, 1, 'evt-9', 'eff-9', 4, 9000);
            """);
        Assert.Equal(["wh-9", "push", 9L, 1L, 4L, null, null], Rows(connection, """
            SELECT webhook_id, event_name, content_length, signature_verified, authority_term, status, expires_at_ms
            FROM inbox_receipts WHERE source = 'github' AND delivery_id = 'd-webhook';
            """).Single());

        // effects: the v2 ledger columns accept the D07 values.
        Execute(connection, """
            INSERT INTO effects (effect_id, intent_key, effect_kind, project_id, effect_state, planned_term, attempts, payload_json,
                payload_digest, correlation_id, external_idempotency_key, created_at_ms, updated_at_ms)
            VALUES ('eff-v2', 'intent-v2', 'github.comment', 'proj-1', 'planned', 2, 0, '{"x":1}', 'digest-v2', 'corr-v2', 'intent-v2', 1, 1);
            """);
        Assert.Equal(["digest-v2", "intent-v2"],
            Rows(connection, "SELECT payload_digest, external_idempotency_key FROM effects WHERE effect_id = 'eff-v2';").Single());
    }

    private NoeDbContext OpenContext() =>
        new(NoeDbContext.CreateOptions(new SqliteConnectionStringBuilder { DataSource = DbPath, Pooling = false }.ToString()));

    private static string Quoted(IEnumerable<string> names) => string.Join(", ", names.Select(n => $"'{n}'"));

    private static int CountOccurrences(string text, string value)
    {
        int count = 0;
        for (int i = text.IndexOf(value, StringComparison.Ordinal); i >= 0; i = text.IndexOf(value, i + value.Length, StringComparison.Ordinal))
            count++;
        return count;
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
        var value = command.ExecuteScalar();
        return value is DBNull ? null : value;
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
}
