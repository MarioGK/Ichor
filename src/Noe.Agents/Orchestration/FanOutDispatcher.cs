using System.Collections.Concurrent;
using Noe.Abstractions.Agents;
using Noe.Agents.Presets;
using Noe.Contracts.Agents;
using Noe.Execution.Concurrency;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.Providers.Routing;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Dynamic parallel <c>fan_out</c> flash swarm dispatcher (packet A03).
/// Enforces depth/branch/cost/causation breakers, adaptive DeepSeek prefix priming (warm-up sibling
/// runs first when &gt;= 3 siblings share a prefix), parent permit release while waiting (preventing
/// nested-semaphore deadlocks), exclusive write leases for <c>canEditRepo</c> branches (shared read
/// leases for read-only branches), quorum/best-effort/fail-fast policies, structured port parsing
/// with retry hints, context scoping, and live <c>$_swarm</c> progress snapshots.
/// </summary>
public sealed class FanOutDispatcher : IFanOutDispatcher
{
    private readonly ISpecialistRegistry _specialists;
    private readonly FlashRouter _flashRouter;
    private readonly FanOutDispatcherOptions _options;
    private readonly ContextScopingBudget _contextBudget;
    private readonly WorktreeMutationLeaseAdapter? _leaseAdapter;
    private readonly TimeProvider _time;
    private readonly FanOutBranchExecutor _branchExecutor;
    private readonly ConcurrentDictionary<RequestId, FanOutBatchState> _batches = new();

    public FanOutDispatcher(
        ISpecialistRegistry specialists,
        FlashRouter flashRouter,
        WorktreeMutationLeaseManager leaseManager,
        IBranchRunner runner,
        FanOutDispatcherOptions? options = null,
        ForegroundReservedSemaphore? turnSemaphore = null,
        AimdConcurrencyGovernor? aimdGovernor = null,
        WorktreeMutationLeaseAdapter? leaseAdapter = null,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(specialists);
        ArgumentNullException.ThrowIfNull(flashRouter);
        ArgumentNullException.ThrowIfNull(leaseManager);
        ArgumentNullException.ThrowIfNull(runner);

        _specialists = specialists;
        _flashRouter = flashRouter;
        _options = options ?? new FanOutDispatcherOptions();
        _contextBudget = new ContextScopingBudget(_options.FieldContextLimitBytes, _options.TotalContextLimitBytes);
        _leaseAdapter = leaseAdapter;
        _time = timeProvider ?? TimeProvider.System;
        _branchExecutor = new FanOutBranchExecutor(
            specialists,
            leaseManager,
            runner,
            _options,
            turnSemaphore,
            aimdGovernor,
            _time);
    }

    public FanOutDispatcherOptions Options => _options;

    public async Task<NoeResult<FanOutBatchStatus>> DispatchAsync(FanOutRequest request, CancellationToken ct)
    {
        var result = await DispatchCoreAsync(
                request, executionOptions: null, parentSemaphoreLease: null, parentPermitLease: null, ct)
            .ConfigureAwait(false);
        return result.IsSuccess
            ? NoeResult<FanOutBatchStatus>.Success(result.Value.Status)
            : NoeResult<FanOutBatchStatus>.Failure(result.Error);
    }

    /// <summary>
    /// Dispatches a <c>fan_out</c> batch with rich execution options and returns the full
    /// <see cref="FanOutBatchSnapshot"/> including tokens, cost, priming state, and batch status.
    /// When <paramref name="parentSemaphoreLease"/> or <paramref name="parentPermitLease"/> is provided,
    /// the parent permits are immediately released while children execute and re-acquired before returning
    /// (preventing nested-semaphore deadlocks across 20–96 parallel agents).
    /// </summary>
    public Task<NoeResult<FanOutBatchSnapshot>> DispatchDetailedAsync(
        FanOutRequest request,
        FanOutExecutionOptions? executionOptions = null,
        SemaphoreLease? parentSemaphoreLease = null,
        PermitLease? parentPermitLease = null,
        CancellationToken ct = default) =>
        DispatchCoreAsync(request, executionOptions, parentSemaphoreLease, parentPermitLease, ct);

    public Task<FanOutBatchStatus?> GetBatchStatusAsync(RequestId requestId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return Task.FromResult(_batches.TryGetValue(requestId, out var state) ? state.BuildSnapshot().Status : null);
    }

    public FanOutBatchSnapshot? GetBatchSnapshot(RequestId requestId) =>
        _batches.TryGetValue(requestId, out var state) ? state.BuildSnapshot() : null;

    public Task<NoeResult<bool>> CancelBatchAsync(RequestId requestId, string reason, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (!_batches.TryGetValue(requestId, out var state))
            return Task.FromResult(NoeResult<bool>.Failure(NoeErrorCode.NotFound, $"Batch '{requestId.Value}' was not found."));

        state.Cancel(reason);
        return Task.FromResult(NoeResult<bool>.Success(true));
    }

    private async Task<NoeResult<FanOutBatchSnapshot>> DispatchCoreAsync(
        FanOutRequest request,
        FanOutExecutionOptions? executionOptions,
        SemaphoreLease? parentSemaphoreLease,
        PermitLease? parentPermitLease,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        var exec = executionOptions ?? new FanOutExecutionOptions();

        // Validate depth, branch count, and causation depth breakers upfront.
        var childDepth = exec.CurrentDepth + 1;
        var effectiveMaxDepth = Math.Min(_options.MaxDepth, request.MaxDepth);
        if (childDepth > effectiveMaxDepth)
        {
            return NoeResult<FanOutBatchSnapshot>.Failure(
                NoeErrorCode.PolicyDenied,
                $"fan_out depth {childDepth} exceeds maxDepth {effectiveMaxDepth}.");
        }

        if (request.Branches.Count > _options.MaxBranchesPerFanOut)
        {
            return NoeResult<FanOutBatchSnapshot>.Failure(
                NoeErrorCode.BudgetExceeded,
                $"fan_out branch count {request.Branches.Count} exceeds maxBranchesPerFanOut {_options.MaxBranchesPerFanOut}.");
        }

        if (request.CausationDepth > _options.MaxCausationDepth)
        {
            return NoeResult<FanOutBatchSnapshot>.Failure(
                NoeErrorCode.PolicyDenied,
                $"fan_out causationDepth {request.CausationDepth} exceeds maxCausationDepth {_options.MaxCausationDepth}.");
        }

        var maxCostUsd = exec.MaxTotalCostUsd ?? _options.MaxTotalCostUsd;
        if (maxCostUsd < 0)
        {
            return NoeResult<FanOutBatchSnapshot>.Failure(
                NoeErrorCode.ValidationFailed,
                "maxTotalCostUsd cannot be negative.");
        }

        if (request.Branches.Count == 0)
        {
            return NoeResult<FanOutBatchSnapshot>.Failure(
                NoeErrorCode.ValidationFailed,
                "fan_out request must contain at least one branch.");
        }

        var seenBranchKeys = new HashSet<string>(request.Branches.Count, StringComparer.Ordinal);
        foreach (var branch in request.Branches)
        {
            if (!seenBranchKeys.Add(branch.BranchKey))
            {
                return NoeResult<FanOutBatchSnapshot>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"fan_out request contains duplicate branchKey '{branch.BranchKey}'.");
            }
        }

        // Validate and register batch state BEFORE releasing parent permits so invalid inputs,
        // duplicate request IDs, or disposed cancellation tokens can never leak parent permits.
        using var batchCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var batch = new FanOutBatchState(request, exec, maxCostUsd, batchCts, _time);
        if (!_batches.TryAdd(request.RequestId, batch))
        {
            return NoeResult<FanOutBatchSnapshot>.Failure(
                NoeErrorCode.IdempotencyConflict,
                $"fan_out batch '{request.RequestId.Value}' already exists.");
        }

        // Release parent permits immediately while awaiting children to prevent nested-semaphore deadlocks.
        parentSemaphoreLease?.ReleaseWhileWaitingForChildren();
        parentPermitLease?.ReleaseWhileWaitingForChildren();

        try
        {
            var scopedContext = _contextBudget.Scope(exec.ContextReads ?? []);
            var branchPlans = BuildBranchPlans(request, exec);

            // Check adaptive DeepSeek prefix priming across the batch.
            var firstPlan = branchPlans[0];
            var priming = firstPlan.Routing.Priming;
            if (priming.Prime && priming.LaunchSiblingsAfterWarmUpCompletes && branchPlans.Length > 1)
            {
                batch.SetPriming(triggered: true, priming.Reason);
                batch.NotifyProgress();

                // Execute the 1 warm-up sibling first before dispatching the remaining siblings.
                var warmUpPlan = branchPlans[0];
                var warmUpOutcome = await _branchExecutor.ExecuteBranchAsync(
                    batch,
                    warmUpPlan,
                    scopedContext,
                    childDepth,
                    isWarmUp: true,
                    batchCts.Token).ConfigureAwait(false);

                var remainingCount = branchPlans.Length - 1;
                var siblingResults = new List<BranchRunResult?>(remainingCount);

                // If fail-fast or budget exceeded during warm-up, cancel siblings.
                if (FanOutBranchExecutor.ShouldShortCircuit(batch, request, exec))
                {
                    batch.CancelRemaining(branchPlans.AsSpan(1));
                }
                else
                {
                    var tasks = new Task<FanOutBranchExecutionRecord>[remainingCount];
                    for (var i = 0; i < remainingCount; i++)
                    {
                        tasks[i] = _branchExecutor.ExecuteBranchAsync(
                            batch,
                            branchPlans[i + 1],
                            scopedContext,
                            childDepth,
                            isWarmUp: false,
                            batchCts.Token);
                    }

                    var completed = await Task.WhenAll(tasks).ConfigureAwait(false);
                    for (var i = 0; i < completed.Length; i++)
                        siblingResults.Add(completed[i].Result);
                }

                RecordPrimingObservation(firstPlan.Routing, exec.FrozenPrefixHash, warmUpOutcome.Result, siblingResults);
            }
            else
            {
                batch.SetPriming(triggered: false, priming.Reason);
                batch.NotifyProgress();

                var tasks = new Task<FanOutBranchExecutionRecord>[branchPlans.Length];
                for (var i = 0; i < branchPlans.Length; i++)
                {
                    tasks[i] = _branchExecutor.ExecuteBranchAsync(
                        batch,
                        branchPlans[i],
                        scopedContext,
                        childDepth,
                        isWarmUp: false,
                        batchCts.Token);
                }

                var completed = await Task.WhenAll(tasks).ConfigureAwait(false);

                if (!string.IsNullOrWhiteSpace(exec.FrozenPrefixHash) && firstPlan.Routing.Model.IsDeepSeek)
                {
                    RecordPrimingObservation(
                        firstPlan.Routing,
                        exec.FrozenPrefixHash,
                        primerResult: null,
                        completed.Select(static c => c.Result));
                }
            }

            var finalSnapshot = batch.FinalizeAndBuildSnapshot();
            batch.NotifyProgress(finalSnapshot);

            if (finalSnapshot.BudgetExceeded)
            {
                return NoeResult<FanOutBatchSnapshot>.Failure(
                    NoeErrorCode.BudgetExceeded,
                    $"fan_out batch '{request.RequestId.Value}' exceeded maxTotalCostUsd {maxCostUsd:0.######} (spent {finalSnapshot.CostUsd:0.######}).");
            }

            return NoeResult<FanOutBatchSnapshot>.Success(finalSnapshot);
        }
        finally
        {
            batch.FinalizeIfPending();
            batch.DetachOnProgress();
            PruneCompletedBatches(_time.GetUtcNow());
            await ReacquireParentPermitsAsync(parentSemaphoreLease, parentPermitLease, ct)
                .ConfigureAwait(false);
        }
    }

    private FanOutBranchPlan[] BuildBranchPlans(FanOutRequest request, FanOutExecutionOptions exec)
    {
        var count = request.Branches.Count;
        var plans = new FanOutBranchPlan[count];
        for (var i = 0; i < count; i++)
        {
            var branch = request.Branches[i];
            var specialist = ResolveSpecialistContract(branch);
            var canEditRepo = specialist.RequiresWorktreeLease || branch.WritePaths.Count > 0;
            var worktreeId = ResolveBranchWorktreeId(request, exec, branch, canEditRepo);
            var canonicalPath = ResolveCanonicalWorktreePath(worktreeId);
            var childThreadId = new ThreadId($"{request.ParentThreadId.Value}:{branch.BranchKey}");
            var routing = _flashRouter.Route(new RoutingRequest
            {
                Role = RoleMapping.ToProviderRole(branch.Role),
                Profile = branch.ProfileRef,
                FanOutSiblings = count,
                FrozenPrefixHash = exec.FrozenPrefixHash,
                WorkspaceId = exec.WorkspaceId,
                OwnerUserId = exec.OwnerUserId,
            });

            plans[i] = new FanOutBranchPlan(i, branch, specialist, canEditRepo, worktreeId, canonicalPath, childThreadId, routing);
        }

        return plans;
    }

    private SpecialistContract ResolveSpecialistContract(FanOutBranchSpec branch)
    {
        var key = RoleMapping.DefaultSpecialistKey(branch.Role);
        var byKey = _specialists.GetSpecialist(key);
        if (byKey is not null)
            return byKey;

        var byRole = _specialists.GetByRole(branch.Role);
        if (byRole.Count > 0)
            return byRole[0];

        return new SpecialistContract(
            specialistKey: key,
            role: branch.Role,
            profileRef: branch.ProfileRef,
            escalationProfileRef: null,
            allowedTools: ["read_file"],
            allowedWritePaths: branch.WritePaths,
            requiresWorktreeLease: branch.Role == ContractRole.Coding || branch.WritePaths.Count > 0,
            outputPorts: ["pass", "fail", "blocked"],
            maxReturns: Math.Max(1, branch.MaxReturns));
    }

    private static string ResolveBranchWorktreeId(
        FanOutRequest request,
        FanOutExecutionOptions exec,
        FanOutBranchSpec branch,
        bool canEditRepo)
    {
        if (exec.BranchWorktrees is not null && exec.BranchWorktrees.TryGetValue(branch.BranchKey, out var explicitWt))
            return explicitWt;

        if (!string.IsNullOrWhiteSpace(exec.DefaultWorktreeId))
            return exec.DefaultWorktreeId;

        if (canEditRepo && branch.Isolation == FanOutIsolation.Fresh)
            return $"wt:{request.WorkItemId.Value}:{branch.BranchKey}";

        return $"wt:{request.WorkItemId.Value}:shared";
    }

    private string ResolveCanonicalWorktreePath(string worktreeId)
    {
        if (_leaseAdapter is not null)
            return _leaseAdapter.ResolveWorktreePath(worktreeId);

        if (Path.IsPathFullyQualified(worktreeId))
            return WorktreePath.Canonicalize(worktreeId);

        var safeSegment = Convert.ToHexStringLower(System.Text.Encoding.UTF8.GetBytes(worktreeId));
        return WorktreePath.Canonicalize(Path.Combine(Path.GetTempPath(), "noe-worktree-leases", safeSegment));
    }

    private void RecordPrimingObservation(
        RoutingDecision routing,
        string? prefixHash,
        BranchRunResult? primerResult,
        IEnumerable<BranchRunResult?> siblingResults)
    {
        if (string.IsNullOrWhiteSpace(prefixHash) || !routing.Model.IsDeepSeek)
            return;

        long siblingHit = 0;
        long siblingMiss = 0;
        foreach (var r in siblingResults)
        {
            if (r is null) continue;
            siblingHit += Math.Max(0, r.CacheHitTokens);
            siblingMiss += Math.Max(0, r.CacheMissTokens);
        }

        _flashRouter.Primer.Record(
            new PrefixKey(routing.Wire.Endpoint, prefixHash),
            new FanOutCacheObservation
            {
                Primed = primerResult is not null,
                PrimerCacheHitTokens = Math.Max(0, primerResult?.CacheHitTokens ?? 0),
                PrimerCacheMissTokens = Math.Max(0, primerResult?.CacheMissTokens ?? 0),
                PrimerOutputTokens = Math.Max(0, primerResult?.OutputTokens ?? 0),
                SiblingCacheHitTokens = siblingHit,
                SiblingCacheMissTokens = siblingMiss,
            });
    }

    private static async Task ReacquireParentPermitsAsync(
        SemaphoreLease? parentSemaphoreLease,
        PermitLease? parentPermitLease,
        CancellationToken ct)
    {
        // Use the same order as child acquisition. Never hold a provider permit while waiting for a turn.
        if (parentSemaphoreLease is { IsDisposed: false })
            await parentSemaphoreLease.ReacquireAfterChildrenAsync(ct).ConfigureAwait(false);

        try
        {
            if (parentPermitLease is { IsDisposed: false })
                await parentPermitLease.ReacquireAfterChildrenAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            parentSemaphoreLease?.ReleaseWhileWaitingForChildren();
            throw;
        }
    }

    private void PruneCompletedBatches(DateTimeOffset nowUtc)
    {
        var retention = _options.CompletedBatchRetention;
        var maxRetained = Math.Max(0, _options.MaxRetainedCompletedBatches);

        List<(RequestId Id, DateTimeOffset CompletedAt)>? surviving = null;
        foreach (var (id, state) in _batches)
        {
            if (state.CompletedAtUtc is not { } completedAt)
                continue;

            if (retention > TimeSpan.Zero && nowUtc - completedAt >= retention)
            {
                _batches.TryRemove(id, out _);
                continue;
            }

            if (maxRetained == 0)
            {
                _batches.TryRemove(id, out _);
                continue;
            }

            surviving ??= [];
            surviving.Add((id, completedAt));
        }

        if (surviving is null || surviving.Count <= maxRetained)
            return;

        surviving.Sort(static (a, b) => a.CompletedAt.CompareTo(b.CompletedAt));
        var toRemove = surviving.Count - maxRetained;
        for (var i = 0; i < toRemove; i++)
        {
            _batches.TryRemove(surviving[i].Id, out _);
        }
    }
}
