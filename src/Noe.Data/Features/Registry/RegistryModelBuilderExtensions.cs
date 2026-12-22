using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Registry feature slice (4 tables).
/// </summary>
public static class RegistryModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        McpServerEntityConfiguration.TableName,
        McpOAuthGrantEntityConfiguration.TableName,
        SkillEntityConfiguration.TableName,
        SkillPinEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyRegistryConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new McpServerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new McpOAuthGrantEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SkillEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SkillPinEntityConfiguration());
        return modelBuilder;
    }
}
