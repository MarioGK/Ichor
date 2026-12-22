using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Compaction &amp; Handoff feature slice (5 tables).
/// </summary>
public static class CompactionModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        CompactionAdoptionEntityConfiguration.TableName,
        ContextHandoffEntityConfiguration.TableName,
        HandoffDeliveryEntityConfiguration.TableName,
        ThreadTransferEntityConfiguration.TableName,
        ImportReceiptEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyCompactionConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new CompactionAdoptionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ContextHandoffEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HandoffDeliveryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ThreadTransferEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ImportReceiptEntityConfiguration());
        return modelBuilder;
    }
}
