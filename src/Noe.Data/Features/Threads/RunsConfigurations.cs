using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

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
