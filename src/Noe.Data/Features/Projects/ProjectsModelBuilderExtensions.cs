using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Projects &amp; Drive feature slice (7 tables).
/// </summary>
public static class ProjectsModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        ProjectEntityConfiguration.TableName,
        ProjectBotEntityConfiguration.TableName,
        DriveFileEntityConfiguration.TableName,
        DriveRevisionEntityConfiguration.TableName,
        DriveConflictEntityConfiguration.TableName,
        RepositoryEntityConfiguration.TableName,
        TaskFolderEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyProjectsConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new ProjectEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProjectBotEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveFileEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveRevisionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveConflictEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RepositoryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new TaskFolderEntityConfiguration());
        return modelBuilder;
    }
}
