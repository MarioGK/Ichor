using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// EF Core configuration for <c>mcp_servers</c>.
/// Enforces the §5.11 nullable uniqueness rule with two partial unique indexes:
/// <c>(scope, scope_id, name) WHERE scope_id IS NOT NULL</c> and <c>(scope, name) WHERE scope_id IS NULL</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class McpServerEntityConfiguration : IEntityTypeConfiguration<McpServerEntity>
{
    public const string TableName = "mcp_servers";

    public void Configure(EntityTypeBuilder<McpServerEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ServerId);

        builder.Property(x => x.ServerId).HasColumnName("server_id").ValueGeneratedNever();
        builder.Property(x => x.Scope).HasColumnName("scope").IsRequired();
        builder.Property(x => x.ScopeId).HasColumnName("scope_id");
        builder.Property(x => x.Name).HasColumnName("name").IsRequired();
        builder.Property(x => x.Transport).HasColumnName("transport").IsRequired();
        builder.Property(x => x.Endpoint).HasColumnName("endpoint").IsRequired();
        builder.Property(x => x.ArgsJson).HasColumnName("args_json");
        builder.Property(x => x.SecretRef).HasColumnName("secret_ref");
        builder.Property(x => x.CompatibilityJson).HasColumnName("compatibility_json");
        builder.Property(x => x.Enabled).HasColumnName("enabled");
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.HlcPhysicalMs).HasColumnName("hlc_physical_ms");
        builder.Property(x => x.HlcLogical).HasColumnName("hlc_logical");
        builder.Property(x => x.OriginPeerId).HasColumnName("origin_peer_id").IsRequired();
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.DeletedAtMs).HasColumnName("deleted_at_ms");

        builder.HasIndex(x => new { x.Scope, x.ScopeId, x.Name })
            .IsUnique()
            .HasFilter("scope_id IS NOT NULL")
            .HasDatabaseName("ux_mcp_servers_scoped");

        builder.HasIndex(x => new { x.Scope, x.Name })
            .IsUnique()
            .HasFilter("scope_id IS NULL")
            .HasDatabaseName("ux_mcp_servers_global");
    }
}

/// <summary>
/// EF Core configuration for <c>mcp_oauth_grants</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class McpOAuthGrantEntityConfiguration : IEntityTypeConfiguration<McpOAuthGrantEntity>
{
    public const string TableName = "mcp_oauth_grants";

    public void Configure(EntityTypeBuilder<McpOAuthGrantEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.GrantId);

        builder.Property(x => x.GrantId).HasColumnName("grant_id").ValueGeneratedNever();
        builder.Property(x => x.ServerId).HasColumnName("server_id").IsRequired();
        builder.Property(x => x.RefreshAuthorityPeerId).HasColumnName("refresh_authority_peer_id").IsRequired();
        builder.Property(x => x.SecretRef).HasColumnName("secret_ref").IsRequired();
        builder.Property(x => x.ScopesJson).HasColumnName("scopes_json");
        builder.Property(x => x.GrantGeneration).HasColumnName("grant_generation");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(x => x.ServerId).HasDatabaseName("ix_mcp_oauth_grants_server_id");
        builder.HasIndex(x => x.RefreshAuthorityPeerId).HasDatabaseName("ix_mcp_oauth_grants_refresh_authority");
    }
}

/// <summary>
/// EF Core configuration for <c>skills</c>.
/// Enforces the §5.11 nullable uniqueness rule with two partial unique indexes:
/// <c>(origin, scope_id, name) WHERE scope_id IS NOT NULL</c> and <c>(origin, name) WHERE scope_id IS NULL</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SkillEntityConfiguration : IEntityTypeConfiguration<SkillEntity>
{
    public const string TableName = "skills";

    public void Configure(EntityTypeBuilder<SkillEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.SkillId);

        builder.Property(x => x.SkillId).HasColumnName("skill_id").ValueGeneratedNever();
        builder.Property(x => x.Origin).HasColumnName("origin").IsRequired();
        builder.Property(x => x.ScopeId).HasColumnName("scope_id");
        builder.Property(x => x.Name).HasColumnName("name").IsRequired();
        builder.Property(x => x.Digest).HasColumnName("digest").IsRequired();
        builder.Property(x => x.Permissions).HasColumnName("permissions").IsRequired();
        builder.Property(x => x.IsPrivileged).HasColumnName("is_privileged");
        builder.Property(x => x.ApprovalState).HasColumnName("approval_state").IsRequired();
        builder.Property(x => x.RepositoryRevision).HasColumnName("repository_revision");
        builder.Property(x => x.ShadowsSkillId).HasColumnName("shadows_skill_id");
        builder.Property(x => x.ApprovedByUserId).HasColumnName("approved_by_user_id");
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.HlcPhysicalMs).HasColumnName("hlc_physical_ms");
        builder.Property(x => x.HlcLogical).HasColumnName("hlc_logical");
        builder.Property(x => x.OriginPeerId).HasColumnName("origin_peer_id").IsRequired();
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.ApprovedAtMs).HasColumnName("approved_at_ms");
        builder.Property(x => x.DeletedAtMs).HasColumnName("deleted_at_ms");

        builder.HasIndex(x => new { x.Origin, x.ScopeId, x.Name })
            .IsUnique()
            .HasFilter("scope_id IS NOT NULL")
            .HasDatabaseName("ux_skills_scoped");

        builder.HasIndex(x => new { x.Origin, x.Name })
            .IsUnique()
            .HasFilter("scope_id IS NULL")
            .HasDatabaseName("ux_skills_global");

        builder.HasIndex(x => x.Digest).HasDatabaseName("ix_skills_digest");
    }
}

/// <summary>
/// EF Core configuration for <c>skill_pins</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class SkillPinEntityConfiguration : IEntityTypeConfiguration<SkillPinEntity>
{
    public const string TableName = "skill_pins";

    public void Configure(EntityTypeBuilder<SkillPinEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => new { x.RunId, x.SkillId });

        builder.Property(x => x.RunId).HasColumnName("run_id").ValueGeneratedNever();
        builder.Property(x => x.SkillId).HasColumnName("skill_id").ValueGeneratedNever();
        builder.Property(x => x.Digest).HasColumnName("digest").IsRequired();
        builder.Property(x => x.PinnedAtMs).HasColumnName("pinned_at_ms");
    }
}
