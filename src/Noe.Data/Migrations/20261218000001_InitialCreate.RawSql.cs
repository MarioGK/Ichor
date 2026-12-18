using Microsoft.EntityFrameworkCore.Migrations;

namespace Noe.Data.Migrations;

/// <summary>
/// Raw SQL that <see cref="InitialCreate"/> runs after the EF Core tables (Plan §5.4: "the single migration
/// owner (D03) includes them via <c>migrationBuilder.Sql(...)</c>").
/// </summary>
/// <remarks>
/// <para><c>Noe.Queues</c> references <c>Noe.Data</c>, so this assembly cannot read the D05/D06 constants. The DDL is
/// copied here verbatim and frozen with the migration: a later change to <c>queue.sql</c> or <c>ui_outbox</c> ships as a
/// new migration, never as an edit to this one. <c>NoeDbContextTests</c> asserts byte equality with
/// <c>src/Noe.Queues/Sql/queue.sql</c>, <c>QueueSchemaSql.SchemaSql</c> and <c>StreamSchemaSql.UiOutboxSchemaSql</c>.</para>
/// <para>Every statement uses <c>IF NOT EXISTS</c>, so a database where the D05/D06 initializers already created the
/// tables migrates cleanly.</para>
/// </remarks>
public partial class InitialCreate
{
    /// <summary>Schema version this migration writes to <c>PRAGMA user_version</c> and <c>noe_schema_meta</c>.</summary>
    public const int SchemaVersion = 1;

    /// <summary>Verbatim copy of D05 <c>src/Noe.Queues/Sql/queue.sql</c>: <c>queue_items</c>, its 5 indexes and <c>dedupe_receipts</c>.</summary>
    public const string QueueSchemaSql = """
        CREATE TABLE IF NOT EXISTS queue_items (
          id               INTEGER PRIMARY KEY,
          seq              INTEGER NOT NULL,
          queue_name       TEXT    NOT NULL,
          lane             TEXT    NOT NULL DEFAULT 'default',
          priority         INTEGER NOT NULL DEFAULT 0,
          status           TEXT    NOT NULL DEFAULT 'ready'
                           CHECK (status IN ('ready','leased','done','dead','cancelled')),
          ordering_key     TEXT,
          idempotency_key  TEXT,
          payload_json     TEXT    NOT NULL,
          payload_digest   BLOB    NOT NULL,
          visible_at_ms    INTEGER NOT NULL,
          lease_owner      TEXT,
          lease_token      INTEGER,
          lease_expires_ms INTEGER,
          attempts         INTEGER NOT NULL DEFAULT 0,
          max_attempts     INTEGER NOT NULL DEFAULT 8,
          last_error       TEXT,
          authority_term   INTEGER NOT NULL DEFAULT 0,
          actor_user_id    TEXT,
          run_as           TEXT,
          correlation_id   TEXT,
          created_at_ms    INTEGER NOT NULL,
          updated_at_ms    INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS ix_queue_dispatch ON queue_items
          (queue_name, lane, priority DESC, seq, visible_at_ms, ordering_key)
          WHERE status = 'ready';

        CREATE INDEX IF NOT EXISTS ix_queue_leased ON queue_items
          (queue_name, ordering_key)
          WHERE status = 'leased' AND ordering_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS ix_queue_group_head ON queue_items
          (queue_name, ordering_key, seq)
          WHERE ordering_key IS NOT NULL AND status IN ('ready','leased');

        CREATE INDEX IF NOT EXISTS ix_queue_lease_expiry ON queue_items
          (lease_expires_ms)
          WHERE status = 'leased';

        CREATE UNIQUE INDEX IF NOT EXISTS ux_queue_idem ON queue_items
          (queue_name, idempotency_key)
          WHERE idempotency_key IS NOT NULL;

        CREATE TABLE IF NOT EXISTS dedupe_receipts (
          scope          TEXT    NOT NULL,
          key            TEXT    NOT NULL,
          payload_digest BLOB    NOT NULL,
          outcome        TEXT    NOT NULL,
          result_ref     TEXT,
          created_at_ms  INTEGER NOT NULL,
          expires_at_ms  INTEGER NOT NULL,
          PRIMARY KEY (scope, key)
        ) STRICT, WITHOUT ROWID;

        """;

    /// <summary>Verbatim copy of D06 <c>StreamSchemaSql.UiOutboxSchemaSql</c>: <c>ui_outbox</c> and its pending index.</summary>
    public const string UiOutboxSchemaSql = """
        CREATE TABLE IF NOT EXISTS ui_outbox (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          topic           TEXT    NOT NULL,
          workspace_id    TEXT    NOT NULL,
          project_id      TEXT,
          thread_id       TEXT,
          kind            TEXT    NOT NULL,
          payload_json    TEXT    NOT NULL,
          revision        INTEGER,
          created_at_ms   INTEGER NOT NULL,
          projected_at_ms INTEGER
        ) STRICT;

        CREATE INDEX IF NOT EXISTS ix_ui_outbox_pending ON ui_outbox (id) WHERE projected_at_ms IS NULL;
        """;

    /// <summary>Drops the raw tables in <see cref="Down"/>; their indexes go with them.</summary>
    public const string DropRawSchemaSql = """
        DROP TABLE IF EXISTS ui_outbox;
        DROP TABLE IF EXISTS dedupe_receipts;
        DROP TABLE IF EXISTS queue_items;
        PRAGMA user_version = 0;
        """;

    /// <summary>
    /// Seeds <c>noe_schema_meta</c> and sets <c>PRAGMA user_version</c>. Both run inside the migration transaction:
    /// a failed migration leaves neither behind. <c>created_at_ms</c> comes from SQLite's clock at migration time.
    /// </summary>
    public static string SchemaIdentitySql(string appVersion)
    {
        ArgumentNullException.ThrowIfNull(appVersion);
        string escaped = appVersion.Replace("'", "''", StringComparison.Ordinal);
        return $"""
            INSERT INTO "noe_schema_meta" ("key", "value") VALUES
              ('{NoeSchemaMetadata.SchemaVersionKey}', '{SchemaVersion}'),
              ('{NoeSchemaMetadata.AppVersionKey}', '{escaped}'),
              ('{NoeSchemaMetadata.CreatedAtMsKey}', CAST(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) AS TEXT));
            PRAGMA user_version = {SchemaVersion};
            """;
    }

    private static void CreateRawSchema(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql(QueueSchemaSql);
        migrationBuilder.Sql(UiOutboxSchemaSql);
        migrationBuilder.Sql(SchemaIdentitySql(NoeSchemaMetadata.AppVersion));
    }

    private static void DropRawSchema(MigrationBuilder migrationBuilder) =>
        migrationBuilder.Sql(DropRawSchemaSql);
}
