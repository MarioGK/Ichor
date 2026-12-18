using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Agents;

public enum EvidenceKind
{
    Check,
    ExternalCi,
    Qa,
    Review,
    ProtectedPath,
    HumanApproval
}

public enum EvidenceVerdict
{
    Pending,
    Passed,
    Failed,
    Skipped,
    Cancelled,
    TimedOut,
    Invalidated
}

public enum MergeStatus
{
    Merged,
    EnqueuedInMergeQueue,
    BaseMoved,
    BlockedByProtectedPath,
    BlockedByChecks,
    BlockedByPolicy,
    Conflict,
    NeedsYou
}

/// <summary>
/// External check identity keyed strictly by (Name, AppSlug).
/// </summary>
public sealed record CheckSourceIdentity
{
    public const string NoeProofOfWorkCheckName = "noe/proof-of-work";
    public const string NoeEvidenceRunnerAppSlug = "noe-evidence-runner";

    public CheckSourceIdentity(string name, string appSlug)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(name);
        ArgumentException.ThrowIfNullOrWhiteSpace(appSlug);
        Name = name;
        AppSlug = appSlug;
    }

    public string Name { get; init; }
    public string AppSlug { get; init; }

    [JsonIgnore]
    public bool IsNoeSelfCheck =>
        string.Equals(Name, NoeProofOfWorkCheckName, StringComparison.OrdinalIgnoreCase) ||
        string.Equals(AppSlug, NoeEvidenceRunnerAppSlug, StringComparison.OrdinalIgnoreCase);
}

public sealed record EvidenceCheckResult
{
    public EvidenceCheckResult(
        EvidenceId evidenceId,
        string checkName,
        string command,
        int exitCode,
        TimeSpan duration,
        Sha256Digest envDigest,
        Sha256Digest checkDefinitionDigest,
        Sha256Digest dependencyInputsDigest,
        Sha256Digest treeShaBefore,
        Sha256Digest treeShaAfter,
        IReadOnlyList<Sha256Digest> artifactDigests,
        FaultKind? faultKind,
        DateTimeOffset executedAtUtc)
    {
        ArgumentException.ThrowIfNullOrEmpty(evidenceId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(checkName);
        ArgumentException.ThrowIfNullOrWhiteSpace(command);
        ArgumentOutOfRangeException.ThrowIfLessThan(duration, TimeSpan.Zero);
        ArgumentException.ThrowIfNullOrEmpty(envDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(checkDefinitionDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(dependencyInputsDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(treeShaBefore.Value);
        ArgumentException.ThrowIfNullOrEmpty(treeShaAfter.Value);
        ArgumentNullException.ThrowIfNull(artifactDigests);

        EvidenceId = evidenceId;
        CheckName = checkName;
        Command = command;
        ExitCode = exitCode;
        Duration = duration;
        EnvDigest = envDigest;
        CheckDefinitionDigest = checkDefinitionDigest;
        DependencyInputsDigest = dependencyInputsDigest;
        TreeShaBefore = treeShaBefore;
        TreeShaAfter = treeShaAfter;
        ArtifactDigests = artifactDigests.ToArray();
        FaultKind = faultKind;
        ExecutedAtUtc = executedAtUtc.ToUniversalTime();
    }

    public EvidenceId EvidenceId { get; init; }
    public string CheckName { get; init; }
    public string Command { get; init; }
    public int ExitCode { get; init; }
    public TimeSpan Duration { get; init; }
    public Sha256Digest EnvDigest { get; init; }
    public Sha256Digest CheckDefinitionDigest { get; init; }
    public Sha256Digest DependencyInputsDigest { get; init; }
    public Sha256Digest TreeShaBefore { get; init; }
    public Sha256Digest TreeShaAfter { get; init; }
    public IReadOnlyList<Sha256Digest> ArtifactDigests { get; init; }
    public FaultKind? FaultKind { get; init; }
    public DateTimeOffset ExecutedAtUtc { get; init; }

    [JsonIgnore]
    public bool TreeMutated => TreeShaBefore != TreeShaAfter;

    [JsonIgnore]
    public bool Passed => ExitCode == 0 && !TreeMutated;
}

public sealed record ExternalCheckRecord(
    EvidenceId EvidenceId,
    CheckSourceIdentity Source,
    int Attempt,
    GitRevision HeadSha,
    EvidenceVerdict Verdict,
    string? DetailsUrl,
    DateTimeOffset RecordedAtUtc);

/// <summary>
/// Immutable append-only evidence entry bound to a VerificationRound.
/// </summary>
public sealed record EvidenceRecord(
    EvidenceId EvidenceId,
    RoundKey RoundKey,
    EvidenceKind Kind,
    string Subject,
    int Attempt,
    GitRevision HeadSha,
    Sha256Digest TreeDigest,
    Sha256Digest PolicyDigest,
    Sha256Digest EnvDigest,
    EvidenceVerdict Verdict,
    IReadOnlyList<Sha256Digest> ArtifactRefs,
    CheckSourceIdentity? SourceIdentity,
    DateTimeOffset CreatedAtUtc);

public sealed record ReviewFinding(
    FindingId FindingId,
    string FilePath,
    int Line,
    FindingSeverity Severity,
    FindingTriage Triage,
    string Angle,
    string Summary,
    string? Suggestion = null);

/// <summary>
/// Immutable verified fact grounded in runner or forge evidence.
/// </summary>
public sealed record ProofOfWorkFact(
    EvidenceId EvidenceId,
    EvidenceKind Kind,
    string Label,
    string Value,
    EvidenceVerdict Verdict,
    Sha256Digest? ArtifactDigest = null);

/// <summary>
/// Agent-authored prose claim kept strictly separate from verified facts.
/// </summary>
public sealed record ProofOfWorkClaim(
    string ClaimKey,
    string AuthorRole,
    string Text,
    DateTimeOffset StatedAtUtc);

public sealed record ProofOfWorkPacket
{
    public ProofOfWorkPacket(
        PowId powId,
        RoundKey roundKey,
        ProjectId projectId,
        WorkItemId workItemId,
        int prNumber,
        GitRevision headSha,
        GitRevision baseSha,
        Sha256Digest treeDigest,
        Sha256Digest policyDigest,
        VerificationState verificationState,
        IReadOnlyList<ProofOfWorkFact> facts,
        IReadOnlyList<ProofOfWorkClaim> claims,
        IReadOnlyList<EvidenceCheckResult> evidence,
        IReadOnlyList<ReviewFinding> findings,
        DateTimeOffset generatedAtUtc)
    {
        ArgumentException.ThrowIfNullOrEmpty(powId.Value);
        ArgumentException.ThrowIfNullOrEmpty(roundKey.Value);
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrEmpty(workItemId.Value);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(prNumber);
        ArgumentException.ThrowIfNullOrEmpty(headSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(baseSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(treeDigest.Value);
        ArgumentException.ThrowIfNullOrEmpty(policyDigest.Value);
        ArgumentNullException.ThrowIfNull(facts);
        ArgumentNullException.ThrowIfNull(claims);
        ArgumentNullException.ThrowIfNull(evidence);
        ArgumentNullException.ThrowIfNull(findings);

        PowId = powId;
        RoundKey = roundKey;
        ProjectId = projectId;
        WorkItemId = workItemId;
        PrNumber = prNumber;
        HeadSha = headSha;
        BaseSha = baseSha;
        TreeDigest = treeDigest;
        PolicyDigest = policyDigest;
        VerificationState = verificationState;
        Facts = Array.AsReadOnly(facts.ToArray());
        Claims = Array.AsReadOnly(claims.ToArray());
        Evidence = Array.AsReadOnly(evidence.ToArray());
        Findings = Array.AsReadOnly(findings.ToArray());
        GeneratedAtUtc = generatedAtUtc.ToUniversalTime();
    }

    public PowId PowId { get; init; }
    public RoundKey RoundKey { get; init; }
    public ProjectId ProjectId { get; init; }
    public WorkItemId WorkItemId { get; init; }
    public int PrNumber { get; init; }
    public GitRevision HeadSha { get; init; }
    public GitRevision BaseSha { get; init; }
    public Sha256Digest TreeDigest { get; init; }
    public Sha256Digest PolicyDigest { get; init; }
    public VerificationState VerificationState { get; init; }
    public IReadOnlyList<ProofOfWorkFact> Facts { get; init; }
    public IReadOnlyList<ProofOfWorkClaim> Claims { get; init; }
    public IReadOnlyList<EvidenceCheckResult> Evidence { get; init; }
    public IReadOnlyList<ReviewFinding> Findings { get; init; }
    public DateTimeOffset GeneratedAtUtc { get; init; }
}

public sealed record VerificationRoundSnapshot
{
    public VerificationRoundSnapshot(
        RoundKey roundKey,
        ProjectId projectId,
        string repositoryId,
        int prNumber,
        int round,
        GitRevision headSha,
        GitRevision baseSha,
        Sha256Digest policyDigest,
        bool isMergeGroup,
        VerificationState verificationState,
        IReadOnlyList<string> expectedRequiredChecks,
        IReadOnlyList<EvidenceRecord> evidence,
        IReadOnlyList<ExternalCheckRecord> externalChecks,
        IReadOnlyList<ReviewFinding> findings,
        int updateAttempts,
        bool protectedPathTriggered,
        bool protectedPathApproved,
        DateTimeOffset updatedAtUtc)
    {
        ArgumentException.ThrowIfNullOrEmpty(roundKey.Value);
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(repositoryId);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(prNumber);
        ArgumentOutOfRangeException.ThrowIfNegative(round);
        ArgumentException.ThrowIfNullOrEmpty(headSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(baseSha.Value);
        ArgumentException.ThrowIfNullOrEmpty(policyDigest.Value);
        ArgumentNullException.ThrowIfNull(expectedRequiredChecks);
        ArgumentNullException.ThrowIfNull(evidence);
        ArgumentNullException.ThrowIfNull(externalChecks);
        ArgumentNullException.ThrowIfNull(findings);
        ArgumentOutOfRangeException.ThrowIfNegative(updateAttempts);

        var expectedKey = RoundKey.Create(projectId, repositoryId, prNumber, headSha, baseSha, policyDigest, round);
        if (roundKey != expectedKey)
            throw new ArgumentException("RoundKey does not match the round identity tuple.", nameof(roundKey));

        RoundKey = roundKey;
        ProjectId = projectId;
        RepositoryId = repositoryId;
        PrNumber = prNumber;
        Round = round;
        HeadSha = headSha;
        BaseSha = baseSha;
        PolicyDigest = policyDigest;
        IsMergeGroup = isMergeGroup;
        VerificationState = verificationState;
        ExpectedRequiredChecks = Array.AsReadOnly(expectedRequiredChecks.ToArray());
        Evidence = Array.AsReadOnly(evidence.ToArray());
        ExternalChecks = Array.AsReadOnly(externalChecks.ToArray());
        Findings = Array.AsReadOnly(findings.ToArray());
        UpdateAttempts = updateAttempts;
        ProtectedPathTriggered = protectedPathTriggered;
        ProtectedPathApproved = protectedPathApproved;
        UpdatedAtUtc = updatedAtUtc.ToUniversalTime();
    }

    public RoundKey RoundKey { get; init; }
    public ProjectId ProjectId { get; init; }
    public string RepositoryId { get; init; }
    public int PrNumber { get; init; }
    public int Round { get; init; }
    public GitRevision HeadSha { get; init; }
    public GitRevision BaseSha { get; init; }
    public Sha256Digest PolicyDigest { get; init; }
    public bool IsMergeGroup { get; init; }
    public VerificationState VerificationState { get; init; }
    public IReadOnlyList<string> ExpectedRequiredChecks { get; init; }
    public IReadOnlyList<EvidenceRecord> Evidence { get; init; }
    public IReadOnlyList<ExternalCheckRecord> ExternalChecks { get; init; }
    public IReadOnlyList<ReviewFinding> Findings { get; init; }
    public int UpdateAttempts { get; init; }
    public bool ProtectedPathTriggered { get; init; }
    public bool ProtectedPathApproved { get; init; }
    public DateTimeOffset UpdatedAtUtc { get; init; }

    [JsonIgnore]
    public int OpenBlockingFindingsCount =>
        Findings.Count(f => f.Triage == FindingTriage.Open && f.Severity is FindingSeverity.Critical or FindingSeverity.High);

    [JsonIgnore]
    public bool HasConsistentEvidence =>
        Evidence.All(e => e.RoundKey == RoundKey && e.HeadSha == HeadSha && e.PolicyDigest == PolicyDigest) &&
        ExternalChecks.All(c => c.HeadSha == HeadSha && !c.Source.IsNoeSelfCheck);

    [JsonIgnore]
    public bool ProtectedPathSatisfied => !ProtectedPathTriggered || ProtectedPathApproved;

    public static VerificationRoundSnapshot CreatePending(
        ProjectId projectId,
        string repositoryId,
        int prNumber,
        int round,
        GitRevision headSha,
        GitRevision baseSha,
        Sha256Digest policyDigest,
        bool isMergeGroup,
        IReadOnlyList<string> expectedRequiredChecks,
        DateTimeOffset updatedAtUtc)
    {
        var roundKey = RoundKey.Create(projectId, repositoryId, prNumber, headSha, baseSha, policyDigest, round);
        return new(
            roundKey,
            projectId,
            repositoryId,
            prNumber,
            round,
            headSha,
            baseSha,
            policyDigest,
            isMergeGroup,
            VerificationState.Pending,
            expectedRequiredChecks,
            [],
            [],
            [],
            updateAttempts: 0,
            protectedPathTriggered: false,
            protectedPathApproved: false,
            updatedAtUtc);
    }
}

/// <summary>
/// Merge authorization request originating from trusted C# or handler merge.request.
/// </summary>
public sealed record MergeRequest(
    RequestId RequestId,
    ProjectId ProjectId,
    string RepositoryId,
    int PrNumber,
    string BaseBranch,
    RoundKey RoundKey,
    GitRevision ExpectedHeadSha,
    GitRevision ExpectedBaseSha,
    Sha256Digest PolicyDigest,
    AuthorityTerm AuthorityTerm,
    bool IsMergeGroup,
    UserId? RequestedByUserId,
    DateTimeOffset RequestedAtUtc);

public sealed record MergeOutcome(
    MergeStatus Status,
    RoundKey RoundKey,
    int PrNumber,
    GitRevision ExpectedHeadSha,
    GitRevision? MergeCommitSha,
    int UpdateAttempts,
    NeedsYouKind? NeedsYouKind,
    string? Reason,
    DateTimeOffset CompletedAtUtc);

public sealed record CleanupOutcome(
    ProjectId ProjectId,
    string RepositoryId,
    int PrNumber,
    GitRevision VerifiedTipSha,
    GitRevision? ObservedRemoteTipSha,
    bool RemoteBranchDeleted,
    bool LocalRefDeleted,
    bool MergeTreeEqualToBase,
    IReadOnlyList<ThreadId> SettledThreadIds,
    string? SkipReason,
    DateTimeOffset CompletedAtUtc);
