using System.Collections.Concurrent;
using System.Globalization;
using Noe.Abstractions.Agents;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Stacks;

/// <summary>
/// Manages ordered stacked PR chains (<c>1/N..N/N</c>) rooted at a trunk branch (§20.3):
/// validates DAG acyclicity and contiguous parent-child <c>baseBranch</c> linkage, enforces strict bottom-up merge
/// ordering, computes cascade retarget/restack plans with stale verification round invalidation, and renders
/// idempotent cross-linked PR body footers.
/// </summary>
public sealed class StackedPrService : IStackedPrService
{
    private readonly IPrStackStore _store;
    private readonly IMergeExecutor? _mergeExecutor;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<(WorkItemId WorkItemId, int PrNumber), NodeStatus> _mergeStatuses = new();
    private readonly ConcurrentDictionary<WorkItemId, StackRestackPlan> _lastRestackPlans = new();

    private sealed record NodeStatus(MergeStatus Status, ProjectId? Project = null, string? Repository = null, PrStackNode? Node = null)
    {
        public bool AppliesTo(PrStackDescriptor stack, PrStackNode node) =>
            Node is null || (Project == stack.ProjectId && Repository == stack.RepositoryId && Node == node);
    }

    private void CacheStatus(PrStackDescriptor stack, PrStackNode node, MergeStatus status) =>
        _mergeStatuses[(stack.WorkItemId, node.PrNumber)] = new(status, stack.ProjectId, stack.RepositoryId, node);

    public StackedPrService(
        IPrStackStore store,
        IMergeExecutor? mergeExecutor = null,
        TimeProvider? timeProvider = null)
    {
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _mergeExecutor = mergeExecutor;
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public static string FormatStackBranchName(WorkItemId workItemId, int position)
    {
        ArgumentException.ThrowIfNullOrEmpty(workItemId.Value);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(position);
        return string.Create(CultureInfo.InvariantCulture, $"noe/{workItemId.Value}/{position}");
    }

    public static string GetStackChipLabel(int position, int total)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(position);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(total);
        if (position > total)
            throw new ArgumentOutOfRangeException(nameof(position), "Position cannot exceed total nodes in the stack.");
        return string.Create(CultureInfo.InvariantCulture, $"{position}/{total}");
    }

    public static string GetStackChipLabel(PrStackDescriptor stack, int prNumber)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var node = stack.Nodes.FirstOrDefault(n => n.PrNumber == prNumber)
            ?? throw new KeyNotFoundException($"PR #{prNumber} is not part of stack '{stack.WorkItemId.Value}'.");
        return GetStackChipLabel(node.Position, stack.Nodes.Count);
    }

    public Task<PrStackDescriptor?> GetStackAsync(WorkItemId workItemId, CancellationToken ct) =>
        _store.GetAsync(workItemId, ct);

    public Task<IReadOnlyList<PrStackDescriptor>> ListStacksByProjectAsync(ProjectId projectId, CancellationToken ct) =>
        _store.ListByProjectAsync(projectId, ct);

    public StackRestackPlan? GetLastRestackPlan(WorkItemId workItemId) =>
        _lastRestackPlans.GetValueOrDefault(workItemId);

    public async Task<NoeResult<PrStackDescriptor>> RegisterStackAsync(PrStackDescriptor stack, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var validation = ValidateAndNormalizeStack(stack);
        if (!validation.IsSuccess)
            return validation;

        var normalized = validation.Value with { UpdatedAtUtc = _timeProvider.GetUtcNow() };
        await _store.SaveAsync(normalized, ct).ConfigureAwait(false);

        foreach (var node in normalized.Nodes)
        {
            _mergeStatuses.TryRemove((normalized.WorkItemId, node.PrNumber), out _);
        }

        return NoeResult<PrStackDescriptor>.Success(normalized);
    }

    public async Task<NoeResult<PrStackDescriptor>> AdvanceAfterMergeAsync(
        WorkItemId workItemId,
        int mergedPrNumber,
        GitRevision mergeCommitSha,
        CancellationToken ct)
    {
        var result = await AdvanceAfterMergeWithPlanAsync(
            workItemId,
            mergedPrNumber,
            mergeCommitSha,
            RestackStrategy.UpdateBranchWithExpectedHeadSha,
            ct).ConfigureAwait(false);

        return result.IsSuccess
            ? NoeResult<PrStackDescriptor>.Success(result.Value.Stack)
            : NoeResult<PrStackDescriptor>.Failure(result.Error);
    }

    /// <summary>
    /// Marks the bottom-most unmerged PR as merged, computes the ordered cascade retarget/restack plan for downstream
    /// children, retargets the immediate child to trunk, and invalidates stale verification rounds on all descendants.
    /// Rejects any attempt to merge node <c>k</c> while parent <c>k-1</c> is still unmerged.
    /// </summary>
    public Task<NoeResult<StackMergeAdvanceResult>> AdvanceAfterMergeWithPlanAsync(
        WorkItemId workItemId,
        int mergedPrNumber,
        GitRevision mergeCommitSha,
        RestackStrategy strategy = RestackStrategy.UpdateBranchWithExpectedHeadSha,
        CancellationToken ct = default) =>
        AdvanceCoreAsync(workItemId, mergedPrNumber, mergeCommitSha, strategy, expected: null, ct);

    private async Task<NoeResult<StackMergeAdvanceResult>> AdvanceCoreAsync(
        WorkItemId workItemId, int mergedPrNumber, GitRevision mergeCommitSha, RestackStrategy strategy,
        PrStackDescriptor? expected, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(workItemId.Value))
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (mergedPrNumber <= 0)
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.ValidationFailed, "Merged PR number must be positive.");
        if (!MergeConfirmation.IsCommit(mergeCommitSha))
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.ValidationFailed, "A nonzero merge commit SHA is required.");

        NoeError? error = null;
        StackRestackPlan? computedPlan = null;

        var updated = await _store.UpdateAsync(workItemId, existing =>
        {
            if (expected is not null && !SameRevision(expected, existing, mergedPrNumber))
            {
                error = new NoeError(NoeErrorCode.Conflict, $"Stack changed during merge of PR #{mergedPrNumber}.");
                return existing;
            }

            var ordered = existing.Nodes.OrderBy(n => n.Position).ToArray();
            var targetIndex = Array.FindIndex(ordered, n => n.PrNumber == mergedPrNumber);
            if (targetIndex < 0)
            {
                error = new NoeError(NoeErrorCode.NotFound, $"PR #{mergedPrNumber} was not found in stack '{workItemId.Value}'.");
                return existing;
            }

            var target = ordered[targetIndex];
            if (target.IsMerged)
            {
                error = new NoeError(NoeErrorCode.Conflict, $"PR #{mergedPrNumber} is already merged in stack '{workItemId.Value}'.");
                return existing;
            }

            // Bottom-up merge invariant: NEVER allow merging node k while any ancestor 1..k-1 is unmerged.
            var unmergedParent = ordered.Take(targetIndex).FirstOrDefault(n => !n.IsMerged);
            if (unmergedParent is not null)
            {
                error = new NoeError(
                    NoeErrorCode.Conflict,
                    $"Cannot merge stack node {target.Position}/{ordered.Length} (PR #{target.PrNumber}) while parent node {unmergedParent.Position}/{ordered.Length} (PR #{unmergedParent.PrNumber}) is still unmerged.");
                return existing;
            }

            computedPlan = ComputeRestackPlanCore(
                existing,
                ordered,
                targetIndex,
                RestackTriggerKind.ParentMerged,
                mergeCommitSha,
                strategy,
                _timeProvider.GetUtcNow());

            var nextNodes = new PrStackNode[ordered.Length];
            for (var i = 0; i < ordered.Length; i++)
            {
                var node = ordered[i];
                if (i == targetIndex)
                {
                    nextNodes[i] = node with
                    {
                        IsMerged = true,
                        MergeCommitSha = mergeCommitSha
                    };
                }
                else if (i == targetIndex + 1 && !node.IsMerged)
                {
                    // Immediate child retargets baseBranch to trunk and invalidates its stale verification round.
                    nextNodes[i] = node with
                    {
                        BaseBranchName = existing.RootBaseBranch,
                        BaseSha = mergeCommitSha,
                        ActiveRoundKey = null,
                        VerificationState = VerificationState.Invalidated
                    };
                }
                else if (i > targetIndex + 1 && !node.IsMerged)
                {
                    // Transitive descendants will rebase onto updated parent tips; invalidate stale verification rounds.
                    nextNodes[i] = node with
                    {
                        ActiveRoundKey = null,
                        VerificationState = VerificationState.Invalidated
                    };
                }
                else
                {
                    nextNodes[i] = node;
                }
            }

            return existing with
            {
                Nodes = Array.AsReadOnly(nextNodes),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            };
        }, ct).ConfigureAwait(false);

        if (updated is null)
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.NotFound, $"PR stack '{workItemId.Value}' was not found.");

        if (error is not null)
            return NoeResult<StackMergeAdvanceResult>.Failure(error);

        CacheRestackStatuses(updated, computedPlan!);

        return NoeResult<StackMergeAdvanceResult>.Success(new StackMergeAdvanceResult(updated, computedPlan!));
    }

    /// <summary>
    /// Records a new head SHA on a parent PR in the stack, computes the cascade restack plan for downstream children,
    /// and invalidates stale child verification rounds.
    /// </summary>
    public async Task<NoeResult<StackMergeAdvanceResult>> UpdateParentHeadAsync(
        WorkItemId workItemId,
        int updatedPrNumber,
        GitRevision newHeadSha,
        RestackStrategy strategy = RestackStrategy.UpdateBranchWithExpectedHeadSha,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrEmpty(workItemId.Value))
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (updatedPrNumber <= 0)
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.ValidationFailed, "PR number must be positive.");
        if (string.IsNullOrEmpty(newHeadSha.Value))
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.ValidationFailed, "NewHeadSha is required.");

        NoeError? error = null;
        StackRestackPlan? computedPlan = null;

        var updated = await _store.UpdateAsync(workItemId, existing =>
        {
            var ordered = existing.Nodes.OrderBy(n => n.Position).ToArray();
            var targetIndex = Array.FindIndex(ordered, n => n.PrNumber == updatedPrNumber);
            if (targetIndex < 0)
            {
                error = new NoeError(NoeErrorCode.NotFound, $"PR #{updatedPrNumber} was not found in stack '{workItemId.Value}'.");
                return existing;
            }

            var target = ordered[targetIndex];
            if (target.IsMerged)
            {
                error = new NoeError(NoeErrorCode.Conflict, $"Cannot update head SHA of already merged PR #{updatedPrNumber}.");
                return existing;
            }

            computedPlan = ComputeRestackPlanCore(
                existing,
                ordered,
                targetIndex,
                RestackTriggerKind.ParentHeadChanged,
                newHeadSha,
                strategy,
                _timeProvider.GetUtcNow());

            var nextNodes = new PrStackNode[ordered.Length];
            for (var i = 0; i < ordered.Length; i++)
            {
                var node = ordered[i];
                if (i == targetIndex)
                {
                    nextNodes[i] = node with
                    {
                        HeadSha = newHeadSha,
                        ActiveRoundKey = null,
                        VerificationState = VerificationState.Invalidated
                    };
                }
                else if (i == targetIndex + 1 && !node.IsMerged)
                {
                    nextNodes[i] = node with
                    {
                        BaseSha = newHeadSha,
                        ActiveRoundKey = null,
                        VerificationState = VerificationState.Invalidated
                    };
                }
                else if (i > targetIndex + 1 && !node.IsMerged)
                {
                    nextNodes[i] = node with
                    {
                        ActiveRoundKey = null,
                        VerificationState = VerificationState.Invalidated
                    };
                }
                else
                {
                    nextNodes[i] = node;
                }
            }

            return existing with
            {
                Nodes = Array.AsReadOnly(nextNodes),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            };
        }, ct).ConfigureAwait(false);

        if (updated is null)
            return NoeResult<StackMergeAdvanceResult>.Failure(NoeErrorCode.NotFound, $"PR stack '{workItemId.Value}' was not found.");

        if (error is not null)
            return NoeResult<StackMergeAdvanceResult>.Failure(error);

        CacheStatus(updated, updated.Nodes.Single(n => n.PrNumber == updatedPrNumber), MergeStatus.BlockedByChecks);
        CacheRestackStatuses(updated, computedPlan!);

        return NoeResult<StackMergeAdvanceResult>.Success(new StackMergeAdvanceResult(updated, computedPlan!));
    }

    private void CacheRestackStatuses(PrStackDescriptor stack, StackRestackPlan plan)
    {
        foreach (var step in plan.Steps)
            CacheStatus(stack, stack.Nodes[step.Position - 1], MergeStatus.BaseMoved);
        _lastRestackPlans[stack.WorkItemId] = plan;
    }

    /// <summary>
    /// Updates a stack node's verification round state and optionally its head/base SHA after restacking.
    /// </summary>
    public async Task<NoeResult<PrStackDescriptor>> UpdateNodeVerificationAsync(
        WorkItemId workItemId,
        int prNumber,
        VerificationState verificationState,
        RoundKey? activeRoundKey,
        GitRevision? updatedHeadSha = null,
        GitRevision? updatedBaseSha = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        NoeError? error = null;

        var updated = await _store.UpdateAsync(workItemId, existing =>
        {
            var ordered = existing.Nodes.OrderBy(n => n.Position).ToArray();
            var idx = Array.FindIndex(ordered, n => n.PrNumber == prNumber);
            if (idx < 0)
            {
                error = new NoeError(NoeErrorCode.NotFound, $"PR #{prNumber} was not found in stack '{workItemId.Value}'.");
                return existing;
            }

            var node = ordered[idx];
            if (node.IsMerged)
            {
                error = new NoeError(NoeErrorCode.Conflict, $"Cannot modify verification state of already merged PR #{prNumber}.");
                return existing;
            }

            ordered[idx] = node with
            {
                VerificationState = verificationState,
                ActiveRoundKey = activeRoundKey,
                HeadSha = updatedHeadSha ?? node.HeadSha,
                BaseSha = updatedBaseSha ?? node.BaseSha
            };

            return existing with
            {
                Nodes = Array.AsReadOnly(ordered),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            };
        }, ct).ConfigureAwait(false);

        if (updated is null)
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.NotFound, $"PR stack '{workItemId.Value}' was not found.");

        if (error is not null)
            return NoeResult<PrStackDescriptor>.Failure(error);

        var updatedNode = updated.Nodes.Single(n => n.PrNumber == prNumber);
        if (updatedNode.VerificationState == VerificationState.Verified)
            _mergeStatuses.TryRemove((workItemId, prNumber), out _);
        else if (ComputeDefaultMergeStatus(updated, updatedNode) is { } defaultStatus)
            CacheStatus(updated, updatedNode, defaultStatus);
        return NoeResult<PrStackDescriptor>.Success(updated);
    }

    public void RecordNodeMergeStatus(WorkItemId workItemId, int prNumber, MergeStatus status)
    {
        if (status == MergeStatus.Merged)
            throw new ArgumentException("Use AdvanceAfterMergeAsync with the confirmed commit SHA.", nameof(status));
        _mergeStatuses[(workItemId, prNumber)] = new(status);
    }

    public MergeStatus? GetNodeMergeStatus(PrStackDescriptor stack, int prNumber)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var node = stack.Nodes.FirstOrDefault(n => n.PrNumber == prNumber)
            ?? throw new KeyNotFoundException($"PR #{prNumber} is not part of stack '{stack.WorkItemId.Value}'.");

        if (node.IsMerged)
            return MergeStatus.Merged;

        return _mergeStatuses.TryGetValue((stack.WorkItemId, prNumber), out var recorded) && recorded.AppliesTo(stack, node)
            ? recorded.Status
            : ComputeDefaultMergeStatus(stack, node);
    }

    /// <summary>
    /// Computes an ordered cascade retarget/restack plan when <paramref name="triggerPrNumber"/> merges or changes
    /// its head SHA.
    /// </summary>
    public StackRestackPlan ComputeRestackPlan(
        PrStackDescriptor stack,
        int triggerPrNumber,
        RestackTriggerKind trigger,
        GitRevision triggerNewSha,
        RestackStrategy strategy = RestackStrategy.UpdateBranchWithExpectedHeadSha)
    {
        ArgumentNullException.ThrowIfNull(stack);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(triggerPrNumber);
        ArgumentException.ThrowIfNullOrEmpty(triggerNewSha.Value);

        var ordered = stack.Nodes.OrderBy(n => n.Position).ToArray();
        var triggerIndex = Array.FindIndex(ordered, n => n.PrNumber == triggerPrNumber);
        if (triggerIndex < 0)
            throw new KeyNotFoundException($"PR #{triggerPrNumber} is not part of stack '{stack.WorkItemId.Value}'.");

        return ComputeRestackPlanCore(
            stack,
            ordered,
            triggerIndex,
            trigger,
            triggerNewSha,
            strategy,
            _timeProvider.GetUtcNow());
    }

    public async Task<NoeResult<StackRestackPlan>> ComputeRestackPlanAsync(
        WorkItemId workItemId,
        int triggerPrNumber,
        RestackTriggerKind trigger,
        GitRevision triggerNewSha,
        RestackStrategy strategy = RestackStrategy.UpdateBranchWithExpectedHeadSha,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        var stack = await _store.GetAsync(workItemId, ct).ConfigureAwait(false);
        if (stack is null)
            return NoeResult<StackRestackPlan>.Failure(NoeErrorCode.NotFound, $"PR stack '{workItemId.Value}' was not found.");

        if (!stack.Nodes.Any(n => n.PrNumber == triggerPrNumber))
            return NoeResult<StackRestackPlan>.Failure(NoeErrorCode.NotFound, $"PR #{triggerPrNumber} was not found in stack '{workItemId.Value}'.");

        return NoeResult<StackRestackPlan>.Success(ComputeRestackPlan(stack, triggerPrNumber, trigger, triggerNewSha, strategy));
    }

    /// <summary>
    /// Returns the single eligible-to-merge bottom node in the stack, or <see langword="null"/> if no node can merge
    /// yet (e.g. all merged, or the lowest unmerged node is not <see cref="VerificationState.Verified"/> or not
    /// retargeted to trunk).
    /// </summary>
    public PrStackNode? GetEligibleToMergeNode(PrStackDescriptor stack)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var ordered = stack.Nodes.OrderBy(n => n.Position).ToArray();
        var bottomUnmerged = ordered.FirstOrDefault(n => !n.IsMerged);
        if (bottomUnmerged is null)
            return null;

        return CanMergeNode(stack, bottomUnmerged.PrNumber, out _) ? bottomUnmerged : null;
    }

    /// <summary>
    /// Evaluates whether <paramref name="prNumber"/> is eligible to merge right now.
    /// Enforces that node <c>k</c> can NEVER merge while parent <c>k-1</c> is still unmerged.
    /// </summary>
    public bool CanMergeNode(PrStackDescriptor stack, int prNumber, out string? blockReason)
    {
        var eligibility = EvaluateNodeMergeEligibility(stack, prNumber);
        blockReason = eligibility.BlockReason;
        return eligibility.IsEligibleToMerge;
    }

    public StackNodeMergeEligibility EvaluateNodeMergeEligibility(PrStackDescriptor stack, int prNumber)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var ordered = stack.Nodes.OrderBy(n => n.Position).ToArray();
        var index = Array.FindIndex(ordered, n => n.PrNumber == prNumber);
        if (index < 0)
            throw new KeyNotFoundException($"PR #{prNumber} is not part of stack '{stack.WorkItemId.Value}'.");

        var node = ordered[index];
        var chip = GetStackChipLabel(node.Position, ordered.Length);

        if (node.IsMerged)
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Length, node.PrNumber, chip,
                IsEligibleToMerge: false, MergeStatus.Merged, "PR is already merged.");
        }

        var unmergedParent = ordered.Take(index).FirstOrDefault(n => !n.IsMerged);
        if (unmergedParent is not null)
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Length, node.PrNumber, chip,
                IsEligibleToMerge: false, MergeStatus.BlockedByPolicy,
                $"Parent stack node {unmergedParent.Position}/{ordered.Length} (PR #{unmergedParent.PrNumber}) must merge first.");
        }

        if (!string.Equals(node.BaseBranchName, stack.RootBaseBranch, StringComparison.Ordinal))
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Length, node.PrNumber, chip,
                IsEligibleToMerge: false, MergeStatus.BaseMoved,
                $"PR #{node.PrNumber} base branch '{node.BaseBranchName}' must be retargeted to trunk '{stack.RootBaseBranch}' before merging.");
        }

        if (node.VerificationState != VerificationState.Verified)
        {
            var status = node.VerificationState == VerificationState.Invalidated
                ? MergeStatus.BaseMoved
                : MergeStatus.BlockedByChecks;
            return new StackNodeMergeEligibility(
                node.Position, ordered.Length, node.PrNumber, chip,
                IsEligibleToMerge: false, status,
                $"PR #{node.PrNumber} verification state is '{node.VerificationState}' (must be Verified).");
        }

        var recordedStatus = GetNodeMergeStatus(stack, node.PrNumber);
        if (recordedStatus is MergeStatus.BlockedByProtectedPath or MergeStatus.Conflict or MergeStatus.NeedsYou)
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Length, node.PrNumber, chip,
                IsEligibleToMerge: false, recordedStatus,
                $"PR #{node.PrNumber} is currently blocked with merge status '{recordedStatus}'.");
        }

        return new StackNodeMergeEligibility(
            node.Position, ordered.Length, node.PrNumber, chip,
            IsEligibleToMerge: true, recordedStatus, BlockReason: null);
    }

    public IReadOnlyList<StackNodeMergeEligibility> EvaluateAllNodes(PrStackDescriptor stack)
    {
        ArgumentNullException.ThrowIfNull(stack);
        return stack.Nodes
            .OrderBy(n => n.Position)
            .Select(n => EvaluateNodeMergeEligibility(stack, n.PrNumber))
            .ToArray();
    }

    /// <summary>
    /// Executes a strictly bottom-up merge of <paramref name="prNumber"/> through <see cref="IMergeExecutor"/>,
    /// refusing any node whose parent is still unmerged or whose verification round is not <c>Verified</c>.
    /// </summary>
    public Task<NoeResult<StackNodeMergeExecutionResult>> ExecuteBottomUpMergeAsync(
        WorkItemId workItemId,
        int prNumber,
        StackMergeContext context,
        CancellationToken ct = default)
    {
        if (_mergeExecutor is null)
        {
            return Task.FromResult(NoeResult<StackNodeMergeExecutionResult>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                "No IMergeExecutor is configured for StackedPrService."));
        }

        return ExecuteBottomUpMergeAsync(workItemId, prNumber, context, _mergeExecutor, ct);
    }

    public async Task<NoeResult<StackNodeMergeExecutionResult>> ExecuteBottomUpMergeAsync(
        WorkItemId workItemId,
        int prNumber,
        StackMergeContext context,
        IMergeExecutor mergeExecutor,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(mergeExecutor);

        var stack = await _store.GetAsync(workItemId, ct).ConfigureAwait(false);
        if (stack is null)
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.NotFound, $"PR stack '{workItemId.Value}' was not found.");

        var node = stack.Nodes.FirstOrDefault(n => n.PrNumber == prNumber);
        if (node is null)
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.NotFound, $"PR #{prNumber} was not found in stack '{workItemId.Value}'.");

        var eligibility = EvaluateNodeMergeEligibility(stack, prNumber);
        if (!eligibility.IsEligibleToMerge)
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.Conflict, eligibility.BlockReason ?? "Stack node is not eligible to merge.");

        if (node.ActiveRoundKey is not { } roundKey)
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.ValidationFailed, $"PR #{prNumber} has no ActiveRoundKey.");

        var request = new MergeRequest(
            RequestId.New(),
            stack.ProjectId,
            stack.RepositoryId,
            node.PrNumber,
            node.BaseBranchName,
            roundKey,
            node.HeadSha,
            node.BaseSha,
            context.PolicyDigest,
            context.AuthorityTerm,
            context.IsMergeGroup,
            context.RequestedByUserId,
            _timeProvider.GetUtcNow());

        var mergeResult = await mergeExecutor.ExecuteMergeAsync(request, ct).ConfigureAwait(false);
        if (!mergeResult.IsSuccess)
            return NoeResult<StackNodeMergeExecutionResult>.Failure(mergeResult.Error);

        var outcome = mergeResult.Value;
        if (!MergeConfirmation.Matches(outcome, prNumber, node.HeadSha, roundKey))
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.Conflict, $"Merge outcome does not match PR #{prNumber}.");

        if (outcome.Status == MergeStatus.Merged)
        {
            var advanced = await AdvanceCoreAsync(
                workItemId,
                prNumber,
                outcome.MergeCommitSha.GetValueOrDefault(),
                context.RestackStrategy,
                stack,
                ct).ConfigureAwait(false);

            if (!advanced.IsSuccess)
                return NoeResult<StackNodeMergeExecutionResult>.Failure(advanced.Error);

            return NoeResult<StackNodeMergeExecutionResult>.Success(
                new StackNodeMergeExecutionResult(outcome, advanced.Value.Stack, advanced.Value.RestackPlan));
        }

        var current = await _store.UpdateAsync(workItemId, existing =>
        {
            if (SameRevision(stack, existing, prNumber))
                CacheStatus(existing, node, outcome.Status);
            return existing;
        }, ct).ConfigureAwait(false);
        if (current is null || !SameRevision(stack, current, prNumber))
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.Conflict, $"Stack changed during merge of PR #{prNumber}.");
        return NoeResult<StackNodeMergeExecutionResult>.Success(
            new StackNodeMergeExecutionResult(outcome, current, RestackPlan: null));
    }

    // Compare the node itself as well as the persisted timestamp. Multiple revisions
    // can share one SQLite millisecond, including round-only changes on the same head.
    private static bool SameRevision(PrStackDescriptor expected, PrStackDescriptor current, int prNumber) =>
        expected.ProjectId == current.ProjectId && expected.RepositoryId == current.RepositoryId &&
        expected.RootBaseBranch == current.RootBaseBranch && expected.UpdatedAtUtc == current.UpdatedAtUtc &&
        expected.Nodes.Single(n => n.PrNumber == prNumber) == current.Nodes.FirstOrDefault(n => n.PrNumber == prNumber);

    public string GeneratePrBodyFooter(PrStackDescriptor stack, int currentPrNumber, string? stackIdOverride = null)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var statuses = SnapshotMergeStatuses(stack);
        return PrBodyFooterGenerator.GenerateStackFooter(stack, currentPrNumber, statuses, stackIdOverride);
    }

    public string UpsertPrBodyFooter(
        string? existingBody,
        PrStackDescriptor stack,
        int currentPrNumber,
        string? stackIdOverride = null)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var statuses = SnapshotMergeStatuses(stack);
        return PrBodyFooterGenerator.UpsertStackFooter(existingBody, stack, currentPrNumber, statuses, stackIdOverride);
    }

    private Dictionary<int, MergeStatus> SnapshotMergeStatuses(PrStackDescriptor stack)
    {
        var map = new Dictionary<int, MergeStatus>(stack.Nodes.Count);
        foreach (var node in stack.Nodes)
        {
            if (_mergeStatuses.TryGetValue((stack.WorkItemId, node.PrNumber), out var status) && status.AppliesTo(stack, node))
                map[node.PrNumber] = status.Status;
        }

        return map;
    }

    private static StackRestackPlan ComputeRestackPlanCore(
        PrStackDescriptor stack,
        PrStackNode[] ordered,
        int triggerIndex,
        RestackTriggerKind trigger,
        GitRevision triggerNewSha,
        RestackStrategy strategy,
        DateTimeOffset now)
    {
        var triggerNode = ordered[triggerIndex];
        var downstream = ordered.Skip(triggerIndex + 1).Where(n => !n.IsMerged).ToArray();
        var steps = new List<RestackStep>(downstream.Length);
        var invalidatedKeys = new List<RoundKey>();

        for (var i = 0; i < downstream.Length; i++)
        {
            var child = downstream[i];
            string targetBase;
            bool retargetBase;
            GitRevision? newBaseSha;

            if (i == 0)
            {
                if (trigger == RestackTriggerKind.ParentMerged)
                {
                    targetBase = stack.RootBaseBranch;
                    retargetBase = true;
                    newBaseSha = triggerNewSha;
                }
                else
                {
                    targetBase = triggerNode.BranchName;
                    retargetBase = !string.Equals(child.BaseBranchName, targetBase, StringComparison.Ordinal);
                    newBaseSha = triggerNewSha;
                }
            }
            else
            {
                var immediateParent = downstream[i - 1];
                targetBase = immediateParent.BranchName;
                retargetBase = !string.Equals(child.BaseBranchName, targetBase, StringComparison.Ordinal);
                newBaseSha = null; // Known after immediateParent completes its rebase/update-branch.
            }

            if (child.ActiveRoundKey is { } staleRoundKey)
                invalidatedKeys.Add(staleRoundKey);

            steps.Add(new RestackStep(
                StepOrder: i + 1,
                Position: child.Position,
                PrNumber: child.PrNumber,
                BranchName: child.BranchName,
                PreviousBaseBranch: child.BaseBranchName,
                TargetBaseBranch: targetBase,
                RetargetBaseBranch: retargetBase,
                ExpectedHeadSha: child.HeadSha,
                PreviousBaseSha: child.BaseSha,
                NewBaseSha: newBaseSha,
                Strategy: strategy,
                InvalidateVerificationRound: true,
                InvalidatedRoundKey: child.ActiveRoundKey,
                PreviousVerificationState: child.VerificationState,
                StartNewVerificationRound: true));
        }

        return new StackRestackPlan(
            stack.WorkItemId,
            stack.ProjectId,
            stack.RepositoryId,
            stack.RootBaseBranch,
            trigger,
            triggerNode.PrNumber,
            triggerNewSha,
            Array.AsReadOnly(steps.ToArray()),
            Array.AsReadOnly(invalidatedKeys.ToArray()),
            now);
    }

    private static NoeResult<PrStackDescriptor> ValidateAndNormalizeStack(PrStackDescriptor stack)
    {
        if (stack is null)
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Stack descriptor is required.");
        if (string.IsNullOrEmpty(stack.WorkItemId.Value))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "WorkItemId is required.");
        if (string.IsNullOrEmpty(stack.ProjectId.Value))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (string.IsNullOrWhiteSpace(stack.RepositoryId))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "RepositoryId is required.");
        if (string.IsNullOrWhiteSpace(stack.RootBaseBranch))
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "RootBaseBranch is required.");
        if (stack.Nodes is null || stack.Nodes.Count == 0)
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "A PR stack must contain at least one node.");

        var rootBase = stack.RootBaseBranch.Trim();
        var seenPrNumbers = new HashSet<int>();
        var seenBranches = new HashSet<string>(StringComparer.Ordinal);
        var seenPositions = new HashSet<int>();
        var baseByBranch = new Dictionary<string, string>(StringComparer.Ordinal);
        var normalizedNodes = new List<PrStackNode>(stack.Nodes.Count);

        foreach (var rawNode in stack.Nodes)
        {
            if (rawNode is null)
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, "Stack contains a null node.");
            if (rawNode.Position <= 0 || rawNode.Position > stack.Nodes.Count)
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Stack node position {rawNode.Position} is out of range 1..{stack.Nodes.Count}.");
            if (!seenPositions.Add(rawNode.Position))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate stack position {rawNode.Position}.");
            if (rawNode.PrNumber <= 0)
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR number {rawNode.PrNumber} must be positive.");
            if (!seenPrNumbers.Add(rawNode.PrNumber))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate PR number #{rawNode.PrNumber} in stack.");

            var branch = rawNode.BranchName?.Trim() ?? string.Empty;
            var baseBranch = rawNode.BaseBranchName?.Trim() ?? string.Empty;
            if (string.IsNullOrWhiteSpace(branch))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty BranchName.");
            if (string.IsNullOrWhiteSpace(baseBranch))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty BaseBranchName.");
            if (string.Equals(branch, rootBase, StringComparison.Ordinal))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} branch '{branch}' cannot equal RootBaseBranch '{rootBase}' (cycle).");
            if (string.Equals(branch, baseBranch, StringComparison.Ordinal))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} branch '{branch}' cannot target itself (cycle).");
            if (!seenBranches.Add(branch))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Duplicate branch name '{branch}' in stack.");
            if (string.IsNullOrEmpty(rawNode.HeadSha.Value))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty HeadSha.");
            if (string.IsNullOrEmpty(rawNode.BaseSha.Value))
                return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"PR #{rawNode.PrNumber} has an empty BaseSha.");

            baseByBranch[branch] = baseBranch;
            normalizedNodes.Add(rawNode with { BranchName = branch, BaseBranchName = baseBranch });
        }

        // Explicit DAG cycle detection on branch -> baseBranch edges before checking linear chain linkage.
        var color = new Dictionary<string, int>(StringComparer.Ordinal); // 0 = unvisited, 1 = visiting, 2 = visited
        foreach (var branch in baseByBranch.Keys)
        {
            if (HasCycle(branch, baseByBranch, color))
            {
                return NoeResult<PrStackDescriptor>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Cycle detected in PR stack branch graph involving branch '{branch}'.");
            }
        }

        var ordered = normalizedNodes.OrderBy(n => n.Position).ToArray();
        var seenUnmerged = false;

        for (var i = 0; i < ordered.Length; i++)
        {
            var node = ordered[i];
            if (node.Position != i + 1)
            {
                return NoeResult<PrStackDescriptor>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Stack positions must be contiguous 1..{ordered.Length}; found {node.Position} at index {i}.");
            }

            if (node.IsMerged)
            {
                if (!MergeConfirmation.IsCommit(node.MergeCommitSha))
                    return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.ValidationFailed, $"Merged PR #{node.PrNumber} requires a nonzero merge commit SHA.");
                if (seenUnmerged)
                {
                    return NoeResult<PrStackDescriptor>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Invalid merge state: node {node.Position}/{ordered.Length} (PR #{node.PrNumber}) is marked merged while an earlier parent is still unmerged.");
                }
            }
            else
            {
                seenUnmerged = true;
            }

            if (i == 0)
            {
                if (!string.Equals(node.BaseBranchName, rootBase, StringComparison.Ordinal))
                {
                    return NoeResult<PrStackDescriptor>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Root stack node 1/{ordered.Length} (PR #{node.PrNumber}) must target RootBaseBranch '{rootBase}', not '{node.BaseBranchName}'.");
                }
            }
            else
            {
                var parent = ordered[i - 1];
                var matchesParent = string.Equals(node.BaseBranchName, parent.BranchName, StringComparison.Ordinal);
                var matchesRootAfterParentMerged = parent.IsMerged &&
                    string.Equals(node.BaseBranchName, rootBase, StringComparison.Ordinal);

                if (!matchesParent && !matchesRootAfterParentMerged)
                {
                    return NoeResult<PrStackDescriptor>.Failure(
                        NoeErrorCode.ValidationFailed,
                        $"Broken parent-child linkage: node {node.Position}/{ordered.Length} (PR #{node.PrNumber}) has baseBranch '{node.BaseBranchName}', expected '{parent.BranchName}'{(parent.IsMerged ? $" or '{rootBase}'" : string.Empty)}.");
                }
            }
        }

        return NoeResult<PrStackDescriptor>.Success(stack with
        {
            RepositoryId = stack.RepositoryId.Trim(),
            RootBaseBranch = rootBase,
            Nodes = Array.AsReadOnly(ordered)
        });
    }

    private static bool HasCycle(
        string startBranch,
        Dictionary<string, string> baseByBranch,
        Dictionary<string, int> color)
    {
        if (color.TryGetValue(startBranch, out var state))
        {
            if (state == 1)
                return true;
            if (state == 2)
                return false;
        }

        var path = new List<string>();
        var current = startBranch;
        while (baseByBranch.TryGetValue(current, out var parent))
        {
            if (color.TryGetValue(current, out var curState))
            {
                if (curState == 1)
                    return true;
                if (curState == 2)
                    break;
            }

            color[current] = 1;
            path.Add(current);
            current = parent;
        }

        foreach (var visited in path)
            color[visited] = 2;

        return false;
    }

    private static MergeStatus? ComputeDefaultMergeStatus(PrStackDescriptor stack, PrStackNode node)
    {
        if (node.IsMerged)
            return MergeStatus.Merged;

        var ordered = stack.Nodes.OrderBy(n => n.Position).ToArray();
        var index = Array.FindIndex(ordered, n => n.PrNumber == node.PrNumber);
        if (index > 0 && ordered.Take(index).Any(n => !n.IsMerged))
            return MergeStatus.BlockedByPolicy;

        if (!string.Equals(node.BaseBranchName, stack.RootBaseBranch, StringComparison.Ordinal))
            return MergeStatus.BaseMoved;

        return node.VerificationState switch
        {
            VerificationState.Verified => null,
            VerificationState.Invalidated => MergeStatus.BaseMoved,
            _ => MergeStatus.BlockedByChecks
        };
    }
}
