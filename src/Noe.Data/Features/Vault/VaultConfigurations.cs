using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// EF Core configuration for <c>vault_key_generations</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class VaultKeyGenerationEntityConfiguration : IEntityTypeConfiguration<VaultKeyGenerationEntity>
{
    public const string TableName = "vault_key_generations";

    public void Configure(EntityTypeBuilder<VaultKeyGenerationEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.KeyId);

        builder.Property(x => x.KeyId).HasColumnName("key_id").ValueGeneratedNever();
        builder.Property(x => x.Generation).HasColumnName("generation");
        builder.Property(x => x.FormatVersion).HasColumnName("format_version");
        builder.Property(x => x.Algorithm).HasColumnName("algorithm").IsRequired();
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.PasswordWrapped).HasColumnName("password_wrapped");
        builder.Property(x => x.WrappedKeyCiphertext).HasColumnName("wrapped_key_ciphertext");
        builder.Property(x => x.WrapSalt).HasColumnName("wrap_salt");
        builder.Property(x => x.WrapNonce).HasColumnName("wrap_nonce");
        builder.Property(x => x.WrapTag).HasColumnName("wrap_tag");
        builder.Property(x => x.WrapIterations).HasColumnName("wrap_iterations");
        builder.Property(x => x.SentinelCiphertext).HasColumnName("sentinel_ciphertext");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.OverlapUntilMs).HasColumnName("overlap_until_ms");
        builder.Property(x => x.RetiredAtMs).HasColumnName("retired_at_ms");

        builder.HasIndex(x => x.Generation).IsUnique().HasDatabaseName("ux_vault_key_generations_generation");
    }
}

/// <summary>
/// EF Core configuration for <c>secrets</c>.
/// Enforces the §5.11 nullable uniqueness rule with two partial unique indexes:
/// <c>(scope, scope_id, name) WHERE scope_id IS NOT NULL</c> and <c>(scope, name) WHERE scope_id IS NULL</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SecretEntityConfiguration : IEntityTypeConfiguration<SecretEntity>
{
    public const string TableName = "secrets";

    public void Configure(EntityTypeBuilder<SecretEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.SecretId);

        builder.Property(x => x.SecretId).HasColumnName("secret_id").ValueGeneratedNever();
        builder.Property(x => x.KeyId).HasColumnName("key_id").IsRequired();
        builder.Property(x => x.FormatVersion).HasColumnName("format_version");
        builder.Property(x => x.Nonce).HasColumnName("nonce").IsRequired();
        builder.Property(x => x.Ciphertext).HasColumnName("ciphertext").IsRequired();
        builder.Property(x => x.Tag).HasColumnName("tag").IsRequired();
        builder.Property(x => x.AadIdentity).HasColumnName("aad_identity").IsRequired();
        builder.Property(x => x.Scope).HasColumnName("scope").IsRequired();
        builder.Property(x => x.ScopeId).HasColumnName("scope_id");
        builder.Property(x => x.Name).HasColumnName("name").IsRequired();
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.FingerprintHmac).HasColumnName("fingerprint_hmac");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.UpdatedByUserId).HasColumnName("updated_by_user_id");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.DeletedAtMs).HasColumnName("deleted_at_ms");

        builder.HasIndex(x => new { x.Scope, x.ScopeId, x.Name })
            .IsUnique()
            .HasFilter("scope_id IS NOT NULL")
            .HasDatabaseName("ux_secrets_scoped");

        builder.HasIndex(x => new { x.Scope, x.Name })
            .IsUnique()
            .HasFilter("scope_id IS NULL")
            .HasDatabaseName("ux_secrets_global");

        builder.HasIndex(x => x.KeyId).HasDatabaseName("ix_secrets_key_id");
    }
}

/// <summary>
/// EF Core configuration for <c>secret_grants</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SecretGrantEntityConfiguration : IEntityTypeConfiguration<SecretGrantEntity>
{
    public const string TableName = "secret_grants";

    public void Configure(EntityTypeBuilder<SecretGrantEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.GrantId);

        builder.Property(x => x.GrantId).HasColumnName("grant_id").ValueGeneratedNever();
        builder.Property(x => x.SecretId).HasColumnName("secret_id").IsRequired();
        builder.Property(x => x.PeerId).HasColumnName("peer_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.ProviderInstanceId).HasColumnName("provider_instance_id").IsRequired();
        builder.Property(x => x.RunId).HasColumnName("run_id").IsRequired();
        builder.Property(x => x.CapabilityName).HasColumnName("capability_name").IsRequired();
        builder.Property(x => x.CapabilityQualifier).HasColumnName("capability_qualifier");
        builder.Property(x => x.Generation).HasColumnName("generation");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.IssuedAtMs).HasColumnName("issued_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(x => new { x.PeerId, x.ProjectId, x.RunId }).HasDatabaseName("ix_secret_grants_peer_project_run");
        builder.HasIndex(x => x.SecretId).HasDatabaseName("ix_secret_grants_secret_id");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_secret_grants_expires_at");
    }
}

/// <summary>
/// EF Core configuration for <c>grant_generations</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class GrantGenerationEntityConfiguration : IEntityTypeConfiguration<GrantGenerationEntity>
{
    public const string TableName = "grant_generations";

    public void Configure(EntityTypeBuilder<GrantGenerationEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ScopeKey);

        builder.Property(x => x.ScopeKey).HasColumnName("scope_key").ValueGeneratedNever();
        builder.Property(x => x.Generation).HasColumnName("generation");
        builder.Property(x => x.Reason).HasColumnName("reason");
        builder.Property(x => x.UpdatedByUserId).HasColumnName("updated_by_user_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
    }
}

/// <summary>
/// EF Core configuration for <c>policy_versions</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class PolicyVersionEntityConfiguration : IEntityTypeConfiguration<PolicyVersionEntity>
{
    public const string TableName = "policy_versions";

    public void Configure(EntityTypeBuilder<PolicyVersionEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.PolicyVersionId);

        builder.Property(x => x.PolicyVersionId).HasColumnName("policy_version_id").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.TrustedBaseSha).HasColumnName("trusted_base_sha").IsRequired();
        builder.Property(x => x.PolicyDigest).HasColumnName("policy_digest").IsRequired();
        builder.Property(x => x.PolicyJson).HasColumnName("policy_json").IsRequired();
        builder.Property(x => x.TrustGroup).HasColumnName("trust_group").IsRequired();
        builder.Property(x => x.AutoMergeFrozen).HasColumnName("auto_merge_frozen");
        builder.Property(x => x.AllowEmptyProtectedPaths).HasColumnName("allow_empty_protected_paths");
        builder.Property(x => x.AuthorUserId).HasColumnName("author_user_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.SupersededAtMs).HasColumnName("superseded_at_ms");

        builder.HasIndex(x => new { x.ProjectId, x.Version }).IsUnique().HasDatabaseName("ux_policy_versions_project_version");
        builder.HasIndex(x => x.PolicyDigest).HasDatabaseName("ix_policy_versions_policy_digest");
    }
}

/// <summary>
/// EF Core configuration for <c>capability_manifests</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class CapabilityManifestEntityConfiguration : IEntityTypeConfiguration<CapabilityManifestEntity>
{
    public const string TableName = "capability_manifests";

    public void Configure(EntityTypeBuilder<CapabilityManifestEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ManifestDigest);

        builder.Property(x => x.ManifestDigest).HasColumnName("manifest_digest").ValueGeneratedNever();
        builder.Property(x => x.SubjectKind).HasColumnName("subject_kind").IsRequired();
        builder.Property(x => x.SubjectId).HasColumnName("subject_id").IsRequired();
        builder.Property(x => x.CapabilitiesJson).HasColumnName("capabilities_json").IsRequired();
        builder.Property(x => x.OutboundAllowlistJson).HasColumnName("outbound_allowlist_json");
        builder.Property(x => x.RequiresOwnerApproval).HasColumnName("requires_owner_approval");
        builder.Property(x => x.ApprovedByUserId).HasColumnName("approved_by_user_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ApprovedAtMs).HasColumnName("approved_at_ms");

        builder.HasIndex(x => new { x.SubjectKind, x.SubjectId }).HasDatabaseName("ix_capability_manifests_subject");
    }
}

/// <summary>
/// EF Core configuration for <c>protected_path_sets</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ProtectedPathSetEntityConfiguration : IEntityTypeConfiguration<ProtectedPathSetEntity>
{
    public const string TableName = "protected_path_sets";

    public void Configure(EntityTypeBuilder<ProtectedPathSetEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.PathSetId);

        builder.Property(x => x.PathSetId).HasColumnName("path_set_id").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.PathsJson).HasColumnName("paths_json").IsRequired();
        builder.Property(x => x.AllowEmpty).HasColumnName("allow_empty");
        builder.Property(x => x.Source).HasColumnName("source").IsRequired();
        builder.Property(x => x.Digest).HasColumnName("digest").IsRequired();
        builder.Property(x => x.UpdatedByUserId).HasColumnName("updated_by_user_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(x => new { x.ProjectId, x.Version }).IsUnique().HasDatabaseName("ux_protected_path_sets_project_version");
    }
}

/// <summary>
/// EF Core configuration for <c>secret_request_bindings</c> (ephemeral refs and hashes only, never plaintext secrets).
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SecretRequestBindingEntityConfiguration : IEntityTypeConfiguration<SecretRequestBindingEntity>
{
    public const string TableName = "secret_request_bindings";

    public void Configure(EntityTypeBuilder<SecretRequestBindingEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.RefId);

        builder.Property(x => x.RefId).HasColumnName("ref_id").ValueGeneratedNever();
        builder.Property(x => x.RefHash).HasColumnName("ref_hash").IsRequired();
        builder.Property(x => x.RequestId).HasColumnName("request_id").IsRequired();
        builder.Property(x => x.SessionId).HasColumnName("session_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.Operation).HasColumnName("operation").IsRequired();
        builder.Property(x => x.Consumer).HasColumnName("consumer").IsRequired();
        builder.Property(x => x.ConsumerPeerId).HasColumnName("consumer_peer_id").IsRequired();
        builder.Property(x => x.Consumed).HasColumnName("consumed");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ConsumedAtMs).HasColumnName("consumed_at_ms");

        builder.HasIndex(x => x.RefHash).IsUnique().HasDatabaseName("ux_secret_request_bindings_ref_hash");
        builder.HasIndex(x => x.RequestId).HasDatabaseName("ix_secret_request_bindings_request_id");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_secret_request_bindings_expires_at");
    }
}
