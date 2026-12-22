using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="ProjectEntity"/> to <c>projects</c>.
/// </summary>
public sealed class ProjectEntityConfiguration : IEntityTypeConfiguration<ProjectEntity>
{
    public const string TableName = "projects";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<ProjectEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.ProjectId).HasName("pk_projects");

        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Name).HasColumnName("name").IsRequired();
        builder.Property(e => e.Description).HasColumnName("description");
        builder.Property(e => e.AccentToken).HasColumnName("accent_token").IsRequired();
        builder.Property(e => e.DefaultBranch).HasColumnName("default_branch").IsRequired();
        builder.Property(e => e.LwwHlc).HasColumnName("lww_hlc").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(e => e.ArchivedAtMs).HasColumnName("archived_at_ms");

        builder.HasIndex(e => e.UpdatedAtMs, "ix_projects_updated").HasFilter("archived_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: DET-ID] Maps <see cref="ProjectBotEntity"/> to <c>project_bots</c>.
/// </summary>
public sealed class ProjectBotEntityConfiguration : IEntityTypeConfiguration<ProjectBotEntity>
{
    public const string TableName = "project_bots";
    public const string ConsistencyClass = "DET-ID";

    public void Configure(EntityTypeBuilder<ProjectBotEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.BotThreadId).HasName("pk_project_bots");

        builder.Property(e => e.BotThreadId).HasColumnName("bot_thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(e => e.RepositoryId).HasColumnName("repository_id").IsRequired();
        builder.Property(e => e.AccentToken).HasColumnName("accent_token").IsRequired();
        builder.Property(e => e.DefaultBranch).HasColumnName("default_branch").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => e.ProjectId, "ux_project_bots_project_id").IsUnique();
    }
}

/// <summary>
/// [ConsistencyClass: R-CAS] Maps <see cref="DriveFileEntity"/> to <c>drive_files</c>.
/// </summary>
public sealed class DriveFileEntityConfiguration : IEntityTypeConfiguration<DriveFileEntity>
{
    public const string TableName = "drive_files";
    public const string ConsistencyClass = "R-CAS";

    public void Configure(EntityTypeBuilder<DriveFileEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_drive_files_kind", "kind IN ('bot_md', 'team_md', 'notes_md', 'digest_md', 'agents_md', 'page')");
            table.HasCheckConstraint("ck_drive_files_private_owner", "is_private = 0 OR owner_user_id IS NOT NULL");
        });

        builder.HasKey(e => e.FileId).HasName("pk_drive_files");

        builder.Property(e => e.FileId).HasColumnName("file_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.Path).HasColumnName("path").IsRequired();
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.Version).HasColumnName("version").IsConcurrencyToken();
        builder.Property(e => e.Content).HasColumnName("content").IsRequired();
        builder.Property(e => e.ContentDigest).HasColumnName("content_digest").IsRequired();
        builder.Property(e => e.IsPrivate).HasColumnName("is_private");
        builder.Property(e => e.OwnerUserId).HasColumnName("owner_user_id");
        builder.Property(e => e.ConflictOfPath).HasColumnName("conflict_of_path");
        builder.Property(e => e.BaseVersion).HasColumnName("base_version");
        builder.Property(e => e.UpdatedByUserId).HasColumnName("updated_by_user_id").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(e => e.DeletedAtMs).HasColumnName("deleted_at_ms");

        builder.HasIndex(e => new { e.ProjectId, e.Path }, "ux_drive_files_project_path").IsUnique();
        builder.HasIndex(e => new { e.ProjectId, e.UpdatedAtMs }, "ix_drive_files_project_updated");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="DriveRevisionEntity"/> to <c>drive_revisions</c>.
/// </summary>
public sealed class DriveRevisionEntityConfiguration : IEntityTypeConfiguration<DriveRevisionEntity>
{
    public const string TableName = "drive_revisions";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<DriveRevisionEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.FileId, e.Version }).HasName("pk_drive_revisions");

        builder.Property(e => e.FileId).HasColumnName("file_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Version).HasColumnName("version").ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.Path).HasColumnName("path").IsRequired();
        builder.Property(e => e.Content).HasColumnName("content").IsRequired();
        builder.Property(e => e.ContentDigest).HasColumnName("content_digest").IsRequired();
        builder.Property(e => e.BaseVersion).HasColumnName("base_version");
        builder.Property(e => e.UpdatedByUserId).HasColumnName("updated_by_user_id").IsRequired();
        builder.Property(e => e.OriginPeerId).HasColumnName("origin_peer_id");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => new { e.ProjectId, e.Path, e.Version }, "ix_drive_revisions_project_path");
    }
}

/// <summary>
/// [ConsistencyClass: R-CAS] Maps <see cref="DriveConflictEntity"/> to <c>drive_conflicts</c>.
/// </summary>
public sealed class DriveConflictEntityConfiguration : IEntityTypeConfiguration<DriveConflictEntity>
{
    public const string TableName = "drive_conflicts";
    public const string ConsistencyClass = "R-CAS";

    public void Configure(EntityTypeBuilder<DriveConflictEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.ConflictId).HasName("pk_drive_conflicts");

        builder.Property(e => e.ConflictId).HasColumnName("conflict_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.FileId).HasColumnName("file_id").IsRequired();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.Path).HasColumnName("path").IsRequired();
        builder.Property(e => e.ConflictPath).HasColumnName("conflict_path").IsRequired();
        builder.Property(e => e.BaseVersion).HasColumnName("base_version");
        builder.Property(e => e.WinningVersion).HasColumnName("winning_version");
        builder.Property(e => e.WinningDigest).HasColumnName("winning_digest").IsRequired();
        builder.Property(e => e.LosingDigest).HasColumnName("losing_digest").IsRequired();
        builder.Property(e => e.CreatedByUserId).HasColumnName("created_by_user_id").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.ResolvedByUserId).HasColumnName("resolved_by_user_id");
        builder.Property(e => e.ResolvedAtMs).HasColumnName("resolved_at_ms");

        builder.HasIndex(e => new { e.ProjectId, e.CreatedAtMs }, "ix_drive_conflicts_open").HasFilter("resolved_at_ms IS NULL");
        builder.HasIndex(e => e.FileId, "ix_drive_conflicts_file");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="RepositoryEntity"/> to <c>repositories</c>.
/// </summary>
public sealed class RepositoryEntityConfiguration : IEntityTypeConfiguration<RepositoryEntity>
{
    public const string TableName = "repositories";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<RepositoryEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.RepositoryId).HasName("pk_repositories");

        builder.Property(e => e.RepositoryId).HasColumnName("repository_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(e => e.Host).HasColumnName("host").IsRequired();
        builder.Property(e => e.Owner).HasColumnName("owner").IsRequired();
        builder.Property(e => e.Name).HasColumnName("name").IsRequired();
        builder.Property(e => e.RemoteUrl).HasColumnName("remote_url").IsRequired();
        builder.Property(e => e.DefaultBranch).HasColumnName("default_branch").IsRequired();
        builder.Property(e => e.GithubInstallationId).HasColumnName("github_installation_id");
        builder.Property(e => e.LwwHlc).HasColumnName("lww_hlc").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.Host, e.Owner, e.Name }, "ux_repositories_host_owner_name").IsUnique();
        builder.HasIndex(e => e.ProjectId, "ix_repositories_project");
    }
}

/// <summary>
/// [ConsistencyClass: DET-ID] Maps <see cref="TaskFolderEntity"/> to <c>task_folders</c>.
/// </summary>
public sealed class TaskFolderEntityConfiguration : IEntityTypeConfiguration<TaskFolderEntity>
{
    public const string TableName = "task_folders";
    public const string ConsistencyClass = "DET-ID";

    public void Configure(EntityTypeBuilder<TaskFolderEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.WorkItemId).HasName("pk_task_folders");

        builder.Property(e => e.WorkItemId).HasColumnName("work_item_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.WorkspaceId).HasColumnName("workspace_id").IsRequired();
        builder.Property(e => e.SandboxId).HasColumnName("sandbox_id").IsRequired();
        builder.Property(e => e.FolderPath).HasColumnName("folder_path").IsRequired();
        builder.Property(e => e.MergePolicy).HasColumnName("merge_policy").IsRequired();
        builder.Property(e => e.CombinedLeaseId).HasColumnName("combined_lease_id").IsRequired();
        builder.Property(e => e.RepositoriesJson).HasColumnName("repositories_json").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.SandboxId, e.FolderPath }, "ux_task_folders_sandbox_path").IsUnique();
    }
}
