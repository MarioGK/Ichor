using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Noe.Data.Migrations;

/// <summary>
/// Schema v2 (FX-SQL-1): aligns <c>noe.db</c> with the stores that write it at runtime. Additive only — every
/// v1 row survives the upgrade.
/// <list type="bullet">
/// <item><description><c>provider_grants.project_id</c> (RSEC-H1), <c>effects.payload_digest</c>,
/// <c>effects.external_idempotency_key</c>, <c>inbox_receipts.status</c> and <c>inbox_receipts.expires_at_ms</c>,
/// all nullable.</description></item>
/// <item><description>Store defaults on the <c>inbox_receipts</c> webhook columns, so the D07 ledger's generic receipt
/// insert no longer violates <c>NOT NULL</c> (SQLite rebuilds the table to change a default).</description></item>
/// <item><description>The companion store tables outside the EF model (<see cref="CompanionSchemaSql"/>).</description></item>
/// <item><description><c>PRAGMA user_version = 2</c> and <c>noe_schema_meta.schema_version = 2</c>.</description></item>
/// </list>
/// </summary>
/// <remarks>
/// SQLite has no <c>ADD COLUMN IF NOT EXISTS</c>, and a migration's SQL is fixed before it sees the database. A v1 database
/// that <c>LedgerSchemaInitializer</c> (or another store) opened before it was migrated already has some of these columns:
/// <see cref="NoeDbInitializer"/> sets them and their values aside right before this migration and puts the values back
/// right after it (R-REAUTH2 H3), so the operations below always run against the exact v1 shape.
/// </remarks>
public partial class AddAlignedStoreColumns : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.AddColumn<string>(
            name: "project_id",
            table: "provider_grants",
            type: "TEXT",
            nullable: true);

        migrationBuilder.AddColumn<string>(
            name: "payload_digest",
            table: "effects",
            type: "TEXT",
            nullable: true);

        migrationBuilder.AddColumn<string>(
            name: "external_idempotency_key",
            table: "effects",
            type: "TEXT",
            nullable: true);

        // inbox_receipts: new status/expires_at_ms columns plus store defaults on the webhook columns. SQLite can only
        // change a default by rebuilding the table; the rebuild is raw SQL (InboxReceiptsV2RebuildSql) so it runs in the
        // migration transaction, unlike EF Core's AlterColumn rebuild, which commits around PRAGMA foreign_keys.
        migrationBuilder.Sql(InboxReceiptsV2RebuildSql);

        CreateCompanionSchema(migrationBuilder);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        DropCompanionSchema(migrationBuilder);

        migrationBuilder.Sql(InboxReceiptsV1RebuildSql);
        migrationBuilder.Sql(DropAddedColumnsSql);

        RestorePreviousSchemaIdentity(migrationBuilder);
    }
}
