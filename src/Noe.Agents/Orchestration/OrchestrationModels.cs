using Noe.Agents.Presets;
using Noe.Contracts.Agents;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.Providers.Routing;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;
using ProviderRole = Noe.Providers.Profiles.SpecialistRole;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Options controlling depth, concurrency, budget, priming, and return-edge breakers for
/// <see cref="FanOutDispatcher"/> and <see cref="WorkItemOrchestrator"/>.
/// </summary>
public sealed class FanOutDispatcherOptions
{
    public const int DefaultMaxDepth = 3;
    public const int DefaultMaxBranchesPerFanOut = 24;
    public const int DefaultMaxCausationDepth = 8;
    public const decimal DefaultMaxTotalCostUsd = 5.00m;
    public const int DefaultMaxMalformedPortRetries = 1;
    public const int DefaultMaxRetainedCompletedBatches = 512;
    public static readonly TimeSpan DefaultCompletedBatchRetention = TimeSpan.FromHours(1);

    public int MaxDepth { get; set; } = DefaultMaxDepth;
    public int MaxBranchesPerFanOut { get; set; } = DefaultMaxBranchesPerFanOut;
    public int MaxCausationDepth { get; set; } = DefaultMaxCausationDepth;
    public decimal MaxTotalCostUsd { get; set; } = DefaultMaxTotalCostUsd;
    public int MaxMalformedPortRetries { get; set; } = DefaultMaxMalformedPortRetries;
    public int MaxRetainedCompletedBatches { get; set; } = DefaultMaxRetainedCompletedBatches;
    public TimeSpan CompletedBatchRetention { get; set; } = DefaultCompletedBatchRetention;
    public TimeSpan DefaultLeaseTtl { get; set; } = TimeSpan.FromMinutes(5);
    public TimeSpan? DefaultBranchTimeout { get; set; }
    public TimeSpan? WorktreeLeaseWaitTimeout { get; set; } = TimeSpan.FromSeconds(30);
    public int FieldContextLimitBytes { get; set; } = ContextScopingBudget.DefaultFieldLimitBytes;
    public int TotalContextLimitBytes { get; set; } = ContextScopingBudget.DefaultTotalLimitBytes;

    /// <summary>
    /// Per-edge <c>maxReturns</c> limits (§15.3, §24.2). Default: <c>review-&gt;coding = 2</c>,
    /// <c>gates-&gt;coding = 3</c>, <c>qa-&gt;coding = 3</c>.
    /// </summary>
    public Dictionary<string, int> MaxReturns { get; set; } = new(StringComparer.OrdinalIgnoreCase)
    {
        ["review->coding"] = 2,
        ["gates->coding"] = 3,
        ["qa->coding"] = 3,
    };

    public int GetMaxReturns(string edgeKey, int fallback = 2) =>
        MaxReturns.TryGetValue(edgeKey, out var configured) && configured > 0 ? configured : fallback;
}

/// <summary>
/// Execution controls passed alongside a <see cref="FanOutRequest"/> for rich orchestration
/// (prefix priming, failure policy, target worktree mapping, cost cap, parent permits, and scoped context).
/// </summary>
public sealed record FanOutExecutionOptions
{
    /// <summary>When <c>true</c>, cancels remaining sibling branches on the first failure of a required branch.</summary>
    public bool FailFast { get; init; }

    /// <summary>When <c>true</c>, the batch completes successfully even if some branches fail (BestEffort).</summary>
    public bool BestEffort { get; init; }

    /// <summary>Optional per-batch USD cap overriding <see cref="FanOutDispatcherOptions.MaxTotalCostUsd"/>.</summary>
    public decimal? MaxTotalCostUsd { get; init; }

    /// <summary>Current nesting depth of the caller (0 = root). Child depth is <c>CurrentDepth + 1</c>.</summary>
    public int CurrentDepth { get; init; }

    /// <summary>Default worktree ID/path used by branches that do not have a specific worktree override.</summary>
    public string? DefaultWorktreeId { get; init; }

    /// <summary>Optional per-branch target worktree ID/path (for shared vs distinct linked worktrees).</summary>
    public IReadOnlyDictionary<string, string>? BranchWorktrees { get; init; }

    /// <summary>Optional frozen prompt prefix hash shared by sibling branches for adaptive DeepSeek priming.</summary>
    public string? FrozenPrefixHash { get; init; }

    /// <summary>Optional workspace/owner identifiers for deterministic DeepSeek shared cache <c>user_id</c>.</summary>
    public string? WorkspaceId { get; init; }
    public string? OwnerUserId { get; init; }

    /// <summary>Optional prior reads scoped via <see cref="ContextScopingBudget"/> before passing to branches.</summary>
    public IReadOnlyList<ContextRead>? ContextReads { get; init; }

    /// <summary>Optional callback invoked with live partial progress snapshots for the <c>$_swarm</c> badge.</summary>
    public Action<FanOutBatchSnapshot>? OnProgress { get; init; }
}

/// <summary>
/// Context passed to an <see cref="IBranchRunner"/> for executing a single fan-out branch or specialist turn.
/// </summary>
public sealed record BranchRunContext(
    RequestId RequestId,
    WorkItemId WorkItemId,
    ProjectId ProjectId,
    FanOutBranchSpec Branch,
    ThreadId ThreadId,
    string WorktreeId,
    WorktreeMutationLease? Lease,
    RoutingDecision RoutingDecision,
    ScopedContext ScopedContext,
    string Prompt,
    bool IsWarmUp,
    int Depth,
    int CausationDepth,
    OwnerEpoch OwnerEpoch,
    int Attempt,
    string? RetryHint)
{
    internal WorktreeMutationLeaseManager? LeaseManager { get; init; }

    /// <summary>Runners call this before each write to obtain the current, fenced grant after renewals.</summary>
    public Task<WorktreeMutationLease> RequireMutationLeaseAsync(CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (LeaseManager is null || Lease is null || Lease.ThreadId != ThreadId || Lease.OwnerEpoch != OwnerEpoch.Value)
            throw new InvalidOperationException("This branch has no matching mutation lease.");
        return LeaseManager.RequireValidLeaseAsync(Lease, Lease.WorktreePath, LeaseMode.Write, ct);
    }
}

/// <summary>
/// Result returned by an <see cref="IBranchRunner"/>.
/// </summary>
public sealed record BranchRunResult(
    string OutputText,
    bool Succeeded = true,
    string? OutputPort = null,
    GitRevision? HeadSha = null,
    FaultKind? FaultKind = null,
    string? Summary = null,
    long InputTokens = 0,
    long OutputTokens = 0,
    long CacheHitTokens = 0,
    long CacheMissTokens = 0,
    decimal CostUsd = 0m,
    RunId? RunId = null,
    string? ErrorMessage = null);

/// <summary>
/// Pluggable execution delegate for running a single specialist branch without requiring live LLMs in tests.
/// </summary>
public interface IBranchRunner
{
    Task<BranchRunResult> RunAsync(BranchRunContext context, CancellationToken ct);
}

/// <summary>
/// Convenience <see cref="IBranchRunner"/> adapter wrapping an async delegate.
/// </summary>
public sealed class DelegateBranchRunner(
    Func<BranchRunContext, CancellationToken, Task<BranchRunResult>> handler) : IBranchRunner
{
    private readonly Func<BranchRunContext, CancellationToken, Task<BranchRunResult>> _handler =
        handler ?? throw new ArgumentNullException(nameof(handler));

    public Task<BranchRunResult> RunAsync(BranchRunContext context, CancellationToken ct) =>
        _handler(context, ct);
}

/// <summary>
/// Live partial progress snapshot for the <c>$_swarm</c> badge, pairing counts, token usage, cost,
/// priming state, and the contract <see cref="FanOutBatchStatus"/>.
/// </summary>
public sealed record FanOutBatchSnapshot(
    RequestId RequestId,
    WorkItemId WorkItemId,
    int Done,
    int Running,
    int Queued,
    int Failed,
    int Cancelled,
    long InputTokens,
    long OutputTokens,
    long CacheHitTokens,
    long CacheMissTokens,
    decimal CostUsd,
    bool PrimingTriggered,
    string? PrimingReason,
    bool BudgetExceeded,
    FanOutBatchStatus Status)
{
    public long TotalTokens => InputTokens + OutputTokens;
}

/// <summary>Outcome classification of a full <see cref="WorkItemOrchestrator"/> run.</summary>
public enum WorkItemOutcomeKind
{
    Completed,
    Split,
    NeedsInput,
    EscalatedToNeedsYou,
    Blocked,
    BudgetExceeded,
}

/// <summary>Result produced by <see cref="WorkItemOrchestrator"/> for a 4-way PM -&gt; Coding -&gt; QA/Review run.</summary>
public sealed record WorkItemRunResult(
    WorkItemId WorkItemId,
    WorkItemOutcomeKind Outcome,
    WorkItemState FinalState,
    string? Summary,
    IReadOnlyDictionary<string, int> ReturnCounts,
    decimal TotalCostUsd,
    long TotalTokens,
    IReadOnlyList<string> EscalationReasons,
    FanOutBatchSnapshot? LastBatch);

internal static class RoleMapping
{
    public static ProviderRole ToProviderRole(ContractRole role) => role switch
    {
        ContractRole.Pm => ProviderRole.PM,
        ContractRole.Coding => ProviderRole.Coding,
        ContractRole.Qa => ProviderRole.QA,
        ContractRole.Review => ProviderRole.Review,
        _ => ProviderRole.Subagent,
    };

    public static string DefaultSpecialistKey(ContractRole role) => role switch
    {
        ContractRole.Pm => BuiltIn.BuiltInSpecialists.PmName,
        ContractRole.Coding => BuiltIn.BuiltInSpecialists.CodingName,
        ContractRole.Qa => BuiltIn.BuiltInSpecialists.QaName,
        ContractRole.Review => BuiltIn.BuiltInSpecialists.ReviewName,
        _ => BuiltIn.BuiltInSpecialists.QaName,
    };
}
