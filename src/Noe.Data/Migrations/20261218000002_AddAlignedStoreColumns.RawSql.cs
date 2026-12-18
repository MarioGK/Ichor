using Microsoft.EntityFrameworkCore.Migrations;

namespace Noe.Data.Migrations;

/// <summary>
/// Raw SQL that <see cref="AddAlignedStoreColumns"/> runs after its EF Core column changes: the companion store tables
/// that live in <c>noe.db</c> outside the EF model, and the v2 schema identity.
/// </summary>
/// <remarks>
/// <para><c>Noe.Authority</c>, <c>Noe.Ledger</c> and <c>Noe.GitHub</c> reference <c>Noe.Data</c>, so this assembly cannot
/// read their DDL constants. Each statement is copied verbatim and frozen with this migration; <c>NoeDbContextTests</c>
/// asserts it is still contained in <c>ModeAAuthoritySchemaSql.Create</c>, <c>LedgerSchemaSql.Create</c> and
/// <c>GitHubIngressSchemaSql.Create</c>. A later change to those stores ships as a new migration.</para>
/// <para>Every statement uses <c>IF NOT EXISTS</c>, so a v1 database where the store initializers already created the
/// tables migrates cleanly. <c>queue_items</c>, <c>dedupe_receipts</c> and <c>ui_outbox</c> are not touched.</para>
/// </remarks>
public partial class AddAlignedStoreColumns
{
    /// <summary>Schema version this migration writes to <c>PRAGMA user_version</c> and <c>noe_schema_meta</c>.</summary>
    public const int SchemaVersion = 2;

    /// <summary>Schema version <see cref="Down"/> restores (<see cref="InitialCreate.SchemaVersion"/>).</summary>
    public const int PreviousSchemaVersion = InitialCreate.SchemaVersion;

    /// <summary>
    /// Rebuilds <c>inbox_receipts</c> into its v2 shape inside the migration transaction: the 12 v1 columns in their v1
    /// order, store defaults (<c>''</c>/<c>0</c>) on <c>webhook_id</c>, <c>event_name</c>, <c>content_length</c>,
    /// <c>signature_verified</c> and <c>authority_term</c>, and the nullable <c>status</c>/<c>expires_at_ms</c> appended.
    /// Every v1 row is copied. No foreign key references the table, so <c>PRAGMA foreign_keys</c> is left alone.
    /// </summary>
    public const string InboxReceiptsV2RebuildSql = """
        CREATE TABLE "ef_temp_inbox_receipts" (
            "source" TEXT NOT NULL,
            "delivery_id" TEXT NOT NULL,
            "webhook_id" TEXT NOT NULL DEFAULT '',
            "event_name" TEXT NOT NULL DEFAULT '',
            "payload_digest" TEXT NOT NULL,
            "payload_ref" TEXT NULL,
            "content_length" INTEGER NOT NULL DEFAULT 0,
            "signature_verified" INTEGER NOT NULL DEFAULT 0,
            "event_id" TEXT NULL,
            "origin_effect_id" TEXT NULL,
            "authority_term" INTEGER NOT NULL DEFAULT 0,
            "received_at_ms" INTEGER NOT NULL,
            "status" TEXT NULL,
            "expires_at_ms" INTEGER NULL,
            CONSTRAINT "PK_inbox_receipts" PRIMARY KEY ("source", "delivery_id")
        );

        INSERT INTO "ef_temp_inbox_receipts" ("source", "delivery_id", "webhook_id", "event_name", "payload_digest", "payload_ref", "content_length", "signature_verified", "event_id", "origin_effect_id", "authority_term", "received_at_ms")
        SELECT "source", "delivery_id", "webhook_id", "event_name", "payload_digest", "payload_ref", "content_length", "signature_verified", "event_id", "origin_effect_id", "authority_term", "received_at_ms"
        FROM "inbox_receipts";

        DROP TABLE "inbox_receipts";

        ALTER TABLE "ef_temp_inbox_receipts" RENAME TO "inbox_receipts";

        CREATE INDEX "ix_inbox_receipts_received_at" ON "inbox_receipts" ("received_at_ms");

        CREATE INDEX "ix_inbox_receipts_webhook_id" ON "inbox_receipts" ("webhook_id");
        """;

    /// <summary>Inverse of <see cref="InboxReceiptsV2RebuildSql"/>: the exact <c>InitialCreate</c> table, without defaults or the v2 columns.</summary>
    public const string InboxReceiptsV1RebuildSql = """
        CREATE TABLE "ef_temp_inbox_receipts" (
            "source" TEXT NOT NULL,
            "delivery_id" TEXT NOT NULL,
            "webhook_id" TEXT NOT NULL,
            "event_name" TEXT NOT NULL,
            "payload_digest" TEXT NOT NULL,
            "payload_ref" TEXT NULL,
            "content_length" INTEGER NOT NULL,
            "signature_verified" INTEGER NOT NULL,
            "event_id" TEXT NULL,
            "origin_effect_id" TEXT NULL,
            "authority_term" INTEGER NOT NULL,
            "received_at_ms" INTEGER NOT NULL,
            CONSTRAINT "PK_inbox_receipts" PRIMARY KEY ("source", "delivery_id")
        );

        INSERT INTO "ef_temp_inbox_receipts" ("source", "delivery_id", "webhook_id", "event_name", "payload_digest", "payload_ref", "content_length", "signature_verified", "event_id", "origin_effect_id", "authority_term", "received_at_ms")
        SELECT "source", "delivery_id", "webhook_id", "event_name", "payload_digest", "payload_ref", "content_length", "signature_verified", "event_id", "origin_effect_id", "authority_term", "received_at_ms"
        FROM "inbox_receipts";

        DROP TABLE "inbox_receipts";

        ALTER TABLE "ef_temp_inbox_receipts" RENAME TO "inbox_receipts";

        CREATE INDEX "ix_inbox_receipts_received_at" ON "inbox_receipts" ("received_at_ms");

        CREATE INDEX "ix_inbox_receipts_webhook_id" ON "inbox_receipts" ("webhook_id");
        """;

    /// <summary>Drops the nullable columns <see cref="Up"/> added to <c>provider_grants</c> and <c>effects</c> (SQLite 3.35+ <c>DROP COLUMN</c>; none is indexed).</summary>
    public const string DropAddedColumnsSql = """
        ALTER TABLE "provider_grants" DROP COLUMN "project_id";
        ALTER TABLE "effects" DROP COLUMN "external_idempotency_key";
        ALTER TABLE "effects" DROP COLUMN "payload_digest";
        """;

    /// <summary>
    /// Verbatim tail of <c>Noe.Authority.ModeA.ModeAAuthoritySchemaSql.Create</c>: <c>pending_authority_commands</c> and the
    /// key/value <c>authority_local_state</c> that restore quarantine (<c>RestoreService</c>) and backup identity read.
    /// </summary>
    public const string AuthorityCompanionSchemaSql = """
        CREATE TABLE IF NOT EXISTS pending_authority_commands (
            command_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            actor_user_id TEXT,
            state TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            last_error TEXT
        ) STRICT;

        CREATE TABLE IF NOT EXISTS authority_local_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        """;

    /// <summary>Verbatim <c>handler_calls</c> table and index from <c>Noe.Ledger.LedgerSchemaSql.Create</c>.</summary>
    public const string HandlerCallsSchemaSql = """
        CREATE TABLE IF NOT EXISTS handler_calls (
            call_identity TEXT PRIMARY KEY,
            handler_run_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            input_digest TEXT NOT NULL,
            script_digest TEXT NOT NULL,
            manifest_digest TEXT NOT NULL,
            policy_digest TEXT NOT NULL,
            resumable INTEGER NOT NULL CHECK (resumable IN (0,1)),
            completed INTEGER NOT NULL CHECK (completed IN (0,1)),
            result_json TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            CHECK (completed = (result_json IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_handler_calls_run ON handler_calls(handler_run_id);
        """;

    /// <summary>
    /// Verbatim <c>Noe.GitHub.Ingress.GitHubIngressSchemaSql.Create</c>: <c>github_inbox_deliveries</c> and its received-at and
    /// payload-replay (T15) indexes. Every statement is <c>IF NOT EXISTS</c>, so it is safe on a database the GitHub store
    /// initialized first.
    /// </summary>
    public const string GitHubInboxDeliveriesSchemaSql = """
        CREATE TABLE IF NOT EXISTS github_inbox_deliveries (
            delivery_id TEXT PRIMARY KEY,
            webhook_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            event_name TEXT NOT NULL,
            event_type TEXT NOT NULL,
            action TEXT,
            repository TEXT,
            installation_id INTEGER,
            payload_digest TEXT NOT NULL,
            payload_ref TEXT NOT NULL,
            content_length INTEGER NOT NULL,
            signature_verified INTEGER NOT NULL CHECK (signature_verified IN (0,1)),
            origin_effect_id TEXT,
            authority_term INTEGER NOT NULL,
            received_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_github_inbox_deliveries_received ON github_inbox_deliveries(received_at_ms);
        CREATE INDEX IF NOT EXISTS ix_github_inbox_deliveries_payload ON github_inbox_deliveries(payload_digest, event_name, received_at_ms);
        """;

    /// <summary>All companion tables, in creation order.</summary>
    public static string CompanionSchemaSql { get; } =
        string.Join("\n\n", AuthorityCompanionSchemaSql, HandlerCallsSchemaSql, GitHubInboxDeliveriesSchemaSql);

    /// <summary>Drops the companion tables in <see cref="Down"/>; their indexes go with them.</summary>
    public const string DropCompanionSchemaSql = """
        DROP TABLE IF EXISTS github_inbox_deliveries;
        DROP TABLE IF EXISTS handler_calls;
        DROP TABLE IF EXISTS authority_local_state;
        DROP TABLE IF EXISTS pending_authority_commands;
        """;

    /// <summary>
    /// Records <paramref name="schemaVersion"/> in <c>noe_schema_meta</c> and <c>PRAGMA user_version</c>, inside the migration
    /// transaction: a failed migration leaves neither behind.
    /// </summary>
    public static string SchemaIdentitySql(int schemaVersion) => $"""
        INSERT INTO "noe_schema_meta" ("key", "value") VALUES ('{NoeSchemaMetadata.SchemaVersionKey}', '{schemaVersion}')
        ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value";
        PRAGMA user_version = {schemaVersion};
        """;

    private static void CreateCompanionSchema(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.Sql(AuthorityCompanionSchemaSql);
        migrationBuilder.Sql(HandlerCallsSchemaSql);
        migrationBuilder.Sql(GitHubInboxDeliveriesSchemaSql);
        migrationBuilder.Sql(SchemaIdentitySql(SchemaVersion));
    }

    private static void DropCompanionSchema(MigrationBuilder migrationBuilder) =>
        migrationBuilder.Sql(DropCompanionSchemaSql);

    private static void RestorePreviousSchemaIdentity(MigrationBuilder migrationBuilder) =>
        migrationBuilder.Sql(SchemaIdentitySql(PreviousSchemaVersion));
}
