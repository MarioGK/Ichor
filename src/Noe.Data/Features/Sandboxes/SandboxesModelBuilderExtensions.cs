using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Sandboxes feature slice (11 tables).
/// </summary>
public static class SandboxesModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        SandboxEntityConfiguration.TableName,
        SandboxIntentEntityConfiguration.TableName,
        PlacementReservationEntityConfiguration.TableName,
        LifecycleHoldEntityConfiguration.TableName,
        EvacuationManifestEntityConfiguration.TableName,
        EvacuationAckEntityConfiguration.TableName,
        DeletionReceiptEntityConfiguration.TableName,
        BaseSnapshotEntityConfiguration.TableName,
        SnapshotDependencyEntityConfiguration.TableName,
        BudgetReservationEntityConfiguration.TableName,
        QuotaLeaseEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplySandboxesConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new SandboxEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SandboxIntentEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PlacementReservationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new LifecycleHoldEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EvacuationManifestEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EvacuationAckEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DeletionReceiptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new BaseSnapshotEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SnapshotDependencyEntityConfiguration());
        modelBuilder.ApplyConfiguration(new BudgetReservationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new QuotaLeaseEntityConfiguration());
        return modelBuilder;
    }
}
