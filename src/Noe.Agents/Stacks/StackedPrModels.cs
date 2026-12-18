using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Event that triggers cascade retarget/restack planning for downstream PRs in a stack.
/// </summary>
public enum RestackTriggerKind
{
    ParentMerged,
    ParentHeadChanged
}

/// <summary>
/// Mechanism used to update downstream PR branches after an upstream change (§20.3).
/// </summary>
public enum RestackStrategy
{
    UpdateBranchWithExpectedHeadSha,
    LocalRebaseForceWithLease
}

/// <summary>
/// Single ordered step in a cascade retarget/restack plan.
/// </summary>
public sealed record RestackStep(
    int StepOrder,
    int Position,
    int PrNumber,
    string BranchName,
    string PreviousBaseBranch,
    string TargetBaseBranch,
    bool RetargetBaseBranch,
    GitRevision ExpectedHeadSha,
    GitRevision PreviousBaseSha,
    GitRevision? NewBaseSha,
    RestackStrategy Strategy,
    bool InvalidateVerificationRound,
    RoundKey? InvalidatedRoundKey,
    VerificationState PreviousVerificationState,
    bool StartNewVerificationRound);

/// <summary>
/// Ordered retarget/restack plan emitted when a parent PR merges or changes its head SHA.
/// </summary>
public sealed record StackRestackPlan(
    WorkItemId WorkItemId,
    ProjectId ProjectId,
    string RepositoryId,
    string RootBaseBranch,
    RestackTriggerKind Trigger,
    int TriggerPrNumber,
    GitRevision TriggerNewSha,
    IReadOnlyList<RestackStep> Steps,
    IReadOnlyList<RoundKey> InvalidatedRoundKeys,
    DateTimeOffset ComputedAtUtc);

/// <summary>
/// Combined result returned when advancing a stack after a parent merge or head update.
/// </summary>
public sealed record StackMergeAdvanceResult(
    PrStackDescriptor Stack,
    StackRestackPlan RestackPlan);

/// <summary>
/// Merge eligibility and UI projection for a single node in a PR stack.
/// </summary>
public sealed record StackNodeMergeEligibility(
    int Position,
    int TotalNodes,
    int PrNumber,
    string StackChipLabel,
    bool IsEligibleToMerge,
    MergeStatus? MergeStatus,
    string? BlockReason);

/// <summary>
/// Authorization metadata required to execute a bottom-up merge of a stack node.
/// </summary>
public sealed record StackMergeContext(
    AuthorityTerm AuthorityTerm,
    Sha256Digest PolicyDigest,
    bool IsMergeGroup = false,
    UserId? RequestedByUserId = null,
    RestackStrategy RestackStrategy = RestackStrategy.UpdateBranchWithExpectedHeadSha);

/// <summary>
/// Result of executing a bottom-up merge for a single stack node.
/// </summary>
public sealed record StackNodeMergeExecutionResult(
    MergeOutcome MergeOutcome,
    PrStackDescriptor UpdatedStack,
    StackRestackPlan? RestackPlan);
