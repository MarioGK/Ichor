using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Compatibility facade registering all 48 Part-2 EF Core entity configurations (Plan §5.11 rows 6–11)
/// via the domain feature slices: Sandboxes (11), Vault &amp; policy (8), Registry (4), Events &amp; ledger (10),
/// Verification &amp; merge (7), and Telemetry &amp; product (8).
/// </summary>
/// <remarks>
/// Three Events &amp; ledger tables are intentionally NOT mapped by EF Core here because
/// they are provisioned as raw SQLite <c>STRICT</c> tables by packets D05/D06:
/// <list type="bullet">
/// <item><description><c>queue_items</c> (owned by D05 <c>src/Noe.Queues/Sql/queue.sql</c>)</description></item>
/// <item><description><c>dedupe_receipts</c> (owned by D05 <c>src/Noe.Queues/Sql/queue.sql</c>)</description></item>
/// <item><description><c>ui_outbox</c> (owned by D06 <c>src/Noe.Queues/Sql/stream.sql</c>)</description></item>
/// </list>
/// D03 executes those raw <c>STRICT</c> SQL scripts in its migration alongside <c>ApplyNoePart2Configurations</c>
/// so EF Core never emits conflicting <c>CREATE TABLE</c> DDL for them.
/// </remarks>
public static class Part2ModelBuilderExtensions
{
    /// <summary>The 48 Part-2 EF Core table names, in §5.11 order.</summary>
    public static IReadOnlyList<string> TableNames { get; } =
    [
        .. SandboxesModelBuilderExtensions.TableNames,
        .. VaultModelBuilderExtensions.TableNames,
        .. RegistryModelBuilderExtensions.TableNames,
        .. EventsModelBuilderExtensions.TableNames,
        .. VerificationModelBuilderExtensions.TableNames,
        .. TelemetryModelBuilderExtensions.TableNames,
    ];

    public static ModelBuilder ApplyNoePart2Configurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        return modelBuilder
            .ApplySandboxesConfigurations()
            .ApplyVaultConfigurations()
            .ApplyRegistryConfigurations()
            .ApplyEventsConfigurations()
            .ApplyVerificationConfigurations()
            .ApplyTelemetryConfigurations();
    }
}
