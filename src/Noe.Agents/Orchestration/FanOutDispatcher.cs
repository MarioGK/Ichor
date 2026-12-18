using System.Collections.Concurrent;
using System.Collections.Immutable;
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
    private readonly WorktreeMutationLeaseManager _leaseManager;
    private readonly IBranchRunner _runner;
    private readonly FanOutDispatcherOptions _options;
    private readonly ContextScopingBudget _contextBudget;
    private readonly ForegroundReservedSemaphore? _turnSemaphore;
    private readonly AimdConcurrencyGovernor? _aimdGovernor;
    private readonly WorktreeMutationLeaseAdapter? _leaseAdapter;
    private readonly TimeProvider _time;
    private readonly ConcurrentDictionary<RequestId, BatchState> _batches = new();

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
        _leaseManager = leaseManager;
        _runner = runner;
        _options = options ?? new FanOutDispatcherOptions();
        _contextBudget = new ContextScopingBudget(_options.FieldContextLimitBytes, _options.TotalContextLimitBytes);
        _turnSemaphore = turnSemaphore;
        _aimdGovernor = aimdGovernor;
        _leaseAdapter = leaseAdapter;
        _time = timeProvider ?? TimeProvider.System;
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

        var seenBranchKeys = new HashSet<string>(StringComparer.Ordinal);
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
        PruneCompletedBatches(_time.GetUtcNow());

        using var batchCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var batch = new BatchState(request, exec, maxCostUsd, batchCts, _time);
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
            if (priming.Prime && priming.LaunchSiblingsAfterWarmUpCompletes && branchPlans.Count > 1)
            {
                batch.SetPriming(triggered: true, priming.Reason);
                batch.NotifyProgress();

                // Execute the 1 warm-up sibling first before dispatching the remaining siblings.
                var warmUpPlan = branchPlans[0];
                var warmUpOutcome = await ExecuteBranchAsync(
                    batch,
                    warmUpPlan,
                    scopedContext,
                    childDepth,
                    isWarmUp: true,
                    batchCts.Token).ConfigureAwait(false);

                var remaining = branchPlans.Skip(1).ToArray();
                var siblingOutcomes = new List<BranchRunResult?> { warmUpOutcome.Result };

                // If fail-fast or budget exceeded during warm-up, cancel siblings.
                if (ShouldShortCircuit(batch, request, exec))
                {
                    batch.CancelRemaining(remaining.Select(p => p.Branch.BranchKey));
                }
                else
                {
                    var tasks = remaining
                        .Select(plan => ExecuteBranchAsync(batch, plan, scopedContext, childDepth, isWarmUp: false, batchCts.Token))
                        .ToArray();
                    var completed = await Task.WhenAll(tasks).ConfigureAwait(false);
                    siblingOutcomes.AddRange(completed.Select(c => c.Result));
                }

                RecordPrimingObservation(firstPlan.Routing, exec.FrozenPrefixHash, warmUpOutcome.Result, siblingOutcomes.Skip(1));
            }
            else
            {
                batch.SetPriming(triggered: false, priming.Reason);
                batch.NotifyProgress();

                var tasks = branchPlans
                    .Select(plan => ExecuteBranchAsync(batch, plan, scopedContext, childDepth, isWarmUp: false, batchCts.Token))
                    .ToArray();
                var completed = await Task.WhenAll(tasks).ConfigureAwait(false);

                if (!string.IsNullOrWhiteSpace(exec.FrozenPrefixHash) && firstPlan.Routing.Model.IsDeepSeek)
                {
                    RecordPrimingObservation(
                        firstPlan.Routing,
                        exec.FrozenPrefixHash,
                        primerResult: null,
                        completed.Select(c => c.Result));
                }
            }

            var finalSnapshot = batch.FinalizeAndBuildSnapshot();
            batch.NotifyProgress(finalSnapshot);
            batch.DetachOnProgress();
            PruneCompletedBatches(_time.GetUtcNow());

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

    private List<BranchPlan> BuildBranchPlans(FanOutRequest request, FanOutExecutionOptions exec)
    {
        var plans = new List<BranchPlan>(request.Branches.Count);
        foreach (var branch in request.Branches)
        {
            var specialist = ResolveSpecialistContract(branch);
            var canEditRepo = specialist.RequiresWorktreeLease || branch.WritePaths.Count > 0;
            var worktreeId = ResolveBranchWorktreeId(request, exec, branch, canEditRepo);
            var canonicalPath = ResolveCanonicalWorktreePath(worktreeId);
            var childThreadId = new ThreadId($"{request.ParentThreadId.Value}:{branch.BranchKey}");
            var routing = _flashRouter.Route(new RoutingRequest
            {
                Role = RoleMapping.ToProviderRole(branch.Role),
                Profile = branch.ProfileRef,
                FanOutSiblings = request.Branches.Count,
                FrozenPrefixHash = exec.FrozenPrefixHash,
                WorkspaceId = exec.WorkspaceId,
                OwnerUserId = exec.OwnerUserId,
            });

            plans.Add(new BranchPlan(branch, specialist, canEditRepo, worktreeId, canonicalPath, childThreadId, routing));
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

    private async Task<BranchExecutionRecord> ExecuteBranchAsync(
        BatchState batch,
        BranchPlan plan,
        ScopedContext scopedContext,
        int depth,
        bool isWarmUp,
        CancellationToken batchCt)
    {
        var branchKey = plan.Branch.BranchKey;
        if (batchCt.IsCancellationRequested || batch.IsShortCircuited)
        {
            batch.MarkCancelled(branchKey, plan.ChildThreadId, "Cancelled before start.");
            batch.NotifyProgress();
            return new BranchExecutionRecord(null);
        }

        SemaphoreLease? semLease = null;
        PermitLease? aimdLease = null;
        WorktreeMutationLease? wtLease = null;
        using var expiry = new CancellationTokenSource(Timeout.InfiniteTimeSpan, _time);
        using var branch = CancellationTokenSource.CreateLinkedTokenSource(batchCt, expiry.Token);
        var renewal = Task.CompletedTask;

        try
        {
            // Acquire concurrency permits (turn semaphore + AIMD provider governor).
            if (_turnSemaphore is not null)
            {
                semLease = await _turnSemaphore.AcquireAsync(TurnPriority.Background, batchCt).ConfigureAwait(false);
            }

            if (_aimdGovernor is not null)
            {
                try
                {
                    aimdLease = await _aimdGovernor.AcquireAsync(plan.Routing.Wire.Endpoint, batchCt).ConfigureAwait(false);
                }
                catch
                {
                    semLease?.Dispose();
                    semLease = null;
                    throw;
                }
            }

            // Acquire worktree lease: exclusive Write for canEditRepo, shared Read for read-only branches.
            var leaseMode = plan.CanEditRepo ? LeaseMode.Write : LeaseMode.Read;
            var leaseRequest = new WorktreeLeaseRequest(
                WorktreePath: plan.CanonicalWorktreePath,
                ThreadId: plan.ChildThreadId,
                OwnerEpoch: batch.Request.ParentOwnerEpoch.Value,
                Reason: $"fan_out:{batch.Request.RequestId.Value}:{branchKey}")
            {
                Mode = leaseMode,
                Ttl = _options.DefaultLeaseTtl,
            };

            wtLease = await _leaseManager.AcquireAsync(
                leaseRequest,
                _options.WorktreeLeaseWaitTimeout,
                batchCt).ConfigureAwait(false);

            // Re-check cancellation/budget after waiting on lease.
            if (batchCt.IsCancellationRequested || batch.IsShortCircuited)
            {
                batch.MarkCancelled(branchKey, plan.ChildThreadId, "Cancelled while awaiting lease.");
                batch.NotifyProgress();
                return new BranchExecutionRecord(null);
            }

            if (_options.DefaultBranchTimeout is { } timeout)
                branch.CancelAfter(timeout);
            var runToken = branch.Token;
            renewal = RenewBranchLeaseAsync(wtLease, expiry, branch);

            batch.MarkRunning(branchKey, plan.ChildThreadId);
            batch.NotifyProgress();

            BranchRunResult? lastResult = null;
            string? retryHint = null;
            var maxAttempts = 1 + Math.Max(0, _options.MaxMalformedPortRetries);
            var allowedOutputs = ResolveAllowedOutputs(plan.Branch.Role, plan.Specialist);
            var totalCost = 0m;
            long totalIn = 0, totalOut = 0, totalCacheHit = 0, totalCacheMiss = 0;

            for (var attempt = 1; attempt <= maxAttempts; attempt++)
            {
                var prompt = retryHint is null
                    ? plan.Branch.Prompt
                    : $"{plan.Branch.Prompt}\n\n[Format correction required: {retryHint}]";

                // Each attempt can mutate the worktree. Fence it against expiry and takeover.
                runToken.ThrowIfCancellationRequested();
                wtLease = await _leaseManager.RequireValidLeaseAsync(
                    wtLease, plan.CanonicalWorktreePath, leaseMode, runToken).ConfigureAwait(false);
                var context = new BranchRunContext(
                    RequestId: batch.Request.RequestId,
                    WorkItemId: batch.Request.WorkItemId,
                    ProjectId: batch.Request.ProjectId,
                    Branch: plan.Branch,
                    ThreadId: plan.ChildThreadId,
                    WorktreeId: plan.WorktreeId,
                    Lease: wtLease,
                    RoutingDecision: plan.Routing,
                    ScopedContext: scopedContext,
                    Prompt: prompt,
                    IsWarmUp: isWarmUp,
                    Depth: depth,
                    CausationDepth: batch.Request.CausationDepth,
                    OwnerEpoch: batch.Request.ParentOwnerEpoch,
                    Attempt: attempt,
                    RetryHint: retryHint)
                {
                    LeaseManager = _leaseManager
                };

                lastResult = await _runner.RunAsync(context, runToken).ConfigureAwait(false);
                if (lastResult is null)
                {
                    runToken.ThrowIfCancellationRequested();
                    break;
                }

                totalCost += lastResult.CostUsd;
                totalIn += lastResult.InputTokens;
                totalOut += lastResult.OutputTokens;
                totalCacheHit += lastResult.CacheHitTokens;
                totalCacheMiss += lastResult.CacheMissTokens;

                batch.AddUsage(
                    lastResult.InputTokens,
                    lastResult.OutputTokens,
                    lastResult.CacheHitTokens,
                    lastResult.CacheMissTokens,
                    lastResult.CostUsd);

                // A cancelled attempt can still return billable usage and exceed the cap.
                if (batch.CheckAndTripBudget())
                {
                    batch.Cancel($"maxTotalCostUsd exceeded ({batch.TotalCostUsd:0.######} > {batch.MaxTotalCostUsd:0.######}).");
                }
                runToken.ThrowIfCancellationRequested();

                if (!lastResult.Succeeded || !string.IsNullOrWhiteSpace(lastResult.ErrorMessage))
                {
                    break;
                }

                // Parse structured output port when OutputText is supplied without an explicit OutputPort.
                if (lastResult.OutputPort is null && !string.IsNullOrEmpty(lastResult.OutputText))
                {
                    var parsed = StructuredPortParser.Parse(
                        lastResult.OutputText,
                        plan.Specialist.OutputPorts,
                        allowedOutputs);

                    if (parsed.Outcome == PortOutcome.MalformedPort && attempt < maxAttempts)
                    {
                        retryHint = parsed.Hint;
                        continue;
                    }

                    lastResult = lastResult with
                    {
                        OutputPort = parsed.Outcome switch
                        {
                            PortOutcome.Port => parsed.Port,
                            PortOutcome.AskingHuman => "needs_input",
                            _ => "malformed_port",
                        },
                        FaultKind = lastResult.FaultKind ?? MapFault(parsed.Fault),
                        Summary = lastResult.Summary ?? (parsed.Outcome == PortOutcome.MalformedPort ? parsed.Hint : parsed.Prose),
                    };
                }

                break;
            }

            if (lastResult is null)
            {
                batch.MarkFailed(branchKey, plan.ChildThreadId, null, FaultKind.Environment, "Branch returned no result.");
                aimdLease?.ReportOutcome(new AimdSignal(AimdSignalKind.ServerOverloaded));
                CheckShortCircuit(batch);
                batch.NotifyProgress();
                return new BranchExecutionRecord(null);
            }

            var aggregated = lastResult with
            {
                InputTokens = totalIn,
                OutputTokens = totalOut,
                CacheHitTokens = totalCacheHit,
                CacheMissTokens = totalCacheMiss,
                CostUsd = totalCost,
            };

            await _leaseManager.RequireValidLeaseAsync(
                wtLease, plan.CanonicalWorktreePath, leaseMode, runToken).ConfigureAwait(false);
            runToken.ThrowIfCancellationRequested();
            var validPort = plan.Branch.Role is not (ContractRole.Qa or ContractRole.Review)
                || (aggregated.OutputPort is { } port && plan.Specialist.OutputPorts.Contains(port, StringComparer.Ordinal));
            if (aggregated.Succeeded && string.IsNullOrWhiteSpace(aggregated.ErrorMessage) && validPort
                && (aggregated.OutputPort != "pass" || aggregated.FaultKind is null))
            {
                aimdLease?.ReportSuccess();
                batch.MarkCompleted(
                    branchKey,
                    plan.ChildThreadId,
                    aggregated.RunId,
                    aggregated.OutputPort,
                    aggregated.HeadSha,
                    aggregated.FaultKind,
                    aggregated.Summary);

                // First completion mode cancels remaining siblings immediately.
                if (batch.Request.CompletionMode == FanOutCompletionMode.First)
                {
                    batch.Cancel($"First-completion branch '{branchKey}' succeeded.");
                }
            }
            else
            {
                batch.MarkFailed(
                    branchKey,
                    plan.ChildThreadId,
                    aggregated.RunId,
                    aggregated.FaultKind ?? FaultKind.Work,
                    aggregated.ErrorMessage ?? aggregated.Summary);
                CheckShortCircuit(batch);
            }

            batch.NotifyProgress();
            return new BranchExecutionRecord(aggregated);
        }
        catch (OperationCanceledException)
        {
            batch.MarkCancelled(branchKey, plan.ChildThreadId, "Branch was cancelled.");
            batch.NotifyProgress();
            return new BranchExecutionRecord(null);
        }
        catch (Exception ex)
        {
            batch.MarkFailed(branchKey, plan.ChildThreadId, null, FaultKind.Environment, ex.Message);
            CheckShortCircuit(batch);
            batch.NotifyProgress();
            return new BranchExecutionRecord(null);
        }
        finally
        {
            try
            {
                await branch.CancelAsync().ConfigureAwait(false);
                await renewal.ConfigureAwait(false);
            }
            finally
            {
                aimdLease?.Dispose();
                semLease?.Dispose();
                if (wtLease is not null)
                    await _leaseManager.ReleaseAsync(wtLease, CancellationToken.None).ConfigureAwait(false);
            }
        }
    }

    private async Task RenewBranchLeaseAsync(
        WorktreeMutationLease lease, CancellationTokenSource expiry, CancellationTokenSource branch)
    {
        try
        {
            while (!branch.IsCancellationRequested)
            {
                // A separate deadline also fences a renewal whose storage call stalls.
                var remaining = lease.ExpiresAt - _time.GetUtcNow();
                if (remaining <= TimeSpan.Zero)
                {
                    await branch.CancelAsync().ConfigureAwait(false);
                    return;
                }
                expiry.CancelAfter(remaining);
                var delay = TimeSpan.FromTicks(Math.Max(TimeSpan.TicksPerMillisecond, remaining.Ticks / 3));
                await Task.Delay(delay, _time, branch.Token).ConfigureAwait(false);
                lease = await _leaseManager.RenewAsync(lease, lease.OwnerEpoch,
                    cancellationToken: branch.Token).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) when (branch.IsCancellationRequested)
        {
            // The branch ended or its deadline elapsed.
        }
        catch (Exception)
        {
            // A revoked lease or a failed renewal must stop the runner immediately.
            await branch.CancelAsync().ConfigureAwait(false);
        }
    }

    private void CheckShortCircuit(BatchState batch)
    {
        if (ShouldShortCircuit(batch, batch.Request, batch.ExecutionOptions))
        {
            batch.Cancel("FailFast triggered after branch failure.");
        }
    }

    private static bool ShouldShortCircuit(BatchState batch, FanOutRequest request, FanOutExecutionOptions exec)
    {
        if (batch.BudgetExceeded)
            return true;

        if (!exec.FailFast || exec.BestEffort)
            return false;

        var failed = batch.FailedCount;
        if (failed == 0)
            return false;

        return request.CompletionMode switch
        {
            FanOutCompletionMode.All => true,
            FanOutCompletionMode.Quorum => (request.Branches.Count - failed) < (request.QuorumCount ?? request.Branches.Count),
            FanOutCompletionMode.First => (request.Branches.Count - failed) == 0,
            _ => true,
        };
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

    private IReadOnlyCollection<string> ResolveAllowedOutputs(ContractRole role, SpecialistContract specialist)
    {
        var preset = _specialists is SpecialistRegistryService registryService
            ? registryService.GetPreset(specialist.SpecialistKey)
            : null;
        if (preset is not null && preset.Outputs.Count > 0)
            return preset.Outputs;

        return role switch
        {
            ContractRole.Pm => ["plan", "questions", "slices"],
            ContractRole.Coding => ["changedFiles", "testsRun"],
            ContractRole.Qa => ["findings", "proposedTests"],
            ContractRole.Review => ["findings"],
            _ => [],
        };
    }

    private static FaultKind? MapFault(BackEdgeFault? fault) => fault switch
    {
        BackEdgeFault.Work => FaultKind.Work,
        BackEdgeFault.Check => FaultKind.Check,
        BackEdgeFault.Environment => FaultKind.Environment,
        null => null,
        _ => null,
    };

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

    private sealed record BranchPlan(
        FanOutBranchSpec Branch,
        SpecialistContract Specialist,
        bool CanEditRepo,
        string WorktreeId,
        string CanonicalWorktreePath,
        ThreadId ChildThreadId,
        RoutingDecision Routing);

    private sealed record BranchExecutionRecord(BranchRunResult? Result);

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

    private sealed class BatchState
    {
        private readonly Lock _gate = new();
        private readonly CancellationTokenSource _cts;
        private readonly TimeProvider _time;
        private readonly Dictionary<string, FanOutBranchOutcome> _outcomes;
        private Action<FanOutBatchSnapshot>? _onProgress;
        private long _inputTokens;
        private long _outputTokens;
        private long _cacheHitTokens;
        private long _cacheMissTokens;
        private decimal _costUsd;
        private bool _primingTriggered;
        private string? _primingReason;
        private bool _budgetExceeded;
        private bool _shortCircuited;
        private bool _isComplete;
        private DateTimeOffset? _completedAtUtc;

        public BatchState(
            FanOutRequest request,
            FanOutExecutionOptions executionOptions,
            decimal maxTotalCostUsd,
            CancellationTokenSource cts,
            TimeProvider time)
        {
            Request = request;
            _onProgress = executionOptions.OnProgress;
            ExecutionOptions = executionOptions with { OnProgress = null };
            MaxTotalCostUsd = maxTotalCostUsd;
            _cts = cts;
            _time = time;
            _outcomes = request.Branches.ToDictionary(
                b => b.BranchKey,
                b => new FanOutBranchOutcome(
                    b.BranchKey,
                    new ThreadId($"{request.ParentThreadId.Value}:{b.BranchKey}"),
                    null,
                    FanOutBranchStatus.Pending,
                    null,
                    null,
                    null,
                    null),
                StringComparer.Ordinal);
        }

        public FanOutRequest Request { get; }
        public FanOutExecutionOptions ExecutionOptions { get; }
        public decimal MaxTotalCostUsd { get; }

        public bool IsShortCircuited { get { lock (_gate) return _shortCircuited; } }
        public bool BudgetExceeded { get { lock (_gate) return _budgetExceeded; } }
        public decimal TotalCostUsd { get { lock (_gate) return _costUsd; } }
        public int FailedCount { get { lock (_gate) return _outcomes.Values.Count(o => o.Status == FanOutBranchStatus.Failed); } }
        public DateTimeOffset? CompletedAtUtc { get { lock (_gate) return _completedAtUtc; } }

        public void SetPriming(bool triggered, string? reason)
        {
            lock (_gate)
            {
                _primingTriggered = triggered;
                _primingReason = reason;
            }
        }

        public void MarkRunning(string branchKey, ThreadId threadId)
        {
            lock (_gate)
            {
                _outcomes[branchKey] = _outcomes[branchKey] with
                {
                    ThreadId = threadId,
                    Status = FanOutBranchStatus.Running,
                };
            }
        }

        public void MarkCompleted(
            string branchKey,
            ThreadId threadId,
            RunId? runId,
            string? outputPort,
            GitRevision? headSha,
            FaultKind? faultKind,
            string? summary)
        {
            lock (_gate)
            {
                _outcomes[branchKey] = new FanOutBranchOutcome(
                    branchKey, threadId, runId, FanOutBranchStatus.Completed, outputPort, headSha, faultKind, summary);
            }
        }

        public void MarkFailed(
            string branchKey,
            ThreadId threadId,
            RunId? runId,
            FaultKind? faultKind,
            string? summary)
        {
            lock (_gate)
            {
                _outcomes[branchKey] = new FanOutBranchOutcome(
                    branchKey, threadId, runId, FanOutBranchStatus.Failed, null, null, faultKind, summary);
            }
        }

        public void MarkCancelled(string branchKey, ThreadId threadId, string? summary)
        {
            lock (_gate)
            {
                if (_outcomes[branchKey].Status is FanOutBranchStatus.Completed or FanOutBranchStatus.Failed)
                    return;

                _outcomes[branchKey] = new FanOutBranchOutcome(
                    branchKey, threadId, null, FanOutBranchStatus.Cancelled, null, null, null, summary);
            }
        }

        public void CancelRemaining(IEnumerable<string> branchKeys)
        {
            lock (_gate)
            {
                foreach (var key in branchKeys)
                {
                    if (_outcomes.TryGetValue(key, out var existing) &&
                        existing.Status is FanOutBranchStatus.Pending or FanOutBranchStatus.Running)
                    {
                        _outcomes[key] = existing with { Status = FanOutBranchStatus.Cancelled, Summary = "Cancelled." };
                    }
                }
            }
        }

        public void AddUsage(long inputTokens, long outputTokens, long cacheHitTokens, long cacheMissTokens, decimal costUsd)
        {
            lock (_gate)
            {
                _inputTokens += Math.Max(0, inputTokens);
                _outputTokens += Math.Max(0, outputTokens);
                _cacheHitTokens += Math.Max(0, cacheHitTokens);
                _cacheMissTokens += Math.Max(0, cacheMissTokens);
                _costUsd += Math.Max(0m, costUsd);
            }
        }

        public bool CheckAndTripBudget()
        {
            lock (_gate)
            {
                if (_costUsd > MaxTotalCostUsd)
                {
                    _budgetExceeded = true;
                    _shortCircuited = true;
                    return true;
                }

                return false;
            }
        }

        public void Cancel(string reason)
        {
            lock (_gate)
            {
                _shortCircuited = true;
                foreach (var (key, outcome) in _outcomes.ToArray())
                {
                    if (outcome.Status == FanOutBranchStatus.Pending)
                    {
                        _outcomes[key] = outcome with { Status = FanOutBranchStatus.Cancelled, Summary = reason };
                    }
                }
            }

            try
            {
                _cts.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // Batch already completed.
            }
        }

        public FanOutBatchSnapshot FinalizeAndBuildSnapshot()
        {
            lock (_gate)
            {
                _isComplete = true;
                _completedAtUtc ??= _time.GetUtcNow();
                return BuildSnapshotLocked();
            }
        }

        public void FinalizeIfPending()
        {
            lock (_gate)
            {
                if (_isComplete)
                    return;

                _isComplete = true;
                _completedAtUtc ??= _time.GetUtcNow();
            }
        }

        public void DetachOnProgress()
        {
            lock (_gate)
            {
                _onProgress = null;
            }
        }

        public FanOutBatchSnapshot BuildSnapshot()
        {
            lock (_gate)
            {
                return BuildSnapshotLocked();
            }
        }

        public void NotifyProgress(FanOutBatchSnapshot? snapshot = null)
        {
            Action<FanOutBatchSnapshot>? callback;
            FanOutBatchSnapshot? payload = snapshot;
            lock (_gate)
            {
                callback = _onProgress;
                if (callback is not null && payload is null)
                    payload = BuildSnapshotLocked();
            }

            if (callback is not null && payload is not null)
            {
                callback(payload);
            }
        }

        private FanOutBatchSnapshot BuildSnapshotLocked()
        {
            var outcomes = Request.Branches
                .Select(b => _outcomes[b.BranchKey])
                .ToImmutableArray();

            var done = outcomes.Count(o => o.Status == FanOutBranchStatus.Completed);
            var running = outcomes.Count(o => o.Status == FanOutBranchStatus.Running);
            var queued = outcomes.Count(o => o.Status == FanOutBranchStatus.Pending);
            var failed = outcomes.Count(o => o.Status == FanOutBranchStatus.Failed);
            var cancelled = outcomes.Count(o => o.Status == FanOutBranchStatus.Cancelled);

            var succeeded = !_budgetExceeded && (
                ExecutionOptions.BestEffort
                    ? (done + failed + cancelled == outcomes.Length)
                    : Request.CompletionMode switch
                    {
                        FanOutCompletionMode.All => done == outcomes.Length && failed == 0,
                        FanOutCompletionMode.Quorum => done >= (Request.QuorumCount ?? outcomes.Length),
                        FanOutCompletionMode.First => done >= 1,
                        _ => false,
                    });

            var status = new FanOutBatchStatus(
                RequestId: Request.RequestId,
                WorkItemId: Request.WorkItemId,
                CompletionMode: Request.CompletionMode,
                TotalBranches: outcomes.Length,
                CompletedBranches: done,
                FailedBranches: failed,
                IsComplete: _isComplete,
                Succeeded: succeeded,
                Branches: outcomes,
                UpdatedAtUtc: _time.GetUtcNow());

            return new FanOutBatchSnapshot(
                RequestId: Request.RequestId,
                WorkItemId: Request.WorkItemId,
                Done: done,
                Running: running,
                Queued: queued,
                Failed: failed,
                Cancelled: cancelled,
                InputTokens: _inputTokens,
                OutputTokens: _outputTokens,
                CacheHitTokens: _cacheHitTokens,
                CacheMissTokens: _cacheMissTokens,
                CostUsd: _costUsd,
                PrimingTriggered: _primingTriggered,
                PrimingReason: _primingReason,
                BudgetExceeded: _budgetExceeded,
                Status: status);
        }
    }
}
