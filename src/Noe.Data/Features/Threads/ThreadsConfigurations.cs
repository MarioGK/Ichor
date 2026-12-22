using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="ThreadEntity"/> to <c>threads</c>.
/// </summary>
public sealed class ThreadEntityConfiguration : IEntityTypeConfiguration<ThreadEntity>
{
    public const string TableName = "threads";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<ThreadEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_threads_kind", "kind IN ('bot', 'specialist', 'subagent', 'side', 'fork')");
            table.HasCheckConstraint("ck_threads_status", "status IN ('working', 'waiting', 'failed', 'idle')");
            table.HasCheckConstraint("ck_threads_visibility", "visibility IN ('active', 'settled', 'archived')");
        });

        builder.HasKey(e => e.ThreadId).HasName("pk_threads");

        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id");
        builder.Property(e => e.ParentThreadId).HasColumnName("parent_thread_id");
        builder.Property(e => e.RootThreadId).HasColumnName("root_thread_id");
        builder.Property(e => e.WorkItemId).HasColumnName("work_item_id");
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.SpecialistRole).HasColumnName("specialist_role");
        builder.Property(e => e.Title).HasColumnName("title").IsRequired();
        builder.Property(e => e.Status).HasColumnName("status").IsRequired();
        builder.Property(e => e.Visibility).HasColumnName("visibility").IsRequired();
        builder.Property(e => e.CreatedByUserId).HasColumnName("created_by_user_id");
        builder.Property(e => e.LwwHlc).HasColumnName("lww_hlc").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.ProjectId, e.Visibility, e.UpdatedAtMs }, "ix_threads_project_visibility_updated");
        builder.HasIndex(e => e.ParentThreadId, "ix_threads_parent").HasFilter("parent_thread_id IS NOT NULL");
        builder.HasIndex(e => e.WorkItemId, "ix_threads_work_item").HasFilter("work_item_id IS NOT NULL");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="ThreadOwnerEntity"/> to <c>thread_owners</c>.
/// </summary>
public sealed class ThreadOwnerEntityConfiguration : IEntityTypeConfiguration<ThreadOwnerEntity>
{
    public const string TableName = "thread_owners";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<ThreadOwnerEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_thread_owners_owner_epoch", "owner_epoch > 0");
        });

        builder.HasKey(e => new { e.ThreadId, e.OwnerEpoch }).HasName("pk_thread_owners");

        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch").ValueGeneratedNever();
        builder.Property(e => e.OwnerPeerId).HasColumnName("owner_peer_id").IsRequired();
        builder.Property(e => e.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(e => e.AuthorityLogIndex).HasColumnName("authority_log_index");
        builder.Property(e => e.TransferId).HasColumnName("transfer_id");
        builder.Property(e => e.CommittedAtMs).HasColumnName("committed_at_ms");
        builder.Property(e => e.SupersededAtMs).HasColumnName("superseded_at_ms");

        builder.HasIndex(e => e.ThreadId, "ux_thread_owners_current").IsUnique().HasFilter("superseded_at_ms IS NULL");
        builder.HasIndex(e => e.OwnerPeerId, "ix_thread_owners_peer_current").HasFilter("superseded_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="WorkItemEntity"/> to <c>work_items</c>.
/// </summary>
public sealed class WorkItemEntityConfiguration : IEntityTypeConfiguration<WorkItemEntity>
{
    public const string TableName = "work_items";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<WorkItemEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_work_items_state", "state IN ('open', 'planning', 'in_progress', 'verifying', 'rework', 'blocked', 'needs_you', 'ready_to_merge', 'merged', 'closed', 'cancelled')");
        });

        builder.HasKey(e => e.WorkItemId).HasName("pk_work_items");

        builder.Property(e => e.WorkItemId).HasColumnName("work_item_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(e => e.PrimaryProjectId).HasColumnName("primary_project_id").IsRequired();
        builder.Property(e => e.AdditionalProjectIdsJson).HasColumnName("additional_project_ids_json").IsRequired();
        builder.Property(e => e.BotThreadId).HasColumnName("bot_thread_id").IsRequired();
        builder.Property(e => e.Title).HasColumnName("title").IsRequired();
        builder.Property(e => e.Summary).HasColumnName("summary");
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.ActiveSpecialist).HasColumnName("active_specialist");
        builder.Property(e => e.PrNumber).HasColumnName("pr_number");
        builder.Property(e => e.HeadSha).HasColumnName("head_sha");
        builder.Property(e => e.BaseSha).HasColumnName("base_sha");
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.PrimaryProjectId, e.State, e.UpdatedAtMs }, "ix_work_items_project_state_updated");
        builder.HasIndex(e => e.BotThreadId, "ix_work_items_bot");
    }
}
