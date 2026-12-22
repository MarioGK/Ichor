using System.Reflection;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;

namespace Noe.Data;

/// <summary>
/// Schema identity of <c>noe.db</c> (Plan §5.2): the schema version this binary understands, the
/// <c>noe_schema_meta</c> keys, the three raw <c>STRICT</c> domain tables and the companion store tables that sit
/// outside the EF Core model.
/// </summary>
/// <remarks>
/// The schema version is recorded twice so a guard can read it without EF Core: in the SQLite header
/// (<c>PRAGMA user_version</c>) and in <c>noe_schema_meta.schema_version</c>. Every migration that changes the
/// schema bumps <see cref="CurrentSchemaVersion"/> and writes both values in its <c>Up</c>.
/// <see cref="NoeDbInitializer"/> refuses to open a database whose version is newer than this binary's.
/// </remarks>
public static class NoeSchemaMetadata
{
    /// <summary>
    /// Schema version written by the newest migration this binary ships (<c>InitialCreate</c> = 1,
    /// <c>AddAlignedStoreColumns</c> = 2).
    /// </summary>
    public const int CurrentSchemaVersion = 2;

    /// <summary>Key/value table that records schema identity next to the domain tables.</summary>
    public const string MetaTableName = "noe_schema_meta";

    public const string SchemaVersionKey = "schema_version";
    public const string AppVersionKey = "app_version";
    public const string CreatedAtMsKey = "created_at_ms";

    /// <summary>Raw SQL tables created by <c>InitialCreate</c> from the D05/D06 DDL, not by EF Core.</summary>
    public static IReadOnlyList<string> RawSqlTableNames { get; } = ["queue_items", "dedupe_receipts", "ui_outbox"];

    /// <summary>
    /// Companion store tables created by <c>AddAlignedStoreColumns</c> (schema v2) from the stores' own DDL
    /// (<c>ModeAAuthoritySchemaSql</c>, <c>LedgerSchemaSql</c>, <c>GitHubIngressSchemaSql</c>). They are not domain tables:
    /// <see cref="NoeDbContext.DomainTableCount"/> does not count them.
    /// </summary>
    public static IReadOnlyList<string> CompanionStoreTableNames { get; } =
        ["pending_authority_commands", "authority_local_state", "handler_calls", "github_inbox_deliveries"];

    /// <summary>The deployed build, or the version of <c>Noe.Data</c> outside an image. Recorded as <c>app_version</c>.</summary>
    public static string AppVersion { get; } =
        (Environment.GetEnvironmentVariable("NOE_BUILD_VERSION") is { Length: > 0 } build ? build : null)
        ?? typeof(NoeSchemaMetadata).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
        ?? typeof(NoeSchemaMetadata).Assembly.GetName().Version?.ToString()
        ?? "0.0.0";
}

/// <summary>One row of <c>noe_schema_meta</c>.</summary>
public sealed class NoeSchemaMetaEntry
{
    /// <summary><c>key</c>: <see cref="NoeSchemaMetadata.SchemaVersionKey"/>, <see cref="NoeSchemaMetadata.AppVersionKey"/> or <see cref="NoeSchemaMetadata.CreatedAtMsKey"/>.</summary>
    public string Key { get; set; } = "";

    /// <summary><c>value</c>: the value as text.</summary>
    public string Value { get; set; } = "";
}

internal sealed class NoeSchemaMetaEntryConfiguration : IEntityTypeConfiguration<NoeSchemaMetaEntry>
{
    public void Configure(EntityTypeBuilder<NoeSchemaMetaEntry> builder)
    {
        builder.ToTable(NoeSchemaMetadata.MetaTableName);
        builder.HasKey(e => e.Key).HasName("pk_noe_schema_meta");
        builder.Property(e => e.Key).HasColumnName("key").IsRequired();
        builder.Property(e => e.Value).HasColumnName("value").IsRequired();
    }
}

/// <summary>
/// Thrown when <c>noe.db</c> was written by a newer Noe build than this one. The database is left untouched:
/// opening it with an older binary could corrupt data the older schema does not know about.
/// </summary>
public sealed class NoeNewerSchemaException : Exception
{
    public NoeNewerSchemaException()
        : this("", 0, NoeSchemaMetadata.CurrentSchemaVersion, null)
    {
    }

    public NoeNewerSchemaException(string message)
        : base(message)
    {
        DatabasePath = "";
        SupportedSchemaVersion = NoeSchemaMetadata.CurrentSchemaVersion;
    }

    public NoeNewerSchemaException(string message, Exception innerException)
        : base(message, innerException)
    {
        DatabasePath = "";
        SupportedSchemaVersion = NoeSchemaMetadata.CurrentSchemaVersion;
    }

    public NoeNewerSchemaException(string databasePath, long databaseSchemaVersion, int supportedSchemaVersion, string? unknownMigrationId)
        : base(BuildMessage(databasePath, databaseSchemaVersion, supportedSchemaVersion, unknownMigrationId))
    {
        DatabasePath = databasePath;
        DatabaseSchemaVersion = databaseSchemaVersion;
        SupportedSchemaVersion = supportedSchemaVersion;
        UnknownMigrationId = unknownMigrationId;
    }

    public string DatabasePath { get; }

    /// <summary>Highest schema version found in <c>PRAGMA user_version</c> or <c>noe_schema_meta</c>.</summary>
    public long DatabaseSchemaVersion { get; }

    public int SupportedSchemaVersion { get; }

    /// <summary>A migration recorded in <c>__EFMigrationsHistory</c> that this binary does not ship, if any.</summary>
    public string? UnknownMigrationId { get; }

    private static string BuildMessage(string path, long dbVersion, int supported, string? unknownMigrationId) =>
        unknownMigrationId is null
            ? $"Refusing to open '{path}': its schema version {dbVersion} is newer than the version this Noe build supports ({supported}). Upgrade Noe or restore a backup taken by this version."
            : $"Refusing to open '{path}': it has migration '{unknownMigrationId}', which this Noe build does not ship (supported schema version {supported}). Upgrade Noe or restore a backup taken by this version.";
}
