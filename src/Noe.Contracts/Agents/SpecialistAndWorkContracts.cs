using Noe.Primitives;

namespace Noe.Contracts.Agents;

public enum SpecialistRole
{
    Pm,
    Coding,
    Qa,
    Review,
    Custom
}

public enum WorkItemState
{
    Open,
    Planning,
    InProgress,
    Verifying,
    Rework,
    Blocked,
    NeedsYou,
    ReadyToMerge,
    Merged,
    Closed,
    Cancelled
}

public enum FanOutIsolation
{
    Fresh,
    Shared
}

public enum FanOutBranchMode
{
    Parallel,
    Stacked
}

public enum FanOutCompletionMode
{
    All,
    Quorum,
    First
}

public enum FanOutBranchStatus
{
    Pending,
    Running,
    Completed,
    Failed,
    Cancelled
}

/// <summary>
/// Persona-free specialist configuration with explicit profile ref, tool scope, budgets and return limits.
/// </summary>
public sealed record SpecialistContract
{
    public const int DefaultMaxSubagentDepth = 3;
    public const int DefaultMaxCausationDepth = 8;

    public SpecialistContract(
        string specialistKey,
        SpecialistRole role,
        string profileRef,
        string? escalationProfileRef,
        IReadOnlyList<string> allowedTools,
        IReadOnlyList<string> allowedWritePaths,
        bool requiresWorktreeLease,
        IReadOnlyList<string> outputPorts,
        int maxReturns,
        int maxCausationDepth = DefaultMaxCausationDepth,
        int maxDepth = DefaultMaxSubagentDepth,
        decimal? maxBudgetUsd = null,
        long? maxTokens = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(specialistKey);
        ArgumentException.ThrowIfNullOrWhiteSpace(profileRef);
        ArgumentNullException.ThrowIfNull(allowedTools);
        ArgumentNullException.ThrowIfNull(allowedWritePaths);
        ArgumentNullException.ThrowIfNull(outputPorts);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxReturns);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxCausationDepth);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxDepth);
        if (maxBudgetUsd is < 0)
            throw new ArgumentOutOfRangeException(nameof(maxBudgetUsd), "MaxBudgetUsd cannot be negative.");
        if (maxTokens is <= 0)
            throw new ArgumentOutOfRangeException(nameof(maxTokens), "MaxTokens must be positive.");

        SpecialistKey = specialistKey;
        Role = role;
        ProfileRef = profileRef;
        EscalationProfileRef = escalationProfileRef;
        AllowedTools = allowedTools.ToArray();
        AllowedWritePaths = allowedWritePaths.ToArray();
        RequiresWorktreeLease = requiresWorktreeLease;
        OutputPorts = outputPorts.ToArray();
        MaxReturns = maxReturns;
        MaxCausationDepth = maxCausationDepth;
        MaxDepth = maxDepth;
        MaxBudgetUsd = maxBudgetUsd;
        MaxTokens = maxTokens;
    }

    public string SpecialistKey { get; init; }
    public SpecialistRole Role { get; init; }
    public string ProfileRef { get; init; }
    public string? EscalationProfileRef { get; init; }
    public IReadOnlyList<string> AllowedTools { get; init; }
    public IReadOnlyList<string> AllowedWritePaths { get; init; }
    public bool RequiresWorktreeLease { get; init; }
    public IReadOnlyList<string> OutputPorts { get; init; }
    public int MaxReturns { get; init; }
    public int MaxCausationDepth { get; init; }
    public int MaxDepth { get; init; }
    public decimal? MaxBudgetUsd { get; init; }
    public long? MaxTokens { get; init; }
}

public sealed record WorkItemDescriptor(
    WorkItemId WorkItemId,
    WorkspaceId WorkspaceId,
    ProjectId PrimaryProjectId,
    IReadOnlyList<ProjectId> AdditionalProjectIds,
    ThreadId BotThreadId,
    string Title,
    string? Summary,
    WorkItemState State,
    SpecialistRole? ActiveSpecialist,
    int? PrNumber,
    GitRevision? HeadSha,
    GitRevision? BaseSha,
    OwnerEpoch? OwnerEpoch,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc);

public sealed record FanOutBranchSpec(
    string BranchKey,
    SpecialistRole Role,
    string ProfileRef,
    string Prompt,
    FanOutIsolation Isolation,
    string? ParentBranchKey,
    IReadOnlyList<string> ReadPaths,
    IReadOnlyList<string> WritePaths,
    bool RunsChecks,
    int MaxReturns);

public sealed record FanOutRequest
{
    public const int MaxAllowedDepth = 3;
    public const int MaxAllowedCausationDepth = 8;

    public FanOutRequest(
        RequestId requestId,
        WorkItemId workItemId,
        ProjectId projectId,
        ThreadId parentThreadId,
        OwnerEpoch parentOwnerEpoch,
        FanOutBranchMode branchMode,
        FanOutCompletionMode completionMode,
        int? quorumCount,
        int maxDepth,
        int causationDepth,
        IReadOnlyList<FanOutBranchSpec> branches,
        DateTimeOffset requestedAtUtc)
    {
        ArgumentException.ThrowIfNullOrEmpty(requestId.Value);
        ArgumentException.ThrowIfNullOrEmpty(workItemId.Value);
        ArgumentException.ThrowIfNullOrEmpty(projectId.Value);
        ArgumentException.ThrowIfNullOrEmpty(parentThreadId.Value);
        ArgumentNullException.ThrowIfNull(branches);
        if (branches.Count == 0)
            throw new ArgumentException("FanOutRequest requires at least one branch.", nameof(branches));
        if (maxDepth is <= 0 or > MaxAllowedDepth)
            throw new ArgumentOutOfRangeException(nameof(maxDepth), $"MaxDepth must be between 1 and {MaxAllowedDepth}.");
        if (causationDepth is < 0 or > MaxAllowedCausationDepth)
            throw new ArgumentOutOfRangeException(nameof(causationDepth), $"CausationDepth must be between 0 and {MaxAllowedCausationDepth}.");
        if (completionMode == FanOutCompletionMode.Quorum && (quorumCount is null || quorumCount <= 0 || quorumCount > branches.Count))
            throw new ArgumentOutOfRangeException(nameof(quorumCount), "QuorumCount must be between 1 and Branches.Count for quorum completion.");

        RequestId = requestId;
        WorkItemId = workItemId;
        ProjectId = projectId;
        ParentThreadId = parentThreadId;
        ParentOwnerEpoch = parentOwnerEpoch;
        BranchMode = branchMode;
        CompletionMode = completionMode;
        QuorumCount = quorumCount;
        MaxDepth = maxDepth;
        CausationDepth = causationDepth;
        Branches = branches.ToArray();
        RequestedAtUtc = requestedAtUtc.ToUniversalTime();
    }

    public RequestId RequestId { get; init; }
    public WorkItemId WorkItemId { get; init; }
    public ProjectId ProjectId { get; init; }
    public ThreadId ParentThreadId { get; init; }
    public OwnerEpoch ParentOwnerEpoch { get; init; }
    public FanOutBranchMode BranchMode { get; init; }
    public FanOutCompletionMode CompletionMode { get; init; }
    public int? QuorumCount { get; init; }
    public int MaxDepth { get; init; }
    public int CausationDepth { get; init; }
    public IReadOnlyList<FanOutBranchSpec> Branches { get; init; }
    public DateTimeOffset RequestedAtUtc { get; init; }
}

public sealed record FanOutBranchOutcome(
    string BranchKey,
    ThreadId ThreadId,
    RunId? RunId,
    FanOutBranchStatus Status,
    string? OutputPort,
    GitRevision? HeadSha,
    FaultKind? FaultKind,
    string? Summary);

public sealed record FanOutBatchStatus(
    RequestId RequestId,
    WorkItemId WorkItemId,
    FanOutCompletionMode CompletionMode,
    int TotalBranches,
    int CompletedBranches,
    int FailedBranches,
    bool IsComplete,
    bool Succeeded,
    IReadOnlyList<FanOutBranchOutcome> Branches,
    DateTimeOffset UpdatedAtUtc);

public sealed record MutationLease
{
    public MutationLease(
        LeaseId leaseId,
        string worktreeId,
        string holderId,
        long fenceToken,
        DateTimeOffset acquiredAtUtc,
        DateTimeOffset expiresAtUtc,
        bool isTakeover = false,
        UserId? humanUserId = null,
        ThreadId? threadId = null,
        AuthorityTerm? authorityTerm = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(leaseId.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(worktreeId);
        ArgumentException.ThrowIfNullOrWhiteSpace(holderId);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(fenceToken);
        if (expiresAtUtc < acquiredAtUtc)
            throw new ArgumentException("ExpiresAtUtc must not precede AcquiredAtUtc.", nameof(expiresAtUtc));

        LeaseId = leaseId;
        WorktreeId = worktreeId;
        HolderId = holderId;
        FenceToken = fenceToken;
        AcquiredAtUtc = acquiredAtUtc.ToUniversalTime();
        ExpiresAtUtc = expiresAtUtc.ToUniversalTime();
        IsTakeover = isTakeover;
        HumanUserId = humanUserId;
        ThreadId = threadId;
        AuthorityTerm = authorityTerm;
    }

    public LeaseId LeaseId { get; init; }
    public string WorktreeId { get; init; }
    public string HolderId { get; init; }
    public long FenceToken { get; init; }
    public DateTimeOffset AcquiredAtUtc { get; init; }
    public DateTimeOffset ExpiresAtUtc { get; init; }
    public bool IsTakeover { get; init; }
    public UserId? HumanUserId { get; init; }
    public ThreadId? ThreadId { get; init; }
    public AuthorityTerm? AuthorityTerm { get; init; }
}

public sealed record MutationLeaseRequest(
    string WorktreeId,
    string HolderId,
    TimeSpan Duration,
    bool ForceTakeover,
    RequestId RequestId,
    UserId? HumanUserId = null,
    ThreadId? ThreadId = null);
