using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Threads, Providers, Runs &amp; Journal/Checkpoint feature slice (18 tables).
/// </summary>
public static class ThreadsModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        ThreadEntityConfiguration.TableName,
        ThreadOwnerEntityConfiguration.TableName,
        ProviderInstanceEntityConfiguration.TableName,
        ProviderAccountEntityConfiguration.TableName,
        ProviderSessionEntityConfiguration.TableName,
        NativeHeadEntityConfiguration.TableName,
        ProviderThreadEntityConfiguration.TableName,
        RunEntityConfiguration.TableName,
        RunAttemptEntityConfiguration.TableName,
        ProviderTurnEntityConfiguration.TableName,
        CommandReceiptEntityConfiguration.TableName,
        JournalGenerationEntityConfiguration.TableName,
        JournalRefEntityConfiguration.TableName,
        AttachmentManifestEntityConfiguration.TableName,
        CheckpointEntityConfiguration.TableName,
        CheckpointGapEntityConfiguration.TableName,
        WorktreeLeaseEntityConfiguration.TableName,
        WorkItemEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyThreadsConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new ThreadEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ThreadOwnerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderInstanceEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderAccountEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderSessionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new NativeHeadEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderThreadEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RunEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RunAttemptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderTurnEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CommandReceiptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new JournalGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new JournalRefEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AttachmentManifestEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CheckpointEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CheckpointGapEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorktreeLeaseEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkItemEntityConfiguration());
        return modelBuilder;
    }
}
