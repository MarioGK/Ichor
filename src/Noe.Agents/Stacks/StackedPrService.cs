using System.Diagnostics.CodeAnalysis;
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
    private const int MaxCachedMergeStatuses = 4096;
    private const int MaxCachedRestackPlans = 1024;

    private readonly IPrStackStore _store;
    private readonly IMergeExecutor? _mergeExecutor;
    private readonly TimeProvider _timeProvider;
    private readonly BoundedLruCache<(WorkItemId WorkItemId, int PrNumber), NodeStatus> _mergeStatuses = new(MaxCachedMergeStatuses);
    private readonly BoundedLruCache<WorkItemId, StackRestackPlan> _lastRestackPlans = new(MaxCachedRestackPlans);

    private sealed record NodeStatus(MergeStatus Status, ProjectId? Project = null, string? Repository = null, PrStackNode? Node = null)
    {
        public bool AppliesTo(PrStackDescriptor stack, PrStackNode node) =>
            Node is null || (Project == stack.ProjectId && Repository == stack.RepositoryId && Node == node);
    }

    private void CacheStatus(PrStackDescriptor stack, PrStackNode node, MergeStatus status) =>
        _mergeStatuses.Set(
            (stack.WorkItemId, node.PrNumber),
            new NodeStatus(status, stack.ProjectId, stack.RepositoryId, node));

    private sealed class BoundedLruCache<TKey, TValue>
        where TKey : notnull
        where TValue : class
    {
        private readonly Lock _gate = new();
        private readonly int _maxEntries;
        private readonly Dictionary<TKey, LinkedListNode<CacheEntry>> _entries;
        private readonly LinkedList<CacheEntry> _lru = new();

        public BoundedLruCache(int maxEntries)
        {
            ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxEntries);
            _maxEntries = maxEntries;
            _entries = new Dictionary<TKey, LinkedListNode<CacheEntry>>(Math.Min(maxEntries, 64));
        }

        public bool TryGetValue(TKey key, [NotNullWhen(true)] out TValue? value)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(key, out var node))
                {
                    if (!ReferenceEquals(node, _lru.First))
                    {
                        _lru.Remove(node);
                        _lru.AddFirst(node);
                    }

                    value = node.Value.Value;
                    return true;
                }
            }

            value = null;
            return false;
        }

        public void Set(TKey key, TValue value)
        {
            lock (_gate)
            {
                if (_entries.TryGetValue(key, out var existing))
                {
                    existing.Value = new CacheEntry(key, value);
                    if (!ReferenceEquals(existing, _lru.First))
                    {
                        _lru.Remove(existing);
                        _lru.AddFirst(existing);
                    }

                    return;
                }

                if (_entries.Count >= _maxEntries && _lru.Last is { } oldest)
                {
                    _lru.RemoveLast();
                    _entries.Remove(oldest.Value.Key);
                    oldest.Value = new CacheEntry(key, value);
                    _lru.AddFirst(oldest);
                    _entries[key] = oldest;
                    return;
                }

                var node = new LinkedListNode<CacheEntry>(new CacheEntry(key, value));
                _lru.AddFirst(node);
                _entries[key] = node;
            }
        }

        public bool TryRemove(TKey key, [NotNullWhen(true)] out TValue? value)
        {
            lock (_gate)
            {
                if (_entries.Remove(key, out var node))
                {
                    _lru.Remove(node);
                    value = node.Value.Value;
                    return true;
                }
            }

            value = null;
            return false;
        }

        public void Clear()
        {
            lock (_gate)
            {
                _entries.Clear();
                _lru.Clear();
            }
        }

        private readonly record struct CacheEntry(TKey Key, TValue Value);
    }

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
        _lastRestackPlans.TryGetValue(workItemId, out var plan) ? plan : null;

    public async Task<NoeResult<PrStackDescriptor>> RegisterStackAsync(PrStackDescriptor stack, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var validation = PrStackValidator.ValidateAndNormalizeStack(stack);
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

            var ordered = PrStackValidator.OrderNodes(existing.Nodes);
            var targetIndex = PrStackValidator.FindIndexByPrNumber(ordered, mergedPrNumber);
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

            if (PrStackValidator.AncestorBlockReason(ordered, targetIndex) is { } reason)
            {
                error = new NoeError(NoeErrorCode.Conflict, reason);
                return existing;
            }

            computedPlan = StackRestackPlanner.ComputeRestackPlan(
                existing,
                ordered,
                targetIndex,
                RestackTriggerKind.ParentMerged,
                mergeCommitSha,
                strategy,
                _timeProvider.GetUtcNow());

            var nextNodes = new PrStackNode[ordered.Count];
            for (var i = 0; i < ordered.Count; i++)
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
            var ordered = PrStackValidator.OrderNodes(existing.Nodes);
            var targetIndex = PrStackValidator.FindIndexByPrNumber(ordered, updatedPrNumber);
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

            computedPlan = StackRestackPlanner.ComputeRestackPlan(
                existing,
                ordered,
                targetIndex,
                RestackTriggerKind.ParentHeadChanged,
                newHeadSha,
                strategy,
                _timeProvider.GetUtcNow());

            var nextNodes = new PrStackNode[ordered.Count];
            for (var i = 0; i < ordered.Count; i++)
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
        _lastRestackPlans.Set(stack.WorkItemId, plan);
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
            var ordered = PrStackValidator.OrderNodes(existing.Nodes);
            var idx = PrStackValidator.FindIndexByPrNumber(ordered, prNumber);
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

            var nextNodes = new PrStackNode[ordered.Count];
            for (var i = 0; i < ordered.Count; i++)
                nextNodes[i] = ordered[i];

            nextNodes[idx] = node with
            {
                VerificationState = verificationState,
                ActiveRoundKey = activeRoundKey,
                HeadSha = updatedHeadSha ?? node.HeadSha,
                BaseSha = updatedBaseSha ?? node.BaseSha
            };

            return existing with
            {
                Nodes = Array.AsReadOnly(nextNodes),
                UpdatedAtUtc = _timeProvider.GetUtcNow()
            };
        }, ct).ConfigureAwait(false);

        if (updated is null)
            return NoeResult<PrStackDescriptor>.Failure(NoeErrorCode.NotFound, $"PR stack '{workItemId.Value}' was not found.");

        if (error is not null)
            return NoeResult<PrStackDescriptor>.Failure(error);

        var updatedOrdered = PrStackValidator.OrderNodes(updated.Nodes);
        var updatedIndex = PrStackValidator.FindIndexByPrNumber(updatedOrdered, prNumber);
        var updatedNode = updatedOrdered[updatedIndex];
        if (updatedNode.VerificationState == VerificationState.Verified)
            _mergeStatuses.TryRemove((workItemId, prNumber), out _);
        else if (ComputeDefaultMergeStatusCore(updated, updatedNode, PrStackValidator.AncestorBlockReason(updatedOrdered, updatedIndex)) is { } defaultStatus)
            CacheStatus(updated, updatedNode, defaultStatus);
        return NoeResult<PrStackDescriptor>.Success(updated);
    }

    public void RecordNodeMergeStatus(WorkItemId workItemId, int prNumber, MergeStatus status)
    {
        if (status == MergeStatus.Merged)
            throw new ArgumentException("Use AdvanceAfterMergeAsync with the confirmed commit SHA.", nameof(status));
        _mergeStatuses.Set((workItemId, prNumber), new NodeStatus(status));
    }

    public MergeStatus? GetNodeMergeStatus(PrStackDescriptor stack, int prNumber)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var ordered = PrStackValidator.OrderNodes(stack.Nodes);
        var index = PrStackValidator.FindIndexByPrNumber(ordered, prNumber);
        if (index < 0)
            throw new KeyNotFoundException($"PR #{prNumber} is not part of stack '{stack.WorkItemId.Value}'.");

        var node = ordered[index];
        return GetNodeMergeStatusCore(stack, node, PrStackValidator.AncestorBlockReason(ordered, index));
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

        var ordered = PrStackValidator.OrderNodes(stack.Nodes);
        var triggerIndex = PrStackValidator.FindIndexByPrNumber(ordered, triggerPrNumber);
        if (triggerIndex < 0)
            throw new KeyNotFoundException($"PR #{triggerPrNumber} is not part of stack '{stack.WorkItemId.Value}'.");

        return StackRestackPlanner.ComputeRestackPlan(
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

        if (PrStackValidator.FindIndexByPrNumber(stack.Nodes, triggerPrNumber) < 0)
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
        var ordered = PrStackValidator.OrderNodes(stack.Nodes);
        string? ancestorBlock = null;
        for (var i = 0; i < ordered.Count; i++)
        {
            var node = ordered[i];
            if (!node.IsMerged)
            {
                var eligibility = EvaluateNodeMergeEligibilityCore(stack, ordered, i, ancestorBlock);
                return eligibility.IsEligibleToMerge ? node : null;
            }

            ancestorBlock ??= PrStackValidator.NodeBlocksDescendantsReason(node, ordered.Count);
        }

        return null;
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
        var ordered = PrStackValidator.OrderNodes(stack.Nodes);
        var index = PrStackValidator.FindIndexByPrNumber(ordered, prNumber);
        if (index < 0)
            throw new KeyNotFoundException($"PR #{prNumber} is not part of stack '{stack.WorkItemId.Value}'.");

        return EvaluateNodeMergeEligibilityCore(
            stack,
            ordered,
            index,
            PrStackValidator.AncestorBlockReason(ordered, index));
    }

    public IReadOnlyList<StackNodeMergeEligibility> EvaluateAllNodes(PrStackDescriptor stack)
    {
        ArgumentNullException.ThrowIfNull(stack);
        var ordered = PrStackValidator.OrderNodes(stack.Nodes);
        var results = new StackNodeMergeEligibility[ordered.Count];
        string? ancestorBlock = null;

        for (var i = 0; i < ordered.Count; i++)
        {
            results[i] = EvaluateNodeMergeEligibilityCore(stack, ordered, i, ancestorBlock);
            ancestorBlock ??= PrStackValidator.NodeBlocksDescendantsReason(ordered[i], ordered.Count);
        }

        return results;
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

        var ordered = PrStackValidator.OrderNodes(stack.Nodes);
        var index = PrStackValidator.FindIndexByPrNumber(ordered, prNumber);
        if (index < 0)
            return NoeResult<StackNodeMergeExecutionResult>.Failure(NoeErrorCode.NotFound, $"PR #{prNumber} was not found in stack '{workItemId.Value}'.");

        var node = ordered[index];
        var eligibility = EvaluateNodeMergeEligibilityCore(stack, ordered, index, PrStackValidator.AncestorBlockReason(ordered, index));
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

    private StackNodeMergeEligibility EvaluateNodeMergeEligibilityCore(
        PrStackDescriptor stack,
        IReadOnlyList<PrStackNode> ordered,
        int index,
        string? ancestorBlockReason)
    {
        var node = ordered[index];
        var chip = GetStackChipLabel(node.Position, ordered.Count);

        if (node.IsMerged)
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Count, node.PrNumber, chip,
                IsEligibleToMerge: false, MergeStatus.Merged, "PR is already merged.");
        }

        if (ancestorBlockReason is not null)
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Count, node.PrNumber, chip,
                IsEligibleToMerge: false, MergeStatus.BlockedByPolicy, ancestorBlockReason);
        }

        if (!string.Equals(node.BaseBranchName, stack.RootBaseBranch, StringComparison.Ordinal))
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Count, node.PrNumber, chip,
                IsEligibleToMerge: false, MergeStatus.BaseMoved,
                $"PR #{node.PrNumber} base branch '{node.BaseBranchName}' must be retargeted to trunk '{stack.RootBaseBranch}' before merging.");
        }

        if (node.VerificationState != VerificationState.Verified)
        {
            var status = node.VerificationState == VerificationState.Invalidated
                ? MergeStatus.BaseMoved
                : MergeStatus.BlockedByChecks;
            return new StackNodeMergeEligibility(
                node.Position, ordered.Count, node.PrNumber, chip,
                IsEligibleToMerge: false, status,
                $"PR #{node.PrNumber} verification state is '{node.VerificationState}' (must be Verified).");
        }

        var recordedStatus = GetNodeMergeStatusCore(stack, node, ancestorBlockReason);
        if (recordedStatus is MergeStatus.BlockedByProtectedPath or MergeStatus.Conflict or MergeStatus.NeedsYou)
        {
            return new StackNodeMergeEligibility(
                node.Position, ordered.Count, node.PrNumber, chip,
                IsEligibleToMerge: false, recordedStatus,
                $"PR #{node.PrNumber} is currently blocked with merge status '{recordedStatus}'.");
        }

        return new StackNodeMergeEligibility(
            node.Position, ordered.Count, node.PrNumber, chip,
            IsEligibleToMerge: true, recordedStatus, BlockReason: null);
    }

    private MergeStatus? GetNodeMergeStatusCore(
        PrStackDescriptor stack,
        PrStackNode node,
        string? ancestorBlockReason)
    {
        if (node.IsMerged)
            return MergeStatus.Merged;

        return _mergeStatuses.TryGetValue((stack.WorkItemId, node.PrNumber), out var recorded) && recorded.AppliesTo(stack, node)
            ? recorded.Status
            : ComputeDefaultMergeStatusCore(stack, node, ancestorBlockReason);
    }

    private static MergeStatus? ComputeDefaultMergeStatusCore(
        PrStackDescriptor stack,
        PrStackNode node,
        string? ancestorBlockReason)
    {
        if (node.IsMerged)
            return MergeStatus.Merged;

        if (ancestorBlockReason is not null)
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
