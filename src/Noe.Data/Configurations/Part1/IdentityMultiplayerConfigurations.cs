using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="UserEntity"/> to <c>users</c>.
/// </summary>
public sealed class UserEntityConfiguration : IEntityTypeConfiguration<UserEntity>
{
    public const string TableName = "users";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<UserEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.UserId).HasName("pk_users");

        builder.Property(e => e.UserId).HasColumnName("user_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.DisplayName).HasColumnName("display_name").IsRequired();
        builder.Property(e => e.Handle).HasColumnName("handle").IsRequired();
        builder.Property(e => e.AvatarAccent).HasColumnName("avatar_accent").IsRequired();
        builder.Property(e => e.NetbirdUserRef).HasColumnName("netbird_user_ref");
        builder.Property(e => e.PasswordVerifier).HasColumnName("password_verifier");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.DisabledAtMs).HasColumnName("disabled_at_ms");

        builder.HasIndex(e => e.Handle, "ux_users_handle").IsUnique();
        builder.HasIndex(e => e.NetbirdUserRef, "ux_users_netbird_user_ref").IsUnique().HasFilter("netbird_user_ref IS NOT NULL");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="WorkspaceEntity"/> to <c>workspaces</c>.
/// </summary>
public sealed class WorkspaceEntityConfiguration : IEntityTypeConfiguration<WorkspaceEntity>
{
    public const string TableName = "workspaces";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<WorkspaceEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.WorkspaceId).HasName("pk_workspaces");

        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Name).HasColumnName("name").IsRequired();
        builder.Property(e => e.OwnerUserId).HasColumnName("owner_user_id").IsRequired();
        builder.Property(e => e.DefaultAccent).HasColumnName("default_accent").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => e.OwnerUserId, "ix_workspaces_owner");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="WorkspaceMemberEntity"/> to <c>workspace_members</c>.
/// </summary>
public sealed class WorkspaceMemberEntityConfiguration : IEntityTypeConfiguration<WorkspaceMemberEntity>
{
    public const string TableName = "workspace_members";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<WorkspaceMemberEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_workspace_members_role", "role IN ('owner', 'collaborator', 'viewer')");
        });

        builder.HasKey(e => new { e.WorkspaceId, e.UserId }).HasName("pk_workspace_members");

        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.UserId).HasColumnName("user_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Role).HasColumnName("role").IsRequired();
        builder.Property(e => e.InvitedBy).HasColumnName("invited_by");
        builder.Property(e => e.JoinedAtMs).HasColumnName("joined_at_ms");
        builder.Property(e => e.RemovedAtMs).HasColumnName("removed_at_ms");

        builder.HasIndex(e => e.UserId, "ix_workspace_members_user").HasFilter("removed_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: R-SET] Maps <see cref="WorkspaceProjectEntity"/> to <c>workspace_projects</c>.
/// </summary>
public sealed class WorkspaceProjectEntityConfiguration : IEntityTypeConfiguration<WorkspaceProjectEntity>
{
    public const string TableName = "workspace_projects";
    public const string ConsistencyClass = "R-SET";

    public void Configure(EntityTypeBuilder<WorkspaceProjectEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.WorkspaceId, e.ProjectId }).HasName("pk_workspace_projects");

        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.AddedBy).HasColumnName("added_by").IsRequired();
        builder.Property(e => e.AddedAtMs).HasColumnName("added_at_ms");
        builder.Property(e => e.DotPeerId).HasColumnName("dot_peer_id").IsRequired();
        builder.Property(e => e.DotIncarnation).HasColumnName("dot_incarnation").IsRequired();
        builder.Property(e => e.DotSeq).HasColumnName("dot_seq");
        builder.Property(e => e.RemovedAtMs).HasColumnName("removed_at_ms");

        builder.HasIndex(e => e.ProjectId, "ix_workspace_projects_project").HasFilter("removed_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="InviteEntity"/> to <c>invites</c>.
/// </summary>
public sealed class InviteEntityConfiguration : IEntityTypeConfiguration<InviteEntity>
{
    public const string TableName = "invites";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<InviteEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_invites_role", "role IN ('owner', 'collaborator', 'viewer')");
            table.HasCheckConstraint("ck_invites_token_hash", "length(token_hash) = 32");
        });

        builder.HasKey(e => e.InviteId).HasName("pk_invites");

        builder.Property(e => e.InviteId).HasColumnName("invite_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(e => e.Role).HasColumnName("role").IsRequired();
        builder.Property(e => e.TokenHash).HasColumnName("token_hash").IsRequired();
        builder.Property(e => e.CreatedBy).HasColumnName("created_by").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(e => e.UsedAtMs).HasColumnName("used_at_ms");
        builder.Property(e => e.UsedByUserId).HasColumnName("used_by_user_id");
        builder.Property(e => e.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(e => e.TokenHash, "ux_invites_token_hash").IsUnique();
        builder.HasIndex(e => new { e.WorkspaceId, e.ExpiresAtMs }, "ix_invites_workspace_expiry");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="AppSessionEntity"/> to <c>app_sessions</c>.
/// </summary>
public sealed class AppSessionEntityConfiguration : IEntityTypeConfiguration<AppSessionEntity>
{
    public const string TableName = "app_sessions";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<AppSessionEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_app_sessions_token_hash", "length(token_hash) = 32");
        });

        builder.HasKey(e => e.SessionId).HasName("pk_app_sessions");

        builder.Property(e => e.SessionId).HasColumnName("session_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.TokenHash).HasColumnName("token_hash").IsRequired();
        builder.Property(e => e.UserId).HasColumnName("user_id").IsRequired();
        builder.Property(e => e.DeviceId).HasColumnName("device_id").IsRequired();
        builder.Property(e => e.UaDigest).HasColumnName("ua_digest").IsRequired();
        builder.Property(e => e.MeshPeerRef).HasColumnName("mesh_peer_ref");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.LastSeenAtMs).HasColumnName("last_seen_at_ms");
        builder.Property(e => e.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(e => e.StepUpAtMs).HasColumnName("step_up_at_ms");
        builder.Property(e => e.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(e => e.TokenHash, "ux_app_sessions_token_hash").IsUnique();
        builder.HasIndex(e => new { e.UserId, e.ExpiresAtMs }, "ix_app_sessions_user").HasFilter("revoked_at_ms IS NULL");
        builder.HasIndex(e => e.DeviceId, "ix_app_sessions_device");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="DeviceEntity"/> to <c>devices</c>.
/// </summary>
public sealed class DeviceEntityConfiguration : IEntityTypeConfiguration<DeviceEntity>
{
    public const string TableName = "devices";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<DeviceEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_devices_kind", "kind IN ('desktop', 'browser', 'pwa')");
        });

        builder.HasKey(e => e.DeviceId).HasName("pk_devices");

        builder.Property(e => e.DeviceId).HasColumnName("device_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.UserId).HasColumnName("user_id").IsRequired();
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.Name).HasColumnName("name").IsRequired();
        builder.Property(e => e.PushSubscriptionId).HasColumnName("push_subscription_id");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(e => e.UserId, "ix_devices_user");
        builder.HasIndex(e => e.PushSubscriptionId, "ux_devices_push_subscription").IsUnique().HasFilter("push_subscription_id IS NOT NULL");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="SharedSnapshotEntity"/> to <c>shared_snapshots</c>.
/// </summary>
public sealed class SharedSnapshotEntityConfiguration : IEntityTypeConfiguration<SharedSnapshotEntity>
{
    public const string TableName = "shared_snapshots";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<SharedSnapshotEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_shared_snapshots_kind", "kind IN ('pow', 'page', 'report', 'thread_excerpt')");
            table.HasCheckConstraint("ck_shared_snapshots_hmac_digest", "length(hmac_digest) = 32");
        });

        builder.HasKey(e => e.SnapshotId).HasName("pk_shared_snapshots");

        builder.Property(e => e.SnapshotId).HasColumnName("snapshot_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.SourceRef).HasColumnName("source_ref").IsRequired();
        builder.Property(e => e.FrozenHtmlRef).HasColumnName("frozen_html_ref").IsRequired();
        builder.Property(e => e.FrozenJsonRef).HasColumnName("frozen_json_ref");
        builder.Property(e => e.ContentDigest).HasColumnName("content_digest").IsRequired();
        builder.Property(e => e.HmacDigest).HasColumnName("hmac_digest").IsRequired();
        builder.Property(e => e.KeyGeneration).HasColumnName("key_generation");
        builder.Property(e => e.PublicRoute).HasColumnName("public_route");
        builder.Property(e => e.ViewCount).HasColumnName("view_count");
        builder.Property(e => e.CreatedBy).HasColumnName("created_by").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(e => e.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(e => e.HmacDigest, "ux_shared_snapshots_hmac_digest").IsUnique();
        builder.HasIndex(e => new { e.WorkspaceId, e.CreatedAtMs }, "ix_shared_snapshots_workspace");
    }
}

/// <summary>
/// [ConsistencyClass: R-CAS] Maps <see cref="UserNoteEntity"/> to <c>user_notes</c>.
/// </summary>
public sealed class UserNoteEntityConfiguration : IEntityTypeConfiguration<UserNoteEntity>
{
    public const string TableName = "user_notes";
    public const string ConsistencyClass = "R-CAS";

    public void Configure(EntityTypeBuilder<UserNoteEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.UserId, e.ProjectId }).HasName("pk_user_notes");

        builder.Property(e => e.UserId).HasColumnName("user_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Content).HasColumnName("content").IsRequired();
        builder.Property(e => e.ContentDigest).HasColumnName("content_digest").IsRequired();
        builder.Property(e => e.Version).HasColumnName("version").IsConcurrencyToken();
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="DriveLearningProposalEntity"/> to <c>drive_learning_proposals</c>.
/// </summary>
public sealed class DriveLearningProposalEntityConfiguration : IEntityTypeConfiguration<DriveLearningProposalEntity>
{
    public const string TableName = "drive_learning_proposals";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<DriveLearningProposalEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_drive_learning_proposals_state", "state IN ('open', 'approved', 'rejected', 'superseded')");
        });

        builder.HasKey(e => e.ProposalId).HasName("pk_drive_learning_proposals");

        builder.Property(e => e.ProposalId).HasColumnName("proposal_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.Path).HasColumnName("path").IsRequired();
        builder.Property(e => e.BaseVersion).HasColumnName("base_version");
        builder.Property(e => e.Patch).HasColumnName("patch").IsRequired();
        builder.Property(e => e.ProposedByUserId).HasColumnName("proposed_by_user_id").IsRequired();
        builder.Property(e => e.SourceThreadId).HasColumnName("source_thread_id");
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.DecidedBy).HasColumnName("decided_by");
        builder.Property(e => e.DecidedAtMs).HasColumnName("decided_at_ms");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => new { e.ProjectId, e.State, e.CreatedAtMs }, "ix_drive_learning_proposals_project_state");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="ProviderGrantEntity"/> to <c>provider_grants</c>.
/// </summary>
public sealed class ProviderGrantEntityConfiguration : IEntityTypeConfiguration<ProviderGrantEntity>
{
    public const string TableName = "provider_grants";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<ProviderGrantEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.GrantId).HasName("pk_provider_grants");

        builder.Property(e => e.GrantId).HasColumnName("grant_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProviderAccountId).HasColumnName("provider_account_id").IsRequired();
        builder.Property(e => e.OwnerUserId).HasColumnName("owner_user_id").IsRequired();
        builder.Property(e => e.Grantee).HasColumnName("grantee").IsRequired();
        builder.Property(e => e.Scope).HasColumnName("scope").IsRequired();
        builder.Property(e => e.ProjectId).HasColumnName("project_id");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.ExpiresAtMs).HasColumnName("expires_at_ms");
        builder.Property(e => e.RevokedAtMs).HasColumnName("revoked_at_ms");

        builder.HasIndex(e => new { e.Grantee, e.ProviderAccountId }, "ix_provider_grants_grantee").HasFilter("revoked_at_ms IS NULL");
        builder.HasIndex(e => e.ProviderAccountId, "ix_provider_grants_account");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="AuditLogEntity"/> to <c>audit_log</c>.
/// </summary>
public sealed class AuditLogEntityConfiguration : IEntityTypeConfiguration<AuditLogEntity>
{
    public const string TableName = "audit_log";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<AuditLogEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_audit_log_run_as_policy", "run_as_policy IN ('actor', 'bot_default', 'explicit_grant')");
        });

        builder.HasKey(e => e.AuditId).HasName("pk_audit_log");

        builder.Property(e => e.AuditId).HasColumnName("audit_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(e => e.ActorUserId).HasColumnName("actor_user_id");
        builder.Property(e => e.RunAsUserId).HasColumnName("run_as_user_id");
        builder.Property(e => e.RunAsPolicy).HasColumnName("run_as_policy").IsRequired();
        builder.Property(e => e.GrantId).HasColumnName("grant_id");
        builder.Property(e => e.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(e => e.Action).HasColumnName("action").IsRequired();
        builder.Property(e => e.TargetKind).HasColumnName("target_kind").IsRequired();
        builder.Property(e => e.TargetId).HasColumnName("target_id").IsRequired();
        builder.Property(e => e.DetailsDigest).HasColumnName("details_digest").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => new { e.WorkspaceId, e.CreatedAtMs }, "ix_audit_log_workspace_created");
        builder.HasIndex(e => new { e.ActorUserId, e.CreatedAtMs }, "ix_audit_log_actor").HasFilter("actor_user_id IS NOT NULL");
    }
}
