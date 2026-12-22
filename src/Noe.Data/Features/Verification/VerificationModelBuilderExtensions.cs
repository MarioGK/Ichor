using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Verification &amp; Merge feature slice (7 tables).
/// </summary>
public static class VerificationModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        VerificationRoundEntityConfiguration.TableName,
        CheckAttemptEntityConfiguration.TableName,
        EvidenceRecordEntityConfiguration.TableName,
        ReviewFindingEntityConfiguration.TableName,
        ApprovalRecordEntityConfiguration.TableName,
        MergeIntentEntityConfiguration.TableName,
        StackedPrChainEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyVerificationConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new VerificationRoundEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CheckAttemptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EvidenceRecordEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ReviewFindingEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ApprovalRecordEntityConfiguration());
        modelBuilder.ApplyConfiguration(new MergeIntentEntityConfiguration());
        modelBuilder.ApplyConfiguration(new StackedPrChainEntityConfiguration());
        return modelBuilder;
    }
}
