using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// EF Core configuration for <c>run_facts</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class RunFactEntityConfiguration : IEntityTypeConfiguration<RunFactEntity>
{
    public const string TableName = "run_facts";

    public void Configure(EntityTypeBuilder<RunFactEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.FactId);

        builder.Property(x => x.FactId).HasColumnName("fact_id").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.ThreadId).HasColumnName("thread_id");
        builder.Property(x => x.RunId).HasColumnName("run_id");
        builder.Property(x => x.SpecialistRole).HasColumnName("specialist_role");
        builder.Property(x => x.Provider).HasColumnName("provider").IsRequired();
        builder.Property(x => x.ModelId).HasColumnName("model_id").IsRequired();
        builder.Property(x => x.Outcome).HasColumnName("outcome").IsRequired();
        builder.Property(x => x.InputTokens).HasColumnName("input_tokens");
        builder.Property(x => x.OutputTokens).HasColumnName("output_tokens");
        builder.Property(x => x.CacheHitTokens).HasColumnName("cache_hit_tokens");
        builder.Property(x => x.CacheMissTokens).HasColumnName("cache_miss_tokens");
        builder.Property(x => x.CostUsd).HasColumnName("cost_usd");
        builder.Property(x => x.DurationMs).HasColumnName("duration_ms");
        builder.Property(x => x.FaultKind).HasColumnName("fault_kind");
        builder.Property(x => x.EnvDigest).HasColumnName("env_digest");
        builder.Property(x => x.RecordedAtMs).HasColumnName("recorded_at_ms");

        builder.HasIndex(x => new { x.ProjectId, x.RecordedAtMs }).HasDatabaseName("ix_run_facts_project_time");
        builder.HasIndex(x => x.RunId).HasDatabaseName("ix_run_facts_run_id");
        builder.HasIndex(x => new { x.Provider, x.ModelId }).HasDatabaseName("ix_run_facts_provider_model");
    }
}

/// <summary>
/// EF Core configuration for <c>needs_you</c> (no plaintext secret storage).
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class NeedsYouEntityConfiguration : IEntityTypeConfiguration<NeedsYouEntity>
{
    public const string TableName = "needs_you";

    public void Configure(EntityTypeBuilder<NeedsYouEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.RequestId);

        builder.Property(x => x.RequestId).HasColumnName("request_id").ValueGeneratedNever();
        builder.Property(x => x.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.ThreadId).HasColumnName("thread_id");
        builder.Property(x => x.Kind).HasColumnName("kind").IsRequired();
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.Title).HasColumnName("title").IsRequired();
        builder.Property(x => x.Summary).HasColumnName("summary");
        builder.Property(x => x.OptionsJson).HasColumnName("options_json");
        builder.Property(x => x.Urgent).HasColumnName("urgent");
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.ClaimedByUserId).HasColumnName("claimed_by_user_id");
        builder.Property(x => x.ClaimedAtMs).HasColumnName("claimed_at_ms");
        builder.Property(x => x.AnsweredByUserId).HasColumnName("answered_by_user_id");
        builder.Property(x => x.AnswerRef).HasColumnName("answer_ref");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ResolvedAtMs).HasColumnName("resolved_at_ms");

        builder.HasIndex(x => new { x.WorkspaceId, x.State, x.CreatedAtMs }).HasDatabaseName("ix_needs_you_ws_state_created");
        builder.HasIndex(x => new { x.ProjectId, x.State }).HasDatabaseName("ix_needs_you_project_state");
        builder.HasIndex(x => x.ThreadId).HasDatabaseName("ix_needs_you_thread_id");
    }
}

/// <summary>
/// EF Core configuration for <c>needs_you_claims</c> (<c>UNIQUE(request_id)</c> for atomic first-responder claims).
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class NeedsYouClaimEntityConfiguration : IEntityTypeConfiguration<NeedsYouClaimEntity>
{
    public const string TableName = "needs_you_claims";

    public void Configure(EntityTypeBuilder<NeedsYouClaimEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ClaimId);

        builder.Property(x => x.ClaimId).HasColumnName("claim_id").ValueGeneratedNever();
        builder.Property(x => x.RequestId).HasColumnName("request_id").IsRequired();
        builder.Property(x => x.ClaimedByUserId).HasColumnName("claimed_by_user_id").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.ClaimedAtMs).HasColumnName("claimed_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ReleasedAtMs).HasColumnName("released_at_ms");

        builder.HasIndex(x => x.RequestId).IsUnique().HasDatabaseName("ux_needs_you_claims_request_id");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_needs_you_claims_expires_at");
    }
}

/// <summary>
/// EF Core configuration for <c>model_profiles</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ModelProfileEntityConfiguration : IEntityTypeConfiguration<ModelProfileEntity>
{
    public const string TableName = "model_profiles";

    public void Configure(EntityTypeBuilder<ModelProfileEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => new { x.ProfileId, x.Version });

        builder.Property(x => x.ProfileId).HasColumnName("profile_id").ValueGeneratedNever();
        builder.Property(x => x.Version).HasColumnName("version").ValueGeneratedNever();
        builder.Property(x => x.Provider).HasColumnName("provider").IsRequired();
        builder.Property(x => x.ModelId).HasColumnName("model_id").IsRequired();
        builder.Property(x => x.Tier).HasColumnName("tier").IsRequired();
        builder.Property(x => x.ContextWindowTokens).HasColumnName("context_window_tokens");
        builder.Property(x => x.MaxOutputTokens).HasColumnName("max_output_tokens");
        builder.Property(x => x.ReasoningEffort).HasColumnName("reasoning_effort");
        builder.Property(x => x.CapabilitiesJson).HasColumnName("capabilities_json").IsRequired();
        builder.Property(x => x.Active).HasColumnName("active");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(x => new { x.Provider, x.Active }).HasDatabaseName("ix_model_profiles_provider_active");
    }
}

/// <summary>
/// EF Core configuration for <c>provider_profiles</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ProviderProfileEntityConfiguration : IEntityTypeConfiguration<ProviderProfileEntity>
{
    public const string TableName = "provider_profiles";

    public void Configure(EntityTypeBuilder<ProviderProfileEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ProviderProfileId);

        builder.Property(x => x.ProviderProfileId).HasColumnName("provider_profile_id").ValueGeneratedNever();
        builder.Property(x => x.Provider).HasColumnName("provider").IsRequired();
        builder.Property(x => x.Endpoint).HasColumnName("endpoint").IsRequired();
        builder.Property(x => x.Version).HasColumnName("version");
        builder.Property(x => x.ModelIdFormat).HasColumnName("model_id_format").IsRequired();
        builder.Property(x => x.WireApi).HasColumnName("wire_api").IsRequired();
        builder.Property(x => x.ReasoningParamPath).HasColumnName("reasoning_param_path");
        builder.Property(x => x.PricingJson).HasColumnName("pricing_json").IsRequired();
        builder.Property(x => x.CapabilitiesJson).HasColumnName("capabilities_json").IsRequired();
        builder.Property(x => x.EffectiveFromMs).HasColumnName("effective_from_ms");
        builder.Property(x => x.EffectiveUntilMs).HasColumnName("effective_until_ms");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(x => new { x.Provider, x.Endpoint, x.Version })
            .IsUnique()
            .HasDatabaseName("ux_provider_profiles_provider_endpoint_version");
        builder.HasIndex(x => new { x.Provider, x.EffectiveFromMs }).HasDatabaseName("ix_provider_profiles_effective_from");
    }
}

/// <summary>
/// EF Core configuration for <c>push_subscriptions</c>.
/// [ConsistencyClass.Lww]
/// </summary>
public sealed class PushSubscriptionEntityConfiguration : IEntityTypeConfiguration<PushSubscriptionEntity>
{
    public const string TableName = "push_subscriptions";

    public void Configure(EntityTypeBuilder<PushSubscriptionEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.SubscriptionId);

        builder.Property(x => x.SubscriptionId).HasColumnName("subscription_id").ValueGeneratedNever();
        builder.Property(x => x.UserId).HasColumnName("user_id").IsRequired();
        builder.Property(x => x.DeviceId).HasColumnName("device_id").IsRequired();
        builder.Property(x => x.Endpoint).HasColumnName("endpoint").IsRequired();
        builder.Property(x => x.P256dhKey).HasColumnName("p256dh_key").IsRequired();
        builder.Property(x => x.AuthKey).HasColumnName("auth_key").IsRequired();
        builder.Property(x => x.Active).HasColumnName("active");
        builder.Property(x => x.HlcPhysicalMs).HasColumnName("hlc_physical_ms");
        builder.Property(x => x.HlcLogical).HasColumnName("hlc_logical");
        builder.Property(x => x.OriginPeerId).HasColumnName("origin_peer_id").IsRequired();
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(x => x.Endpoint).IsUnique().HasDatabaseName("ux_push_subscriptions_endpoint");
        builder.HasIndex(x => new { x.UserId, x.DeviceId }).HasDatabaseName("ix_push_subscriptions_user_device");
    }
}

/// <summary>
/// EF Core configuration for <c>restore_drills</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class RestoreDrillEntityConfiguration : IEntityTypeConfiguration<RestoreDrillEntity>
{
    public const string TableName = "restore_drills";

    public void Configure(EntityTypeBuilder<RestoreDrillEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.DrillId);

        builder.Property(x => x.DrillId).HasColumnName("drill_id").ValueGeneratedNever();
        builder.Property(x => x.BackupManifestId).HasColumnName("backup_manifest_id").IsRequired();
        builder.Property(x => x.TargetKind).HasColumnName("target_kind").IsRequired();
        builder.Property(x => x.Outcome).HasColumnName("outcome").IsRequired();
        builder.Property(x => x.DurationMs).HasColumnName("duration_ms");
        builder.Property(x => x.VerifiedRows).HasColumnName("verified_rows");
        builder.Property(x => x.IntegrityOk).HasColumnName("integrity_ok");
        builder.Property(x => x.NewIncarnationMinted).HasColumnName("new_incarnation_minted");
        builder.Property(x => x.DiagnosticsJson).HasColumnName("diagnostics_json");
        builder.Property(x => x.RunByUserId).HasColumnName("run_by_user_id");
        builder.Property(x => x.ExecutedAtMs).HasColumnName("executed_at_ms");

        builder.HasIndex(x => x.BackupManifestId).HasDatabaseName("ix_restore_drills_backup_manifest_id");
        builder.HasIndex(x => x.ExecutedAtMs).HasDatabaseName("ix_restore_drills_executed_at");
    }
}

/// <summary>
/// EF Core configuration for <c>backup_manifests</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class BackupManifestEntityConfiguration : IEntityTypeConfiguration<BackupManifestEntity>
{
    public const string TableName = "backup_manifests";

    public void Configure(EntityTypeBuilder<BackupManifestEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ManifestId);

        builder.Property(x => x.ManifestId).HasColumnName("manifest_id").ValueGeneratedNever();
        builder.Property(x => x.PeerId).HasColumnName("peer_id").IsRequired();
        builder.Property(x => x.Incarnation).HasColumnName("incarnation");
        builder.Property(x => x.SchemaVersion).HasColumnName("schema_version").IsRequired();
        builder.Property(x => x.DbFileRef).HasColumnName("db_file_ref").IsRequired();
        builder.Property(x => x.DbSha256).HasColumnName("db_sha256").IsRequired();
        builder.Property(x => x.DbSizeBytes).HasColumnName("db_size_bytes");
        builder.Property(x => x.JournalsManifestDigest).HasColumnName("journals_manifest_digest");
        builder.Property(x => x.TotalSizeBytes).HasColumnName("total_size_bytes");
        builder.Property(x => x.Encrypted).HasColumnName("encrypted");
        builder.Property(x => x.KeyId).HasColumnName("key_id");
        builder.Property(x => x.StorageLocation).HasColumnName("storage_location");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");

        builder.HasIndex(x => new { x.PeerId, x.Incarnation, x.CreatedAtMs })
            .HasDatabaseName("ix_backup_manifests_peer_incarnation_created");
    }
}
