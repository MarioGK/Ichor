using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Mesh &amp; Authority feature slice (7 tables).
/// </summary>
public static class MeshModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        PeerEntityConfiguration.TableName,
        OplogEntryEntityConfiguration.TableName,
        PeerCursorEntityConfiguration.TableName,
        SnapshotGenerationEntityConfiguration.TableName,
        AuthorityLogEntryEntityConfiguration.TableName,
        AuthorityTermEntityConfiguration.TableName,
        HlcStateEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyMeshConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new PeerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new OplogEntryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PeerCursorEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SnapshotGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AuthorityLogEntryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AuthorityTermEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HlcStateEntityConfiguration());
        return modelBuilder;
    }
}
