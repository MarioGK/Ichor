using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Identity &amp; Multiplayer feature slice (12 tables).
/// </summary>
public static class IdentityModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        UserEntityConfiguration.TableName,
        WorkspaceEntityConfiguration.TableName,
        WorkspaceMemberEntityConfiguration.TableName,
        WorkspaceProjectEntityConfiguration.TableName,
        InviteEntityConfiguration.TableName,
        AppSessionEntityConfiguration.TableName,
        DeviceEntityConfiguration.TableName,
        SharedSnapshotEntityConfiguration.TableName,
        UserNoteEntityConfiguration.TableName,
        DriveLearningProposalEntityConfiguration.TableName,
        ProviderGrantEntityConfiguration.TableName,
        AuditLogEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyIdentityConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new UserEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkspaceEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkspaceMemberEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkspaceProjectEntityConfiguration());
        modelBuilder.ApplyConfiguration(new InviteEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AppSessionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DeviceEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SharedSnapshotEntityConfiguration());
        modelBuilder.ApplyConfiguration(new UserNoteEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveLearningProposalEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderGrantEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AuditLogEntityConfiguration());
        return modelBuilder;
    }
}
