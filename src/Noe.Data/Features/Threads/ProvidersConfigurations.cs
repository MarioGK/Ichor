using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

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
