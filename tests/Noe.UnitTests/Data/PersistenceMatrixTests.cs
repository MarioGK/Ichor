using System.Text.RegularExpressions;
using Microsoft.EntityFrameworkCore;
using Noe.Data;
using Noe.Data.Backup;
using Noe.Data.Migrations;
using Noe.Queues.Stream;

namespace Noe.UnitTests.Data;

public sealed partial class PersistenceMatrixTests
{
    private const string ActiveStartMarker = "<!-- ACTIVE_DOMAIN_TABLES_START -->";
    private const string ActiveEndMarker = "<!-- ACTIVE_DOMAIN_TABLES_END -->";

    [GeneratedRegex(@"CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+(?:""?([a-zA-Z0-9_]+)""?)", RegexOptions.IgnoreCase)]
    private static partial Regex CreateTableRegex();

    [GeneratedRegex(@"^\|\s*`([a-zA-Z0-9_]+)`\s*\|", RegexOptions.Multiline)]
    private static partial Regex MatrixTableRowRegex();

    [Fact]
    public void Persistence_matrix_documents_every_ef_raw_and_stream_table_with_zero_phantoms()
    {
        var repoRoot = FindRepositoryRoot();
        var matrixPath = Path.Combine(repoRoot, "docs", "persistence-matrix.md");
        Assert.True(File.Exists(matrixPath), $"Expected persistence matrix at '{matrixPath}'.");
        var matrixText = File.ReadAllText(matrixPath);

        // 1. Inspect EF Core model from NoeDbContext.
        using var db = new NoeDbContext(NoeDbContext.CreateOptions("Data Source=:memory:"));
        var efTables = db.Model.GetEntityTypes()
            .Select(e => e.GetTableName())
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Select(name => name!)
            .ToHashSet(StringComparer.Ordinal);

        Assert.Equal(NoeDbContext.EfTableCount, efTables.Count);
        Assert.Contains(NoeSchemaMetadata.MetaTableName, efTables);

        var efDomainTables = efTables
            .Where(name => !string.Equals(name, NoeSchemaMetadata.MetaTableName, StringComparison.Ordinal))
            .ToHashSet(StringComparer.Ordinal);

        // 2. Inspect raw STRICT tables from InitialCreate.RawSql.cs and queue.sql.
        var queueSqlPath = Path.Combine(repoRoot, "src", "Noe.Queues", "Sql", "queue.sql");
        var queueSqlTables = ExtractCreateTableNames(File.ReadAllText(queueSqlPath));
        var rawQueueTables = ExtractCreateTableNames(InitialCreate.QueueSchemaSql);
        var rawOutboxTables = ExtractCreateTableNames(InitialCreate.UiOutboxSchemaSql);
        Assert.Equal(queueSqlTables, rawQueueTables);

        var rawTables = rawQueueTables.Union(rawOutboxTables, StringComparer.Ordinal).ToHashSet(StringComparer.Ordinal);
        Assert.Equal(new[] { "dedupe_receipts", "queue_items", "ui_outbox" }, rawTables.Order(StringComparer.Ordinal));

        var expectedDomainTables = efDomainTables.Union(rawTables, StringComparer.Ordinal).ToHashSet(StringComparer.Ordinal);
        Assert.Equal(100, expectedDomainTables.Count);
        Assert.Equal(NoeDbContext.DomainTableCount, expectedDomainTables.Count);

        // 3. Inspect Tier 2 stream tables from stream.sql and StreamSchemaSql.
        var streamSqlPath = Path.Combine(repoRoot, "src", "Noe.Queues", "Sql", "stream.sql");
        var streamSqlTables = ExtractCreateTableNames(File.ReadAllText(streamSqlPath));
        var streamCodeTables = ExtractCreateTableNames(StreamSchemaSql.StreamDbSql);
        Assert.Equal(streamSqlTables, streamCodeTables);
        Assert.Equal(new[] { "presence", "stream_events", "stream_meta" }, streamSqlTables.Order(StringComparer.Ordinal));

        // 4. Verify active noe.db domain table rows in docs/persistence-matrix.md match exact expected set.
        var startIdx = matrixText.IndexOf(ActiveStartMarker, StringComparison.Ordinal);
        var endIdx = matrixText.IndexOf(ActiveEndMarker, StringComparison.Ordinal);
        Assert.True(startIdx >= 0 && endIdx > startIdx, "Missing active domain table markers in docs/persistence-matrix.md.");

        var activeSection = matrixText.Substring(startIdx + ActiveStartMarker.Length, endIdx - (startIdx + ActiveStartMarker.Length));
        var documentedDomainList = MatrixTableRowRegex()
            .Matches(activeSection)
            .Select(m => m.Groups[1].Value)
            .ToList();

        var duplicates = documentedDomainList
            .GroupBy(static name => name, StringComparer.Ordinal)
            .Where(g => g.Count() > 1)
            .Select(g => g.Key)
            .Order(StringComparer.Ordinal)
            .ToList();
        Assert.True(duplicates.Count == 0, $"Duplicate active domain tables in matrix: {string.Join(", ", duplicates)}");

        var documentedDomainTables = documentedDomainList.ToHashSet(StringComparer.Ordinal);
        var missing = expectedDomainTables.Except(documentedDomainTables, StringComparer.Ordinal).Order(StringComparer.Ordinal).ToList();
        var phantom = documentedDomainTables.Except(expectedDomainTables, StringComparer.Ordinal).Order(StringComparer.Ordinal).ToList();

        Assert.True(missing.Count == 0, $"Undocumented domain tables missing from docs/persistence-matrix.md: {string.Join(", ", missing)}");
        Assert.True(phantom.Count == 0, $"Phantom/unknown tables listed as active noe.db domain tables: {string.Join(", ", phantom)}");
        Assert.Equal(100, documentedDomainTables.Count);

        // 5. Verify metadata table and Tier 2 stream tables appear in docs/persistence-matrix.md.
        var allDocumentedTables = MatrixTableRowRegex()
            .Matches(matrixText)
            .Select(m => m.Groups[1].Value)
            .ToHashSet(StringComparer.Ordinal);

        Assert.Contains(NoeSchemaMetadata.MetaTableName, allDocumentedTables);
        foreach (var streamTable in streamSqlTables)
        {
            Assert.Contains(streamTable, allDocumentedTables);
        }
    }

    [Fact]
    public void Upstream_storage_inventory_documents_all_backup_authoritative_stores()
    {
        var repoRoot = FindRepositoryRoot();
        var inventoryPath = Path.Combine(repoRoot, "docs", "upstream-storage-inventory.md");
        Assert.True(File.Exists(inventoryPath), $"Expected upstream storage inventory at '{inventoryPath}'.");
        var inventoryText = File.ReadAllText(inventoryPath);

        Assert.NotEmpty(BackupService.UpstreamAuthoritativeStores);
        foreach (var storeName in BackupService.UpstreamAuthoritativeStores)
        {
            Assert.Contains(storeName, inventoryText, StringComparison.Ordinal);
        }
    }

    private static HashSet<string> ExtractCreateTableNames(string sql) =>
        CreateTableRegex()
            .Matches(sql)
            .Select(m => m.Groups[1].Value)
            .ToHashSet(StringComparer.Ordinal);

    private static string FindRepositoryRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
                return dir.FullName;

            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException($"Could not locate Noe.slnx above '{AppContext.BaseDirectory}'.");
    }
}
