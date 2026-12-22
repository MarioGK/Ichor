using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Vault &amp; Policy feature slice (8 tables).
/// </summary>
public static class VaultModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        VaultKeyGenerationEntityConfiguration.TableName,
        SecretEntityConfiguration.TableName,
        SecretGrantEntityConfiguration.TableName,
        GrantGenerationEntityConfiguration.TableName,
        PolicyVersionEntityConfiguration.TableName,
        CapabilityManifestEntityConfiguration.TableName,
        ProtectedPathSetEntityConfiguration.TableName,
        SecretRequestBindingEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyVaultConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        modelBuilder.ApplyConfiguration(new VaultKeyGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SecretEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SecretGrantEntityConfiguration());
        modelBuilder.ApplyConfiguration(new GrantGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PolicyVersionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CapabilityManifestEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProtectedPathSetEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SecretRequestBindingEntityConfiguration());
        return modelBuilder;
    }
}
