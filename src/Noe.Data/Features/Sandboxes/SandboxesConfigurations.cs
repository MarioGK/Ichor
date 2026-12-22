using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// EF Core configuration for <c>sandboxes</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SandboxEntityConfiguration : IEntityTypeConfiguration<SandboxEntity>
{
    public const string TableName = "sandboxes";

    public void Configure(EntityTypeBuilder<SandboxEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.SandboxId);

        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id").ValueGeneratedNever();
        builder.Property(x => x.ExternalId).HasColumnName("external_id").IsRequired();
        builder.Property(x => x.Provider).HasColumnName("provider").IsRequired();
        builder.Property(x => x.Pool).HasColumnName("pool").IsRequired();
        builder.Property(x => x.RuntimeType).HasColumnName("runtime_type").IsRequired();
        builder.Property(x => x.Shape).HasColumnName("shape").IsRequired();
        builder.Property(x => x.Region).HasColumnName("region").IsRequired();
        builder.Property(x => x.DiskGb).HasColumnName("disk_gb");
        builder.Property(x => x.Generation).HasColumnName("generation");
        builder.Property(x => x.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.StateVersion).HasColumnName("state_version");
        builder.Property(x => x.TrustGroup).HasColumnName("trust_group").IsRequired();
        builder.Property(x => x.AutoSleep).HasColumnName("auto_sleep");
        builder.Property(x => x.IdleTimeoutSeconds).HasColumnName("idle_timeout_seconds");
        builder.Property(x => x.AutoWake).HasColumnName("auto_wake");
        builder.Property(x => x.AutoDeleteSeconds).HasColumnName("auto_delete_seconds");
        builder.Property(x => x.GuestPort).HasColumnName("guest_port");
        builder.Property(x => x.SourceSnapshotId).HasColumnName("source_snapshot_id");
        builder.Property(x => x.MeshPeerId).HasColumnName("mesh_peer_id");
        builder.Property(x => x.ReadinessStage).HasColumnName("readiness_stage");
        builder.Property(x => x.MetadataJson).HasColumnName("metadata_json");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.LastActivityAtMs).HasColumnName("last_activity_at_ms");
        builder.Property(x => x.DeletedAtMs).HasColumnName("deleted_at_ms");

        builder.HasIndex(x => x.ExternalId).IsUnique().HasDatabaseName("ux_sandboxes_external_id");
        builder.HasIndex(x => new { x.Pool, x.State }).HasDatabaseName("ix_sandboxes_pool_state");
        builder.HasIndex(x => new { x.TrustGroup, x.State }).HasDatabaseName("ix_sandboxes_trust_group_state");
    }
}

/// <summary>
/// EF Core configuration for <c>sandbox_intents</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SandboxIntentEntityConfiguration : IEntityTypeConfiguration<SandboxIntentEntity>
{
    public const string TableName = "sandbox_intents";

    public void Configure(EntityTypeBuilder<SandboxIntentEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.IntentId);

        builder.Property(x => x.IntentId).HasColumnName("intent_id").ValueGeneratedNever();
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id").IsRequired();
        builder.Property(x => x.IdempotencyKey).HasColumnName("idempotency_key").IsRequired();
        builder.Property(x => x.Pool).HasColumnName("pool").IsRequired();
        builder.Property(x => x.RuntimeType).HasColumnName("runtime_type").IsRequired();
        builder.Property(x => x.Shape).HasColumnName("shape").IsRequired();
        builder.Property(x => x.Region).HasColumnName("region").IsRequired();
        builder.Property(x => x.DiskGb).HasColumnName("disk_gb");
        builder.Property(x => x.TrustGroup).HasColumnName("trust_group").IsRequired();
        builder.Property(x => x.RequestDigest).HasColumnName("request_digest").IsRequired();
        builder.Property(x => x.RequestJson).HasColumnName("request_json").IsRequired();
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.ExternalId).HasColumnName("external_id");
        builder.Property(x => x.HttpStatusCode).HasColumnName("http_status_code");
        builder.Property(x => x.Replayed).HasColumnName("replayed");
        builder.Property(x => x.LastError).HasColumnName("last_error");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");

        builder.HasIndex(x => x.IdempotencyKey).IsUnique().HasDatabaseName("ux_sandbox_intents_idempotency_key");
        builder.HasIndex(x => new { x.SandboxId, x.State }).HasDatabaseName("ix_sandbox_intents_sandbox_state");
    }
}

/// <summary>
/// EF Core configuration for <c>placement_reservations</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class PlacementReservationEntityConfiguration : IEntityTypeConfiguration<PlacementReservationEntity>
{
    public const string TableName = "placement_reservations";

    public void Configure(EntityTypeBuilder<PlacementReservationEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ReservationId);

        builder.Property(x => x.ReservationId).HasColumnName("reservation_id").ValueGeneratedNever();
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id");
        builder.Property(x => x.HostPeerId).HasColumnName("host_peer_id");
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(x => x.TrustGroup).HasColumnName("trust_group").IsRequired();
        builder.Property(x => x.TurnSlots).HasColumnName("turn_slots");
        builder.Property(x => x.EstimatedRamMb).HasColumnName("estimated_ram_mb");
        builder.Property(x => x.EstimatedDiskGrowthGib).HasColumnName("estimated_disk_growth_gib");
        builder.Property(x => x.ReservedBudgetUsd).HasColumnName("reserved_budget_usd");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ReleasedAtMs).HasColumnName("released_at_ms");

        builder.HasIndex(x => new { x.SandboxId, x.State }).HasDatabaseName("ix_placement_reservations_sandbox_state");
        builder.HasIndex(x => new { x.ProjectId, x.ThreadId }).HasDatabaseName("ix_placement_reservations_project_thread");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_placement_reservations_expires_at");
    }
}

/// <summary>
/// EF Core configuration for <c>lifecycle_holds</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class LifecycleHoldEntityConfiguration : IEntityTypeConfiguration<LifecycleHoldEntity>
{
    public const string TableName = "lifecycle_holds";

    public void Configure(EntityTypeBuilder<LifecycleHoldEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.HoldId);

        builder.Property(x => x.HoldId).HasColumnName("hold_id").ValueGeneratedNever();
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id").IsRequired();
        builder.Property(x => x.Kind).HasColumnName("kind").IsRequired();
        builder.Property(x => x.OwnerRef).HasColumnName("owner_ref").IsRequired();
        builder.Property(x => x.ThreadId).HasColumnName("thread_id");
        builder.Property(x => x.Reason).HasColumnName("reason");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.AcquiredAtMs).HasColumnName("acquired_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ReleasedAtMs).HasColumnName("released_at_ms");

        builder.HasIndex(x => new { x.SandboxId, x.State }).HasDatabaseName("ix_lifecycle_holds_sandbox_state");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_lifecycle_holds_expires_at");
    }
}

/// <summary>
/// EF Core configuration for <c>evacuation_manifests</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EvacuationManifestEntityConfiguration : IEntityTypeConfiguration<EvacuationManifestEntity>
{
    public const string TableName = "evacuation_manifests";

    public void Configure(EntityTypeBuilder<EvacuationManifestEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ManifestId);

        builder.Property(x => x.ManifestId).HasColumnName("manifest_id").ValueGeneratedNever();
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id").IsRequired();
        builder.Property(x => x.ExternalId).HasColumnName("external_id").IsRequired();
        builder.Property(x => x.SandboxGeneration).HasColumnName("sandbox_generation");
        builder.Property(x => x.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(x => x.ManifestDigest).HasColumnName("manifest_digest").IsRequired();
        builder.Property(x => x.ThreadsJson).HasColumnName("threads_json").IsRequired();
        builder.Property(x => x.ScratchDirectoriesJson).HasColumnName("scratch_directories_json").IsRequired();
        builder.Property(x => x.RetainedArtifactDigestsJson).HasColumnName("retained_artifact_digests_json").IsRequired();
        builder.Property(x => x.UserApprovedExclusionsJson).HasColumnName("user_approved_exclusions_json").IsRequired();
        builder.Property(x => x.HasUnresolvedGaps).HasColumnName("has_unresolved_gaps");
        builder.Property(x => x.AllMandatoryAccountedFor).HasColumnName("all_mandatory_accounted_for");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(x => new { x.SandboxId, x.SandboxGeneration, x.ManifestDigest })
            .IsUnique()
            .HasDatabaseName("ux_evacuation_manifests_sandbox_gen_digest");
    }
}

/// <summary>
/// EF Core configuration for <c>evacuation_acks</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EvacuationAckEntityConfiguration : IEntityTypeConfiguration<EvacuationAckEntity>
{
    public const string TableName = "evacuation_acks";

    public void Configure(EntityTypeBuilder<EvacuationAckEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.AckId);

        builder.Property(x => x.AckId).HasColumnName("ack_id").ValueGeneratedNever();
        builder.Property(x => x.ManifestId).HasColumnName("manifest_id").IsRequired();
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id").IsRequired();
        builder.Property(x => x.SandboxGeneration).HasColumnName("sandbox_generation");
        builder.Property(x => x.ManifestDigest).HasColumnName("manifest_digest").IsRequired();
        builder.Property(x => x.ReplicatedToPeerId).HasColumnName("replicated_to_peer_id").IsRequired();
        builder.Property(x => x.AnchorReachable).HasColumnName("anchor_reachable");
        builder.Property(x => x.AllTransfersCertain).HasColumnName("all_transfers_certain");
        builder.Property(x => x.AcknowledgedThreadsJson).HasColumnName("acknowledged_threads_json").IsRequired();
        builder.Property(x => x.JournalByteLength).HasColumnName("journal_byte_length");
        builder.Property(x => x.JournalSha256).HasColumnName("journal_sha256");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.AcknowledgedAtMs).HasColumnName("acknowledged_at_ms");

        builder.HasIndex(x => x.ManifestId).HasDatabaseName("ix_evacuation_acks_manifest_id");
        builder.HasIndex(x => new { x.SandboxId, x.SandboxGeneration }).HasDatabaseName("ix_evacuation_acks_sandbox_gen");
    }
}

/// <summary>
/// EF Core configuration for <c>deletion_receipts</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class DeletionReceiptEntityConfiguration : IEntityTypeConfiguration<DeletionReceiptEntity>
{
    public const string TableName = "deletion_receipts";

    public void Configure(EntityTypeBuilder<DeletionReceiptEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ReceiptId);

        builder.Property(x => x.ReceiptId).HasColumnName("receipt_id").ValueGeneratedNever();
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id").IsRequired();
        builder.Property(x => x.ExternalId).HasColumnName("external_id").IsRequired();
        builder.Property(x => x.SandboxGeneration).HasColumnName("sandbox_generation");
        builder.Property(x => x.EvacuationManifestId).HasColumnName("evacuation_manifest_id").IsRequired();
        builder.Property(x => x.EvacuationManifestDigest).HasColumnName("evacuation_manifest_digest").IsRequired();
        builder.Property(x => x.VerificationAckId).HasColumnName("verification_ack_id").IsRequired();
        builder.Property(x => x.NetBirdPeerCleanupScheduled).HasColumnName("netbird_peer_cleanup_scheduled");
        builder.Property(x => x.IssuedBy).HasColumnName("issued_by");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.IssuedAtMs).HasColumnName("issued_at_ms");
        builder.Property(x => x.ConfirmedDeletedAtMs).HasColumnName("confirmed_deleted_at_ms");

        builder.HasIndex(x => new { x.SandboxId, x.SandboxGeneration })
            .IsUnique()
            .HasDatabaseName("ux_deletion_receipts_sandbox_gen");
    }
}

/// <summary>
/// EF Core configuration for <c>base_snapshots</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class BaseSnapshotEntityConfiguration : IEntityTypeConfiguration<BaseSnapshotEntity>
{
    public const string TableName = "base_snapshots";

    public void Configure(EntityTypeBuilder<BaseSnapshotEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.SnapshotId);

        builder.Property(x => x.SnapshotId).HasColumnName("snapshot_id").ValueGeneratedNever();
        builder.Property(x => x.StampDigest).HasColumnName("stamp_digest").IsRequired();
        builder.Property(x => x.PoolName).HasColumnName("pool_name").IsRequired();
        builder.Property(x => x.Mode).HasColumnName("mode").IsRequired();
        builder.Property(x => x.RuntimeType).HasColumnName("runtime_type").IsRequired();
        builder.Property(x => x.Region).HasColumnName("region").IsRequired();
        builder.Property(x => x.Architecture).HasColumnName("architecture").IsRequired();
        builder.Property(x => x.DiskGb).HasColumnName("disk_gb");
        builder.Property(x => x.StoredBytes).HasColumnName("stored_bytes");
        builder.Property(x => x.TemplateDigest).HasColumnName("template_digest").IsRequired();
        builder.Property(x => x.SetupScriptDigest).HasColumnName("setup_script_digest").IsRequired();
        builder.Property(x => x.NoeVersion).HasColumnName("noe_version").IsRequired();
        builder.Property(x => x.CliVersionsJson).HasColumnName("cli_versions_json").IsRequired();
        builder.Property(x => x.TemplateSettingsJson).HasColumnName("template_settings_json");
        builder.Property(x => x.SourceSandboxExternalId).HasColumnName("source_sandbox_external_id");
        builder.Property(x => x.ExternalSnapshotRef).HasColumnName("external_snapshot_ref");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.CredentialFreeVerified).HasColumnName("credential_free_verified");
        builder.Property(x => x.HygienePassed).HasColumnName("hygiene_passed");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.RetiredAtMs).HasColumnName("retired_at_ms");

        builder.HasIndex(x => x.StampDigest).IsUnique().HasDatabaseName("ux_base_snapshots_stamp_digest");
        builder.HasIndex(x => new { x.PoolName, x.State }).HasDatabaseName("ix_base_snapshots_pool_state");
    }
}

/// <summary>
/// EF Core configuration for <c>snapshot_dependencies</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SnapshotDependencyEntityConfiguration : IEntityTypeConfiguration<SnapshotDependencyEntity>
{
    public const string TableName = "snapshot_dependencies";

    public void Configure(EntityTypeBuilder<SnapshotDependencyEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => new { x.SnapshotId, x.DependentKind, x.DependentId });

        builder.Property(x => x.SnapshotId).HasColumnName("snapshot_id").ValueGeneratedNever();
        builder.Property(x => x.DependentKind).HasColumnName("dependent_kind").ValueGeneratedNever();
        builder.Property(x => x.DependentId).HasColumnName("dependent_id").ValueGeneratedNever();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ReleasedAtMs).HasColumnName("released_at_ms");
    }
}

/// <summary>
/// EF Core configuration for <c>budget_reservations</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class BudgetReservationEntityConfiguration : IEntityTypeConfiguration<BudgetReservationEntity>
{
    public const string TableName = "budget_reservations";

    public void Configure(EntityTypeBuilder<BudgetReservationEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ReservationId);

        builder.Property(x => x.ReservationId).HasColumnName("reservation_id").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.ThreadId).HasColumnName("thread_id");
        builder.Property(x => x.SandboxId).HasColumnName("sandbox_id");
        builder.Property(x => x.ReservedUsd).HasColumnName("reserved_usd");
        builder.Property(x => x.ActualUsd).HasColumnName("actual_usd");
        builder.Property(x => x.Purpose).HasColumnName("purpose").IsRequired();
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.SettledAtMs).HasColumnName("settled_at_ms");

        builder.HasIndex(x => new { x.ProjectId, x.State }).HasDatabaseName("ix_budget_reservations_project_state");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_budget_reservations_expires_at");
    }
}

/// <summary>
/// EF Core configuration for <c>quota_leases</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class QuotaLeaseEntityConfiguration : IEntityTypeConfiguration<QuotaLeaseEntity>
{
    public const string TableName = "quota_leases";

    public void Configure(EntityTypeBuilder<QuotaLeaseEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.LeaseId);

        builder.Property(x => x.LeaseId).HasColumnName("lease_id").ValueGeneratedNever();
        builder.Property(x => x.ProviderAccountId).HasColumnName("provider_account_id").IsRequired();
        builder.Property(x => x.PeerId).HasColumnName("peer_id").IsRequired();
        builder.Property(x => x.RpmQuota).HasColumnName("rpm_quota");
        builder.Property(x => x.TpmQuota).HasColumnName("tpm_quota");
        builder.Property(x => x.ConcurrencyQuota).HasColumnName("concurrency_quota");
        builder.Property(x => x.CostCapUsd).HasColumnName("cost_cap_usd");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.IssuedAtMs).HasColumnName("issued_at_ms");
        builder.Property(x => x.RenewedAtMs).HasColumnName("renewed_at_ms");
        builder.Property(x => x.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(x => x.ReleasedAtMs).HasColumnName("released_at_ms");

        builder.HasIndex(x => new { x.ProviderAccountId, x.State }).HasDatabaseName("ix_quota_leases_account_state");
        builder.HasIndex(x => new { x.PeerId, x.State }).HasDatabaseName("ix_quota_leases_peer_state");
        builder.HasIndex(x => x.ExpiresAtMs).HasDatabaseName("ix_quota_leases_expires_at");
    }
}
