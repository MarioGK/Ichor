namespace Noe.Data.Entities;

/// <summary>
/// Authoritative verification round state produced by the trusted C# <c>VerificationRound</c> reducer.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class VerificationRoundEntity
{
    public string RoundKey { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string RepositoryId { get; set; } = "";
    public int PrNumber { get; set; }
    public int RoundNumber { get; set; }
    public string HeadSha { get; set; } = "";
    public string BaseSha { get; set; } = "";
    public string PolicyDigest { get; set; } = "";
    public bool IsMergeGroup { get; set; }
    public string State { get; set; } = "pending";
    public int UpdateAttempts { get; set; }
    public bool ProtectedPathTriggered { get; set; }
    public bool ProtectedPathApproved { get; set; }
    public string ExpectedRequiredChecksJson { get; set; } = "[]";
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? VerifiedAtMs { get; set; }
    public long? SupersededAtMs { get; set; }
}

/// <summary>
/// Individual check execution attempt tied to a verification round.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class CheckAttemptEntity
{
    public string CheckAttemptId { get; set; } = "";
    public string RoundKey { get; set; } = "";
    public string CheckName { get; set; } = "";
    public string? AppSlug { get; set; }
    public bool IsExternal { get; set; }
    public int Attempt { get; set; }
    public string HeadSha { get; set; } = "";
    public string Verdict { get; set; } = "pending";
    public int? ExitCode { get; set; }
    public long? DurationMs { get; set; }
    public string? TreeShaBefore { get; set; }
    public string? TreeShaAfter { get; set; }
    public string? EnvDigest { get; set; }
    public string? CheckDefinitionDigest { get; set; }
    public string? DependencyInputsDigest { get; set; }
    public string? FaultKind { get; set; }
    public string? DetailsUrl { get; set; }
    public string? EvidenceId { get; set; }
    public long StartedAtMs { get; set; }
    public long? CompletedAtMs { get; set; }
}

/// <summary>
/// Immutable append-only evidence record joining checks, QA, Review, and approvals for a verification round.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EvidenceRecordEntity
{
    public string EvidenceId { get; set; } = "";
    public string RoundKey { get; set; } = "";
    public string Kind { get; set; } = "";
    public string Subject { get; set; } = "";
    public int Attempt { get; set; }
    public string HeadSha { get; set; } = "";
    public string TreeDigest { get; set; } = "";
    public string PolicyDigest { get; set; } = "";
    public string EnvDigest { get; set; } = "";
    public string ArtifactDigestsJson { get; set; } = "[]";
    public string Verdict { get; set; } = "";
    public string? FaultKind { get; set; }
    public string? SourceName { get; set; }
    public string? SourceAppSlug { get; set; }
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// Structured code-review finding tracked against a verification round and head commit.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ReviewFindingEntity
{
    public string FindingId { get; set; } = "";
    public string RoundKey { get; set; } = "";
    public string HeadSha { get; set; } = "";
    public string Severity { get; set; } = "";
    public string Triage { get; set; } = "open";
    public string Angle { get; set; } = "";
    public string FilePath { get; set; } = "";
    public int Line { get; set; }
    public string Summary { get; set; } = "";
    public string? Suggestion { get; set; }
    public string? ResolvedByUserId { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// Immutable human approval record for protected paths, policy expansions, or privileged overrides.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class ApprovalRecordEntity
{
    public string ApprovalId { get; set; } = "";
    public string? RoundKey { get; set; }
    public string ProjectId { get; set; } = "";
    public string SubjectKind { get; set; } = "";
    public string SubjectRef { get; set; } = "";
    public string Decision { get; set; } = "";
    public string ApprovedByUserId { get; set; } = "";
    public string? Comment { get; set; }
    public string? SubjectDigest { get; set; }
    public long AuthorityTerm { get; set; }
    public long DecidedAtMs { get; set; }
}

/// <summary>
/// Authoritative serialized merge intent executed through Merge Queue or strict up-to-date protection.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class MergeIntentEntity
{
    public string MergeIntentId { get; set; } = "";
    public string RequestId { get; set; } = "";
    public string RoundKey { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string RepositoryId { get; set; } = "";
    public int PrNumber { get; set; }
    public string BaseBranch { get; set; } = "";
    public string ExpectedHeadSha { get; set; } = "";
    public string ExpectedBaseSha { get; set; } = "";
    public string PolicyDigest { get; set; } = "";
    public string Method { get; set; } = "squash";
    public bool IsMergeGroup { get; set; }
    public string Status { get; set; } = "planned";
    public string? MergeCommitSha { get; set; }
    public int UpdateAttempts { get; set; }
    public string? EffectId { get; set; }
    public string? RequestedByUserId { get; set; }
    public string? Reason { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? CompletedAtMs { get; set; }
}

/// <summary>
/// Stacked pull-request chain metadata and merge policy for multi-PR work items.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class StackedPrChainEntity
{
    public string ChainId { get; set; } = "";
    public string WorkItemId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string RepositoryId { get; set; } = "";
    public string RootBaseBranch { get; set; } = "";
    public string MergePolicy { get; set; } = "all_or_none";
    public string NodesJson { get; set; } = "[]";
    public string State { get; set; } = "open";
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
}
