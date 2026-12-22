using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="JournalGenerationEntity"/> to <c>journal_generations</c>.
/// </summary>
public sealed class JournalGenerationEntityConfiguration : IEntityTypeConfiguration<JournalGenerationEntity>
{
    public const string TableName = "journal_generations";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<JournalGenerationEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_journal_generations_state", "state IN ('open', 'sealed', 'quarantined')");
        });

        builder.HasKey(e => new { e.ThreadId, e.Generation }).HasName("pk_journal_generations");

        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Generation).HasColumnName("generation").ValueGeneratedNever();
        builder.Property(e => e.OwnerPeerId).HasColumnName("owner_peer_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.RelativePath).HasColumnName("relative_path").IsRequired();
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.LastSeq).HasColumnName("last_seq");
        builder.Property(e => e.ByteEnd).HasColumnName("byte_end");
        builder.Property(e => e.LastSha256).HasColumnName("last_sha256");
        builder.Property(e => e.OpenedAtMs).HasColumnName("opened_at_ms");
        builder.Property(e => e.SealedAtMs).HasColumnName("sealed_at_ms");

        builder.HasIndex(e => e.ThreadId, "ux_journal_generations_open").IsUnique().HasFilter("state = 'open'");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="JournalRefEntity"/> to <c>journal_refs</c>.
/// </summary>
public sealed class JournalRefEntityConfiguration : IEntityTypeConfiguration<JournalRefEntity>
{
    public const string TableName = "journal_refs";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<JournalRefEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.ThreadId, e.Generation, e.Seq }).HasName("pk_journal_refs");

        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Generation).HasColumnName("generation").ValueGeneratedNever();
        builder.Property(e => e.Seq).HasColumnName("seq").ValueGeneratedNever();
        builder.Property(e => e.FrameId).HasColumnName("frame_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.ByteEnd).HasColumnName("byte_end");
        builder.Property(e => e.FrameSha256).HasColumnName("frame_sha256").IsRequired();
        builder.Property(e => e.PrevSha256).HasColumnName("prev_sha256");
        builder.Property(e => e.RecoveredOrphan).HasColumnName("recovered_orphan");
        builder.Property(e => e.CommittedAtMs).HasColumnName("committed_at_ms");

        builder.HasIndex(e => e.FrameId, "ux_journal_refs_frame").IsUnique();
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="AttachmentManifestEntity"/> to <c>attachment_manifests</c>.
/// </summary>
public sealed class AttachmentManifestEntityConfiguration : IEntityTypeConfiguration<AttachmentManifestEntity>
{
    public const string TableName = "attachment_manifests";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<AttachmentManifestEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.AttachmentId).HasName("pk_attachment_manifests");

        builder.Property(e => e.AttachmentId).HasColumnName("attachment_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.RunId).HasColumnName("run_id");
        builder.Property(e => e.ContentDigest).HasColumnName("content_digest").IsRequired();
        builder.Property(e => e.CasPath).HasColumnName("cas_path").IsRequired();
        builder.Property(e => e.MediaType).HasColumnName("media_type").IsRequired();
        builder.Property(e => e.SizeBytes).HasColumnName("size_bytes");
        builder.Property(e => e.FileName).HasColumnName("file_name");
        builder.Property(e => e.CreatedByUserId).HasColumnName("created_by_user_id");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => new { e.ThreadId, e.CreatedAtMs }, "ix_attachment_manifests_thread");
        builder.HasIndex(e => e.ContentDigest, "ix_attachment_manifests_digest");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="CheckpointEntity"/> to <c>checkpoints</c>.
/// </summary>
public sealed class CheckpointEntityConfiguration : IEntityTypeConfiguration<CheckpointEntity>
{
    public const string TableName = "checkpoints";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<CheckpointEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.ThreadId, e.Ordinal }).HasName("pk_checkpoints");

        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Ordinal).HasColumnName("ordinal").ValueGeneratedNever();
        builder.Property(e => e.RefName).HasColumnName("ref_name").IsRequired();
        builder.Property(e => e.Revision).HasColumnName("revision").IsRequired();
        builder.Property(e => e.TreeDigest).HasColumnName("tree_digest");
        builder.Property(e => e.WorktreeId).HasColumnName("worktree_id");
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.IsPreRollback).HasColumnName("is_pre_rollback");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="CheckpointGapEntity"/> to <c>checkpoint_gaps</c>.
/// </summary>
public sealed class CheckpointGapEntityConfiguration : IEntityTypeConfiguration<CheckpointGapEntity>
{
    public const string TableName = "checkpoint_gaps";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<CheckpointGapEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.ThreadId, e.Ordinal, e.Path }).HasName("pk_checkpoint_gaps");

        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Ordinal).HasColumnName("ordinal").ValueGeneratedNever();
        builder.Property(e => e.Path).HasColumnName("path").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.SizeBytes).HasColumnName("size_bytes");
        builder.Property(e => e.Reason).HasColumnName("reason").IsRequired();
        builder.Property(e => e.ExcludedByUserId).HasColumnName("excluded_by_user_id");
        builder.Property(e => e.ExcludedAtMs).HasColumnName("excluded_at_ms");

        builder.HasIndex(e => e.ThreadId, "ix_checkpoint_gaps_unexcluded").HasFilter("excluded_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="WorktreeLeaseEntity"/> to <c>worktree_leases</c>.
/// </summary>
public sealed class WorktreeLeaseEntityConfiguration : IEntityTypeConfiguration<WorktreeLeaseEntity>
{
    public const string TableName = "worktree_leases";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<WorktreeLeaseEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_worktree_leases_fence_token", "fence_token > 0");
            table.HasCheckConstraint("ck_worktree_leases_expiry", "expires_at_ms >= acquired_at_ms");
        });

        builder.HasKey(e => e.LeaseId).HasName("pk_worktree_leases");

        builder.Property(e => e.LeaseId).HasColumnName("lease_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.WorktreeId).HasColumnName("worktree_id").IsRequired();
        builder.Property(e => e.HolderId).HasColumnName("holder_id").IsRequired();
        builder.Property(e => e.FenceToken).HasColumnName("fence_token");
        builder.Property(e => e.IsTakeover).HasColumnName("is_takeover");
        builder.Property(e => e.HumanUserId).HasColumnName("human_user_id");
        builder.Property(e => e.ThreadId).HasColumnName("thread_id");
        builder.Property(e => e.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(e => e.AcquiredAtMs).HasColumnName("acquired_at_ms");
        builder.Property(e => e.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(e => e.ReleasedAtMs).HasColumnName("released_at_ms");

        builder.HasIndex(e => e.WorktreeId, "ux_worktree_leases_live").IsUnique().HasFilter("released_at_ms IS NULL");
        builder.HasIndex(e => new { e.WorktreeId, e.FenceToken }, "ux_worktree_leases_fence").IsUnique();
    }
}
