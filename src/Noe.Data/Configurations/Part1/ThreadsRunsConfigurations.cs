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
/// [ConsistencyClass: R-LWW] Maps <see cref="ProviderInstanceEntity"/> to <c>provider_instances</c>.
/// </summary>
public sealed class ProviderInstanceEntityConfiguration : IEntityTypeConfiguration<ProviderInstanceEntity>
{
    public const string TableName = "provider_instances";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<ProviderInstanceEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.InstanceId).HasName("pk_provider_instances");

        builder.Property(e => e.InstanceId).HasColumnName("instance_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id");
        builder.Property(e => e.Name).HasColumnName("name").IsRequired();
        builder.Property(e => e.ProviderKind).HasColumnName("provider_kind").IsRequired();
        builder.Property(e => e.HarnessParity).HasColumnName("harness_parity").IsRequired();
        builder.Property(e => e.ProviderAccountId).HasColumnName("provider_account_id");
        builder.Property(e => e.PeerId).HasColumnName("peer_id");
        builder.Property(e => e.GenerationVersion).HasColumnName("generation_version");
        builder.Property(e => e.ConfigJson).HasColumnName("config_json").IsRequired();
        builder.Property(e => e.Enabled).HasColumnName("enabled");
        builder.Property(e => e.LwwHlc).HasColumnName("lww_hlc").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.ProjectId, e.Name }, "ux_provider_instances_project_name").IsUnique().HasFilter("project_id IS NOT NULL");
        builder.HasIndex(e => e.Name, "ux_provider_instances_global_name").IsUnique().HasFilter("project_id IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="ProviderAccountEntity"/> to <c>provider_accounts</c>.
/// </summary>
public sealed class ProviderAccountEntityConfiguration : IEntityTypeConfiguration<ProviderAccountEntity>
{
    public const string TableName = "provider_accounts";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<ProviderAccountEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_provider_accounts_auth_kind", "auth_kind IN ('api_key', 'subscription', 'oauth')");
        });

        builder.HasKey(e => e.AccountId).HasName("pk_provider_accounts");

        builder.Property(e => e.AccountId).HasColumnName("account_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProviderKind).HasColumnName("provider_kind").IsRequired();
        builder.Property(e => e.DisplayName).HasColumnName("display_name").IsRequired();
        builder.Property(e => e.OwnerUserId).HasColumnName("owner_user_id");
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id");
        builder.Property(e => e.ExternalAccountRef).HasColumnName("external_account_ref").IsRequired();
        builder.Property(e => e.AuthKind).HasColumnName("auth_kind").IsRequired();
        builder.Property(e => e.SecretId).HasColumnName("secret_id");
        builder.Property(e => e.RpmLimit).HasColumnName("rpm_limit");
        builder.Property(e => e.TpmLimit).HasColumnName("tpm_limit");
        builder.Property(e => e.ConcurrencyLimit).HasColumnName("concurrency_limit");
        builder.Property(e => e.CostWindowJson).HasColumnName("cost_window_json");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(e => e.DisabledAtMs).HasColumnName("disabled_at_ms");

        builder.HasIndex(e => new { e.OwnerUserId, e.ProviderKind, e.ExternalAccountRef }, "ux_provider_accounts_owner_ref").IsUnique().HasFilter("owner_user_id IS NOT NULL");
        builder.HasIndex(e => new { e.ProviderKind, e.ExternalAccountRef }, "ux_provider_accounts_shared_ref").IsUnique().HasFilter("owner_user_id IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="ProviderSessionEntity"/> to <c>provider_sessions</c>.
/// </summary>
public sealed class ProviderSessionEntityConfiguration : IEntityTypeConfiguration<ProviderSessionEntity>
{
    public const string TableName = "provider_sessions";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<ProviderSessionEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.InstanceId, e.NativeSessionId }).HasName("pk_provider_sessions");

        builder.Property(e => e.InstanceId).HasColumnName("instance_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.NativeSessionId).HasColumnName("native_session_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.GenerationVersion).HasColumnName("generation_version").IsRequired();
        builder.Property(e => e.ResumeToken).HasColumnName("resume_token");
        builder.Property(e => e.OpenedAtMs).HasColumnName("opened_at_ms");
        builder.Property(e => e.ClosedAtMs).HasColumnName("closed_at_ms");
        builder.Property(e => e.CloseReason).HasColumnName("close_reason");

        builder.HasIndex(e => new { e.ThreadId, e.OwnerEpoch }, "ix_provider_sessions_thread");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="NativeHeadEntity"/> to <c>native_heads</c>.
/// </summary>
public sealed class NativeHeadEntityConfiguration : IEntityTypeConfiguration<NativeHeadEntity>
{
    public const string TableName = "native_heads";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<NativeHeadEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.ProviderThreadId).HasName("pk_native_heads");

        builder.Property(e => e.ProviderThreadId).HasColumnName("provider_thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.InstanceId).HasColumnName("instance_id").IsRequired();
        builder.Property(e => e.NativeSessionId).HasColumnName("native_session_id").IsRequired();
        builder.Property(e => e.HeadDigest).HasColumnName("head_digest").IsRequired();
        builder.Property(e => e.Cursor).HasColumnName("cursor");
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.InstanceId, e.NativeSessionId }, "ix_native_heads_session");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="ProviderThreadEntity"/> to <c>provider_threads</c>.
/// </summary>
public sealed class ProviderThreadEntityConfiguration : IEntityTypeConfiguration<ProviderThreadEntity>
{
    public const string TableName = "provider_threads";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<ProviderThreadEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_provider_threads_state", "state IN ('active', 'copy', 'retired')");
        });

        builder.HasKey(e => e.ProviderThreadId).HasName("pk_provider_threads");

        builder.Property(e => e.ProviderThreadId).HasColumnName("provider_thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.InstanceId).HasColumnName("instance_id").IsRequired();
        builder.Property(e => e.ProviderKind).HasColumnName("provider_kind").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.ParentProviderThreadId).HasColumnName("parent_provider_thread_id");
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.RetiredAtMs).HasColumnName("retired_at_ms");

        builder.HasIndex(e => new { e.ThreadId, e.State }, "ix_provider_threads_thread_state");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="RunEntity"/> to <c>runs</c>.
/// </summary>
public sealed class RunEntityConfiguration : IEntityTypeConfiguration<RunEntity>
{
    public const string TableName = "runs";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<RunEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_runs_status", "status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')");
            table.HasCheckConstraint("ck_runs_run_as_policy", "run_as_policy IN ('actor', 'bot_default', 'explicit_grant')");
        });

        builder.HasKey(e => e.RunId).HasName("pk_runs");

        builder.Property(e => e.RunId).HasColumnName("run_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.CommandId).HasColumnName("command_id");
        builder.Property(e => e.Status).HasColumnName("status").IsRequired();
        builder.Property(e => e.ActorUserId).HasColumnName("actor_user_id");
        builder.Property(e => e.RunAsUserId).HasColumnName("run_as_user_id");
        builder.Property(e => e.RunAsPolicy).HasColumnName("run_as_policy").IsRequired();
        builder.Property(e => e.GrantId).HasColumnName("grant_id");
        builder.Property(e => e.Foreground).HasColumnName("foreground");
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(e => e.EndedAtMs).HasColumnName("ended_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.ThreadId, e.CreatedAtMs }, "ix_runs_thread_created");
        builder.HasIndex(e => new { e.Status, e.UpdatedAtMs }, "ix_runs_active").HasFilter("status IN ('queued', 'running')");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="RunAttemptEntity"/> to <c>run_attempts</c>.
/// </summary>
public sealed class RunAttemptEntityConfiguration : IEntityTypeConfiguration<RunAttemptEntity>
{
    public const string TableName = "run_attempts";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<RunAttemptEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_run_attempts_status", "status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')");
        });

        builder.HasKey(e => e.AttemptId).HasName("pk_run_attempts");

        builder.Property(e => e.AttemptId).HasColumnName("attempt_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.RunId).HasColumnName("run_id").IsRequired();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.AttemptNumber).HasColumnName("attempt_number");
        builder.Property(e => e.InstanceId).HasColumnName("instance_id").IsRequired();
        builder.Property(e => e.GenerationVersion).HasColumnName("generation_version").IsRequired();
        builder.Property(e => e.Status).HasColumnName("status").IsRequired();
        builder.Property(e => e.IsGatedContinuation).HasColumnName("is_gated_continuation");
        builder.Property(e => e.InputTokens).HasColumnName("input_tokens");
        builder.Property(e => e.OutputTokens).HasColumnName("output_tokens");
        builder.Property(e => e.CacheReadTokens).HasColumnName("cache_read_tokens");
        builder.Property(e => e.CacheWriteTokens).HasColumnName("cache_write_tokens");
        builder.Property(e => e.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(e => e.EndedAtMs).HasColumnName("ended_at_ms");
        builder.Property(e => e.EndReason).HasColumnName("end_reason");

        builder.HasIndex(e => new { e.RunId, e.AttemptNumber }, "ux_run_attempts_run_number").IsUnique();
        builder.HasIndex(e => new { e.ThreadId, e.StartedAtMs }, "ix_run_attempts_thread");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="ProviderTurnEntity"/> to <c>provider_turns</c>.
/// </summary>
public sealed class ProviderTurnEntityConfiguration : IEntityTypeConfiguration<ProviderTurnEntity>
{
    public const string TableName = "provider_turns";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<ProviderTurnEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.TurnId).HasName("pk_provider_turns");

        builder.Property(e => e.TurnId).HasColumnName("turn_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.RunId).HasColumnName("run_id").IsRequired();
        builder.Property(e => e.AttemptId).HasColumnName("attempt_id").IsRequired();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.ProviderThreadId).HasColumnName("provider_thread_id").IsRequired();
        builder.Property(e => e.Ordinal).HasColumnName("ordinal");
        builder.Property(e => e.NativeTurnRef).HasColumnName("native_turn_ref");
        builder.Property(e => e.Status).HasColumnName("status").IsRequired();
        builder.Property(e => e.JournalGeneration).HasColumnName("journal_generation");
        builder.Property(e => e.FirstSeq).HasColumnName("first_seq");
        builder.Property(e => e.LastSeq).HasColumnName("last_seq");
        builder.Property(e => e.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(e => e.EndedAtMs).HasColumnName("ended_at_ms");

        builder.HasIndex(e => new { e.AttemptId, e.Ordinal }, "ux_provider_turns_attempt_ordinal").IsUnique();
        builder.HasIndex(e => new { e.ThreadId, e.StartedAtMs }, "ix_provider_turns_thread");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="CommandReceiptEntity"/> to <c>command_receipts</c>.
/// </summary>
public sealed class CommandReceiptEntityConfiguration : IEntityTypeConfiguration<CommandReceiptEntity>
{
    public const string TableName = "command_receipts";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<CommandReceiptEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_command_receipts_admission", "admission IN ('admitted', 'replayed', 'rejected_stale_epoch', 'rejected_digest_mismatch', 'rejected_no_permit', 'rejected_not_owner', 'rejected_policy')");
        });

        builder.HasKey(e => e.CommandId).HasName("pk_command_receipts");

        builder.Property(e => e.CommandId).HasColumnName("command_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.OwnerPeerId).HasColumnName("owner_peer_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.PayloadDigest).HasColumnName("payload_digest").IsRequired();
        builder.Property(e => e.Admission).HasColumnName("admission").IsRequired();
        builder.Property(e => e.ResultJson).HasColumnName("result_json");
        builder.Property(e => e.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(e => e.RecordedAtMs).HasColumnName("recorded_at_ms");

        builder.HasIndex(e => new { e.ThreadId, e.CommandId }, "ux_command_receipts_thread_command").IsUnique();
        builder.HasIndex(e => new { e.ThreadId, e.RecordedAtMs }, "ix_command_receipts_thread_recorded");
    }
}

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
