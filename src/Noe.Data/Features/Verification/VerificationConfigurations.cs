using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// EF Core configuration for <c>verification_rounds</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class VerificationRoundEntityConfiguration : IEntityTypeConfiguration<VerificationRoundEntity>
{
    public const string TableName = "verification_rounds";

    public void Configure(EntityTypeBuilder<VerificationRoundEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.RoundKey);

        builder.Property(x => x.RoundKey).HasColumnName("round_key").ValueGeneratedNever();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.RepositoryId).HasColumnName("repository_id").IsRequired();
        builder.Property(x => x.PrNumber).HasColumnName("pr_number");
        builder.Property(x => x.RoundNumber).HasColumnName("round_number");
        builder.Property(x => x.HeadSha).HasColumnName("head_sha").IsRequired();
        builder.Property(x => x.BaseSha).HasColumnName("base_sha").IsRequired();
        builder.Property(x => x.PolicyDigest).HasColumnName("policy_digest").IsRequired();
        builder.Property(x => x.IsMergeGroup).HasColumnName("is_merge_group");
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.UpdateAttempts).HasColumnName("update_attempts");
        builder.Property(x => x.ProtectedPathTriggered).HasColumnName("protected_path_triggered");
        builder.Property(x => x.ProtectedPathApproved).HasColumnName("protected_path_approved");
        builder.Property(x => x.ExpectedRequiredChecksJson).HasColumnName("expected_required_checks_json").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.VerifiedAtMs).HasColumnName("verified_at_ms");
        builder.Property(x => x.SupersededAtMs).HasColumnName("superseded_at_ms");

        builder.HasIndex(x => new { x.ProjectId, x.RepositoryId, x.PrNumber }).HasDatabaseName("ix_verification_rounds_repo_pr");
        builder.HasIndex(x => new { x.HeadSha, x.BaseSha, x.PolicyDigest }).HasDatabaseName("ix_verification_rounds_head_base_policy");
        builder.HasIndex(x => x.State).HasDatabaseName("ix_verification_rounds_state");
    }
}

/// <summary>
/// EF Core configuration for <c>check_attempts</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class CheckAttemptEntityConfiguration : IEntityTypeConfiguration<CheckAttemptEntity>
{
    public const string TableName = "check_attempts";

    public void Configure(EntityTypeBuilder<CheckAttemptEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.CheckAttemptId);

        builder.Property(x => x.CheckAttemptId).HasColumnName("check_attempt_id").ValueGeneratedNever();
        builder.Property(x => x.RoundKey).HasColumnName("round_key").IsRequired();
        builder.Property(x => x.CheckName).HasColumnName("check_name").IsRequired();
        builder.Property(x => x.AppSlug).HasColumnName("app_slug");
        builder.Property(x => x.IsExternal).HasColumnName("is_external");
        builder.Property(x => x.Attempt).HasColumnName("attempt");
        builder.Property(x => x.HeadSha).HasColumnName("head_sha").IsRequired();
        builder.Property(x => x.Verdict).HasColumnName("verdict").IsRequired();
        builder.Property(x => x.ExitCode).HasColumnName("exit_code");
        builder.Property(x => x.DurationMs).HasColumnName("duration_ms");
        builder.Property(x => x.TreeShaBefore).HasColumnName("tree_sha_before");
        builder.Property(x => x.TreeShaAfter).HasColumnName("tree_sha_after");
        builder.Property(x => x.EnvDigest).HasColumnName("env_digest");
        builder.Property(x => x.CheckDefinitionDigest).HasColumnName("check_definition_digest");
        builder.Property(x => x.DependencyInputsDigest).HasColumnName("dependency_inputs_digest");
        builder.Property(x => x.FaultKind).HasColumnName("fault_kind");
        builder.Property(x => x.DetailsUrl).HasColumnName("details_url");
        builder.Property(x => x.EvidenceId).HasColumnName("evidence_id");
        builder.Property(x => x.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(x => x.CompletedAtMs).HasColumnName("completed_at_ms");

        builder.HasIndex(x => new { x.RoundKey, x.CheckName, x.Attempt }).HasDatabaseName("ix_check_attempts_round_check_attempt");
    }
}

/// <summary>
/// EF Core configuration for <c>evidence_records</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EvidenceRecordEntityConfiguration : IEntityTypeConfiguration<EvidenceRecordEntity>
{
    public const string TableName = "evidence_records";

    public void Configure(EntityTypeBuilder<EvidenceRecordEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.EvidenceId);

        builder.Property(x => x.EvidenceId).HasColumnName("evidence_id").ValueGeneratedNever();
        builder.Property(x => x.RoundKey).HasColumnName("round_key").IsRequired();
        builder.Property(x => x.Kind).HasColumnName("kind").IsRequired();
        builder.Property(x => x.Subject).HasColumnName("subject").IsRequired();
        builder.Property(x => x.Attempt).HasColumnName("attempt");
        builder.Property(x => x.HeadSha).HasColumnName("head_sha").IsRequired();
        builder.Property(x => x.TreeDigest).HasColumnName("tree_digest").IsRequired();
        builder.Property(x => x.PolicyDigest).HasColumnName("policy_digest").IsRequired();
        builder.Property(x => x.EnvDigest).HasColumnName("env_digest").IsRequired();
        builder.Property(x => x.ArtifactDigestsJson).HasColumnName("artifact_digests_json").IsRequired();
        builder.Property(x => x.Verdict).HasColumnName("verdict").IsRequired();
        builder.Property(x => x.FaultKind).HasColumnName("fault_kind");
        builder.Property(x => x.SourceName).HasColumnName("source_name");
        builder.Property(x => x.SourceAppSlug).HasColumnName("source_app_slug");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(x => new { x.RoundKey, x.Kind, x.Subject, x.Attempt }).HasDatabaseName("ix_evidence_records_round_subject");
        builder.HasIndex(x => new { x.HeadSha, x.PolicyDigest }).HasDatabaseName("ix_evidence_records_head_policy");
    }
}

/// <summary>
/// EF Core configuration for <c>review_findings</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ReviewFindingEntityConfiguration : IEntityTypeConfiguration<ReviewFindingEntity>
{
    public const string TableName = "review_findings";

    public void Configure(EntityTypeBuilder<ReviewFindingEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.FindingId);

        builder.Property(x => x.FindingId).HasColumnName("finding_id").ValueGeneratedNever();
        builder.Property(x => x.RoundKey).HasColumnName("round_key").IsRequired();
        builder.Property(x => x.HeadSha).HasColumnName("head_sha").IsRequired();
        builder.Property(x => x.Severity).HasColumnName("severity").IsRequired();
        builder.Property(x => x.Triage).HasColumnName("triage").IsRequired();
        builder.Property(x => x.Angle).HasColumnName("angle").IsRequired();
        builder.Property(x => x.FilePath).HasColumnName("file_path").IsRequired();
        builder.Property(x => x.Line).HasColumnName("line");
        builder.Property(x => x.Summary).HasColumnName("summary").IsRequired();
        builder.Property(x => x.Suggestion).HasColumnName("suggestion");
        builder.Property(x => x.ResolvedByUserId).HasColumnName("resolved_by_user_id");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(x => new { x.RoundKey, x.Triage, x.Severity }).HasDatabaseName("ix_review_findings_round_triage_severity");
        builder.HasIndex(x => x.HeadSha).HasDatabaseName("ix_review_findings_head_sha");
    }
}

/// <summary>
/// EF Core configuration for <c>approval_records</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class ApprovalRecordEntityConfiguration : IEntityTypeConfiguration<ApprovalRecordEntity>
{
    public const string TableName = "approval_records";

    public void Configure(EntityTypeBuilder<ApprovalRecordEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ApprovalId);

        builder.Property(x => x.ApprovalId).HasColumnName("approval_id").ValueGeneratedNever();
        builder.Property(x => x.RoundKey).HasColumnName("round_key");
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.SubjectKind).HasColumnName("subject_kind").IsRequired();
        builder.Property(x => x.SubjectRef).HasColumnName("subject_ref").IsRequired();
        builder.Property(x => x.Decision).HasColumnName("decision").IsRequired();
        builder.Property(x => x.ApprovedByUserId).HasColumnName("approved_by_user_id").IsRequired();
        builder.Property(x => x.Comment).HasColumnName("comment");
        builder.Property(x => x.SubjectDigest).HasColumnName("subject_digest");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.DecidedAtMs).HasColumnName("decided_at_ms");

        builder.HasIndex(x => x.RoundKey).HasDatabaseName("ix_approval_records_round_key");
        builder.HasIndex(x => new { x.ProjectId, x.SubjectKind, x.SubjectRef }).HasDatabaseName("ix_approval_records_project_subject");
    }
}

/// <summary>
/// EF Core configuration for <c>merge_intents</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class MergeIntentEntityConfiguration : IEntityTypeConfiguration<MergeIntentEntity>
{
    public const string TableName = "merge_intents";

    public void Configure(EntityTypeBuilder<MergeIntentEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.MergeIntentId);

        builder.Property(x => x.MergeIntentId).HasColumnName("merge_intent_id").ValueGeneratedNever();
        builder.Property(x => x.RequestId).HasColumnName("request_id").IsRequired();
        builder.Property(x => x.RoundKey).HasColumnName("round_key").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.RepositoryId).HasColumnName("repository_id").IsRequired();
        builder.Property(x => x.PrNumber).HasColumnName("pr_number");
        builder.Property(x => x.BaseBranch).HasColumnName("base_branch").IsRequired();
        builder.Property(x => x.ExpectedHeadSha).HasColumnName("expected_head_sha").IsRequired();
        builder.Property(x => x.ExpectedBaseSha).HasColumnName("expected_base_sha").IsRequired();
        builder.Property(x => x.PolicyDigest).HasColumnName("policy_digest").IsRequired();
        builder.Property(x => x.Method).HasColumnName("method").IsRequired();
        builder.Property(x => x.IsMergeGroup).HasColumnName("is_merge_group");
        builder.Property(x => x.Status).HasColumnName("status").IsRequired();
        builder.Property(x => x.MergeCommitSha).HasColumnName("merge_commit_sha");
        builder.Property(x => x.UpdateAttempts).HasColumnName("update_attempts");
        builder.Property(x => x.EffectId).HasColumnName("effect_id");
        builder.Property(x => x.RequestedByUserId).HasColumnName("requested_by_user_id");
        builder.Property(x => x.Reason).HasColumnName("reason");
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");
        builder.Property(x => x.CompletedAtMs).HasColumnName("completed_at_ms");

        builder.HasIndex(x => x.RequestId).IsUnique().HasDatabaseName("ux_merge_intents_request_id");
        builder.HasIndex(x => x.RoundKey).HasDatabaseName("ix_merge_intents_round_key");
        builder.HasIndex(x => new { x.RepositoryId, x.BaseBranch, x.Status }).HasDatabaseName("ix_merge_intents_repo_base_status");
    }
}

/// <summary>
/// EF Core configuration for <c>stacked_pr_chains</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class StackedPrChainEntityConfiguration : IEntityTypeConfiguration<StackedPrChainEntity>
{
    public const string TableName = "stacked_pr_chains";

    public void Configure(EntityTypeBuilder<StackedPrChainEntity> builder)
    {
        builder.ToTable(TableName);
        builder.HasKey(x => x.ChainId);

        builder.Property(x => x.ChainId).HasColumnName("chain_id").ValueGeneratedNever();
        builder.Property(x => x.WorkItemId).HasColumnName("work_item_id").IsRequired();
        builder.Property(x => x.ProjectId).HasColumnName("project_id").IsRequired();
        builder.Property(x => x.RepositoryId).HasColumnName("repository_id").IsRequired();
        builder.Property(x => x.RootBaseBranch).HasColumnName("root_base_branch").IsRequired();
        builder.Property(x => x.MergePolicy).HasColumnName("merge_policy").IsRequired();
        builder.Property(x => x.NodesJson).HasColumnName("nodes_json").IsRequired();
        builder.Property(x => x.State).HasColumnName("state").IsRequired();
        builder.Property(x => x.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(x => x.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(x => x.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(x => x.WorkItemId).IsUnique().HasDatabaseName("ux_stacked_pr_chains_work_item_id");
        builder.HasIndex(x => new { x.ProjectId, x.RepositoryId }).HasDatabaseName("ix_stacked_pr_chains_project_repo");
    }
}
