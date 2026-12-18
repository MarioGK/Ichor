using Noe.Abstractions.Agents;
using Noe.Agents.Presets;
using Noe.Contracts.Agents;
using Noe.Primitives;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Orchestrates the 4-way PM -&gt; Coding -&gt; QA / Review work-item pipeline with parallel slice
/// <c>fan_out</c>, concurrent read-only QA + Review verification, structured port routing,
/// <see cref="ContextScopingBudget"/> handoff scoping, <c>maxTotalCostUsd</c> cap, and per-edge
/// <c>maxReturns</c> breakers (<c>review-&gt;coding = 2</c>, <c>gates-&gt;coding = 3</c>).
/// When <c>maxReturns</c> is exceeded, emits <see cref="WorkItemOutcomeKind.EscalatedToNeedsYou"/>
/// instead of looping forever.
/// </summary>
public sealed class WorkItemOrchestrator
{
    public const string ReviewToCodingEdge = "review->coding";
    public const string GatesToCodingEdge = "gates->coding";
    public const string QaToCodingEdge = "qa->coding";

    private readonly ISpecialistRegistry _specialists;
    private readonly FanOutDispatcher _dispatcher;
    private readonly FanOutDispatcherOptions _options;
    private readonly TimeProvider _time;

    public WorkItemOrchestrator(
        ISpecialistRegistry specialists,
        FanOutDispatcher dispatcher,
        FanOutDispatcherOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(specialists);
        ArgumentNullException.ThrowIfNull(dispatcher);

        _specialists = specialists;
        _dispatcher = dispatcher;
        _options = options ?? dispatcher.Options;
        _time = timeProvider ?? TimeProvider.System;
    }

    public async Task<WorkItemRunResult> RunAsync(
        WorkItemDescriptor workItem,
        string taskPrompt,
        string? worktreeId = null,
        IReadOnlyList<ContextRead>? initialReads = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(workItem);
        ArgumentException.ThrowIfNullOrWhiteSpace(taskPrompt);

        var returnCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var escalations = new List<string>();
        var reads = new List<ContextRead>(initialReads ?? []);
        var ownerEpoch = workItem.OwnerEpoch ?? OwnerEpoch.New();
        decimal totalCost = 0m;
        long totalTokens = 0;
        var causationDepth = 0;
        FanOutBatchSnapshot? lastBatch = null;
        var targetWorktree = worktreeId ?? $"wt:{workItem.WorkItemId.Value}:main";

        WorkItemRunResult Escalate(string reason)
        {
            escalations.Add(reason);
            return new WorkItemRunResult(
                workItem.WorkItemId, WorkItemOutcomeKind.EscalatedToNeedsYou, WorkItemState.NeedsYou,
                reason, returnCounts, totalCost, totalTokens, escalations, lastBatch);
        }

        // 1. PM planning step.
        var pmContract = RequireSpecialist(ContractRole.Pm);
        var pmReq = CreateSingleBranchRequest(
            workItem, ownerEpoch, causationDepth++, "pm", ContractRole.Pm, pmContract.ProfileRef,
            taskPrompt, FanOutIsolation.Shared, readPaths: ["**"], writePaths: ["NOTES.md"], maxReturns: pmContract.MaxReturns);
        var pmResult = await _dispatcher.DispatchDetailedAsync(
            pmReq,
            new FanOutExecutionOptions
            {
                DefaultWorktreeId = targetWorktree,
                MaxTotalCostUsd = RemainingBudget(totalCost),
                ContextReads = reads,
            },
            ct: ct).ConfigureAwait(false);

        if (!pmResult.IsSuccess)
            return FailResult(workItem, pmResult.Error, returnCounts, totalCost, totalTokens, escalations, lastBatch);

        lastBatch = pmResult.Value;
        totalCost += lastBatch.CostUsd;
        totalTokens += lastBatch.TotalTokens;
        var pmBranch = lastBatch.Status.Branches.FirstOrDefault();
        if (!lastBatch.Status.Succeeded || pmBranch is not
            { Status: FanOutBranchStatus.Completed, OutputPort: "ready" or "needs_input" or "split" })
            return Escalate("Planning did not complete with a valid decision.");
        reads.Add(new ContextRead("pm", pmBranch.Summary ?? pmBranch.OutputPort ?? ""));

        if (pmBranch.OutputPort == "needs_input")
        {
            return new WorkItemRunResult(
                workItem.WorkItemId, WorkItemOutcomeKind.NeedsInput, WorkItemState.NeedsYou,
                pmBranch.Summary, returnCounts, totalCost, totalTokens, escalations, lastBatch);
        }

        if (pmBranch.OutputPort == "split")
        {
            return new WorkItemRunResult(
                workItem.WorkItemId, WorkItemOutcomeKind.Split, WorkItemState.InProgress,
                pmBranch.Summary, returnCounts, totalCost, totalTokens, escalations, lastBatch);
        }

        // 2. Coding -> (QA + Review parallel read-only fan_out) loop, bounded by maxReturns.
        var codingContract = RequireSpecialist(ContractRole.Coding);
        var qaContract = RequireSpecialist(ContractRole.Qa);
        var reviewContract = RequireSpecialist(ContractRole.Review);
        var codingPrompt = taskPrompt;
        var maxCausationDepth = Math.Min(_options.MaxCausationDepth, FanOutRequest.MaxAllowedCausationDepth);

        while (true)
        {
            if (causationDepth > maxCausationDepth)
            {
                escalations.Add($"causationDepth exceeded {maxCausationDepth}.");
                return new WorkItemRunResult(
                    workItem.WorkItemId, WorkItemOutcomeKind.EscalatedToNeedsYou, WorkItemState.NeedsYou,
                    escalations[^1], returnCounts, totalCost, totalTokens, escalations, lastBatch);
            }

            var remainingBudget = RemainingBudget(totalCost);
            if (remainingBudget <= 0m)
            {
                escalations.Add($"maxTotalCostUsd ({_options.MaxTotalCostUsd:0.######}) exhausted.");
                return new WorkItemRunResult(
                    workItem.WorkItemId, WorkItemOutcomeKind.BudgetExceeded, WorkItemState.NeedsYou,
                    escalations[^1], returnCounts, totalCost, totalTokens, escalations, lastBatch);
            }

            // Coding branch takes exclusive write lease on targetWorktree.
            var codingReq = CreateSingleBranchRequest(
                workItem, ownerEpoch, causationDepth++, $"coding-{causationDepth}", ContractRole.Coding,
                codingContract.ProfileRef, codingPrompt, FanOutIsolation.Fresh,
                readPaths: ["**"], writePaths: ["**"], maxReturns: codingContract.MaxReturns);
            var codingResult = await _dispatcher.DispatchDetailedAsync(
                codingReq,
                new FanOutExecutionOptions
                {
                    DefaultWorktreeId = targetWorktree,
                    MaxTotalCostUsd = remainingBudget,
                    ContextReads = reads,
                },
                ct: ct).ConfigureAwait(false);

            if (!codingResult.IsSuccess)
                return FailResult(workItem, codingResult.Error, returnCounts, totalCost, totalTokens, escalations, lastBatch);

            lastBatch = codingResult.Value;
            totalCost += lastBatch.CostUsd;
            totalTokens += lastBatch.TotalTokens;
            var codingBranch = lastBatch.Status.Branches.FirstOrDefault();
            if (!lastBatch.Status.Succeeded || codingBranch is not
                { Status: FanOutBranchStatus.Completed, OutputPort: "pr_ready" or "rework_done" or "blocked" })
                return Escalate("Coding did not complete with a valid decision.");
            reads.Add(new ContextRead("coding", codingBranch.Summary ?? codingBranch.OutputPort ?? ""));

            if (codingBranch.OutputPort == "blocked")
            {
                return new WorkItemRunResult(
                    workItem.WorkItemId, WorkItemOutcomeKind.Blocked, WorkItemState.Blocked,
                    codingBranch.Summary, returnCounts, totalCost, totalTokens, escalations, lastBatch);
            }

            // Concurrent read-only QA + Review fan_out (both acquire shared read leases).
            if (causationDepth > maxCausationDepth)
            {
                escalations.Add($"causationDepth exceeded {maxCausationDepth}.");
                return new WorkItemRunResult(
                    workItem.WorkItemId, WorkItemOutcomeKind.EscalatedToNeedsYou, WorkItemState.NeedsYou,
                    escalations[^1], returnCounts, totalCost, totalTokens, escalations, lastBatch);
            }

            var verifyRemainingBudget = RemainingBudget(totalCost);
            if (verifyRemainingBudget <= 0m)
            {
                escalations.Add($"maxTotalCostUsd ({_options.MaxTotalCostUsd:0.######}) exhausted.");
                return new WorkItemRunResult(
                    workItem.WorkItemId, WorkItemOutcomeKind.BudgetExceeded, WorkItemState.NeedsYou,
                    escalations[^1], returnCounts, totalCost, totalTokens, escalations, lastBatch);
            }

            var verifyReq = new FanOutRequest(
                requestId: RequestId.New(),
                workItemId: workItem.WorkItemId,
                projectId: workItem.PrimaryProjectId,
                parentThreadId: workItem.BotThreadId,
                parentOwnerEpoch: ownerEpoch,
                branchMode: FanOutBranchMode.Parallel,
                completionMode: FanOutCompletionMode.All,
                quorumCount: null,
                maxDepth: Math.Min(_options.MaxDepth, FanOutRequest.MaxAllowedDepth),
                causationDepth: causationDepth++,
                branches:
                [
                    new FanOutBranchSpec(
                        $"qa-{causationDepth}", ContractRole.Qa, qaContract.ProfileRef,
                        $"Verify acceptance checks for: {taskPrompt}", FanOutIsolation.Shared,
                        null, ["**"], [], RunsChecks: true, qaContract.MaxReturns),
                    new FanOutBranchSpec(
                        $"review-{causationDepth}", ContractRole.Review, reviewContract.ProfileRef,
                        $"Review diff for: {taskPrompt}", FanOutIsolation.Shared,
                        null, ["**"], [], RunsChecks: false, reviewContract.MaxReturns),
                ],
                requestedAtUtc: _time.GetUtcNow());

            var verifyResult = await _dispatcher.DispatchDetailedAsync(
                verifyReq,
                new FanOutExecutionOptions
                {
                    DefaultWorktreeId = targetWorktree,
                    MaxTotalCostUsd = verifyRemainingBudget,
                    ContextReads = reads,
                },
                ct: ct).ConfigureAwait(false);

            if (!verifyResult.IsSuccess)
                return FailResult(workItem, verifyResult.Error, returnCounts, totalCost, totalTokens, escalations, lastBatch);

            lastBatch = verifyResult.Value;
            totalCost += lastBatch.CostUsd;
            totalTokens += lastBatch.TotalTokens;

            var qaOutcome = lastBatch.Status.Branches.FirstOrDefault(b => b.BranchKey == verifyReq.Branches[0].BranchKey);
            var reviewOutcome = lastBatch.Status.Branches.FirstOrDefault(b => b.BranchKey == verifyReq.Branches[1].BranchKey);
            if (!lastBatch.Status.Succeeded || qaOutcome is not
                { Status: FanOutBranchStatus.Completed, OutputPort: "pass" or "fail" or "blocked" } ||
                reviewOutcome is not { Status: FanOutBranchStatus.Completed, OutputPort: "pass" or "rework" })
            {
                return Escalate($"Verification incomplete. QA returned {qaOutcome?.Status} ({qaOutcome?.OutputPort ?? "no port"}), "
                    + $"Review returned {reviewOutcome?.Status} ({reviewOutcome?.OutputPort ?? "no port"}).");
            }

            reads.Add(new ContextRead("qa", qaOutcome.Summary ?? qaOutcome.OutputPort ?? ""));
            reads.Add(new ContextRead("review", reviewOutcome.Summary ?? reviewOutcome.OutputPort ?? ""));

            if (qaOutcome.OutputPort == "blocked")
            {
                return new WorkItemRunResult(
                    workItem.WorkItemId, WorkItemOutcomeKind.Blocked, WorkItemState.Blocked,
                    qaOutcome.Summary, returnCounts, totalCost, totalTokens, escalations, lastBatch);
            }

            if (reviewOutcome.OutputPort == "rework")
            {
                var count = IncrementEdge(returnCounts, ReviewToCodingEdge);
                var max = _options.GetMaxReturns(ReviewToCodingEdge, SpecialistRegistryService.DefaultReviewToCodingMaxReturns);
                if (count > max)
                {
                    var reason = $"Edge '{ReviewToCodingEdge}' exceeded maxReturns ({max}) on attempt {count}: {reviewOutcome.Summary}";
                    escalations.Add(reason);
                    return new WorkItemRunResult(
                        workItem.WorkItemId, WorkItemOutcomeKind.EscalatedToNeedsYou, WorkItemState.NeedsYou,
                        reason, returnCounts, totalCost, totalTokens, escalations, lastBatch);
                }

                codingPrompt = BackEdgePrompts.Incoming("review", "rework", reviewOutcome.Summary, BackEdgeFault.Work)
                    + "\n" + taskPrompt;
                continue;
            }

            if (qaOutcome.OutputPort == "fail")
            {
                var count = IncrementEdge(returnCounts, QaToCodingEdge);
                var max = _options.GetMaxReturns(QaToCodingEdge, SpecialistRegistryService.DefaultGatesToCodingMaxReturns);
                if (count > max)
                {
                    var reason = $"Edge '{QaToCodingEdge}' exceeded maxReturns ({max}) on attempt {count}: {qaOutcome.Summary}";
                    escalations.Add(reason);
                    return new WorkItemRunResult(
                        workItem.WorkItemId, WorkItemOutcomeKind.EscalatedToNeedsYou, WorkItemState.NeedsYou,
                        reason, returnCounts, totalCost, totalTokens, escalations, lastBatch);
                }

                codingPrompt = BackEdgePrompts.Incoming("qa", "fail", qaOutcome.Summary, BackEdgeFault.Check)
                    + "\n" + taskPrompt;
                continue;
            }

            if (qaOutcome is not { OutputPort: "pass", FaultKind: null } ||
                reviewOutcome is not { OutputPort: "pass", FaultKind: null })
                return Escalate("Both QA and Review must pass without faults.");

            return new WorkItemRunResult(
                workItem.WorkItemId, WorkItemOutcomeKind.Completed, WorkItemState.ReadyToMerge,
                reviewOutcome.Summary ?? qaOutcome.Summary ?? "QA and Review passed.",
                returnCounts, totalCost, totalTokens, escalations, lastBatch);
        }
    }

    private decimal RemainingBudget(decimal spent) => Math.Max(0m, _options.MaxTotalCostUsd - spent);

    private static int IncrementEdge(Dictionary<string, int> counts, string edgeKey)
    {
        counts.TryGetValue(edgeKey, out var current);
        var next = current + 1;
        counts[edgeKey] = next;
        return next;
    }

    private SpecialistContract RequireSpecialist(ContractRole role) =>
        _specialists.GetSpecialist(RoleMapping.DefaultSpecialistKey(role))
        ?? _specialists.GetByRole(role).FirstOrDefault()
        ?? throw new InvalidOperationException($"No specialist is registered for role '{role}'.");

    private FanOutRequest CreateSingleBranchRequest(
        WorkItemDescriptor workItem,
        OwnerEpoch ownerEpoch,
        int causationDepth,
        string branchKey,
        ContractRole role,
        string profileRef,
        string prompt,
        FanOutIsolation isolation,
        IReadOnlyList<string> readPaths,
        IReadOnlyList<string> writePaths,
        int maxReturns) =>
        new(
            requestId: RequestId.New(),
            workItemId: workItem.WorkItemId,
            projectId: workItem.PrimaryProjectId,
            parentThreadId: workItem.BotThreadId,
            parentOwnerEpoch: ownerEpoch,
            branchMode: FanOutBranchMode.Parallel,
            completionMode: FanOutCompletionMode.All,
            quorumCount: null,
            maxDepth: Math.Min(_options.MaxDepth, FanOutRequest.MaxAllowedDepth),
            causationDepth: causationDepth,
            branches:
            [
                new FanOutBranchSpec(
                    branchKey, role, profileRef, prompt, isolation, null, readPaths, writePaths, RunsChecks: false, maxReturns),
            ],
            requestedAtUtc: _time.GetUtcNow());

    private static WorkItemRunResult FailResult(
        WorkItemDescriptor workItem,
        NoeError error,
        IReadOnlyDictionary<string, int> returnCounts,
        decimal totalCost,
        long totalTokens,
        List<string> escalations,
        FanOutBatchSnapshot? lastBatch)
    {
        escalations.Add(error.Message);
        var kind = error.Code == NoeErrorCode.BudgetExceeded
            ? WorkItemOutcomeKind.BudgetExceeded
            : WorkItemOutcomeKind.Blocked;
        var state = kind == WorkItemOutcomeKind.BudgetExceeded
            ? WorkItemState.NeedsYou
            : WorkItemState.Blocked;
        return new WorkItemRunResult(
            workItem.WorkItemId, kind, state, error.Message, returnCounts, totalCost, totalTokens, escalations, lastBatch);
    }
}
