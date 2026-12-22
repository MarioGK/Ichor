using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Telemetry &amp; Product feature slice (8 tables).
/// </summary>
public static class TelemetryModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        RunFactEntityConfiguration.TableName,
        NeedsYouEntityConfiguration.TableName,
        NeedsYouClaimEntityConfiguration.TableName,
        ModelProfileEntityConfiguration.TableName,
        ProviderProfileEntityConfiguration.TableName,
        PushSubscriptionEntityConfiguration.TableName,
        RestoreDrillEntityConfiguration.TableName,
        BackupManifestEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyTelemetryConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new RunFactEntityConfiguration());
        modelBuilder.ApplyConfiguration(new NeedsYouEntityConfiguration());
        modelBuilder.ApplyConfiguration(new NeedsYouClaimEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ModelProfileEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderProfileEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PushSubscriptionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RestoreDrillEntityConfiguration());
        modelBuilder.ApplyConfiguration(new BackupManifestEntityConfiguration());
        return modelBuilder;
    }
}
