using Noe.Abstractions.Agents;
using Noe.Agents.Presets;
using Noe.Contracts.Agents;
using Noe.Execution.Concurrency;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.Providers.Routing;
using ContractRole = Noe.Contracts.Agents.SpecialistRole;

namespace Noe.Agents.Orchestration;

internal sealed record FanOutBranchPlan(
    int BranchIndex,
    FanOutBranchSpec Branch,
    SpecialistContract Specialist,
    bool CanEditRepo,
    string WorktreeId,
    string CanonicalWorktreePath,
    ThreadId ChildThreadId,
    RoutingDecision Routing);

internal sealed record FanOutBranchExecutionRecord(BranchRunResult? Result);

/// <summary>
/// Executes individual <c>fan_out</c> branches with turn semaphore + AIMD permits, worktree lease
/// acquisition/renewal, malformed-port retry hints, and short-circuit/budget enforcement.
/// </summary>
internal sealed class FanOutBranchExecutor(
    ISpecialistRegistry specialists,
    WorktreeMutationLeaseManager leaseManager,
    IBranchRunner runner,
    FanOutDispatcherOptions options,
    ForegroundReservedSemaphore? turnSemaphore,
    AimdConcurrencyGovernor? aimdGovernor,
    TimeProvider time)
{
    public async Task<FanOutBranchExecutionRecord> ExecuteBranchAsync(
        FanOutBatchState batch,
        FanOutBranchPlan plan,
        ScopedContext scopedContext,
        int depth,
        bool isWarmUp,
        CancellationToken batchCt)
    {
        var branchIndex = plan.BranchIndex;
        var branchKey = plan.Branch.BranchKey;
        if (batchCt.IsCancellationRequested || batch.IsShortCircuited)
        {
            batch.MarkCancelled(branchIndex, branchKey, plan.ChildThreadId, "Cancelled before start.");
            batch.NotifyProgress();
            return new FanOutBranchExecutionRecord(null);
        }

        SemaphoreLease? semLease = null;
        PermitLease? aimdLease = null;
        WorktreeMutationLease? wtLease = null;
        using var expiry = new CancellationTokenSource(Timeout.InfiniteTimeSpan, time);
        using var branch = CancellationTokenSource.CreateLinkedTokenSource(batchCt, expiry.Token);
        var renewal = Task.CompletedTask;

        try
        {
            // Acquire concurrency permits (turn semaphore + AIMD provider governor).
            if (turnSemaphore is not null)
            {
                semLease = await turnSemaphore.AcquireAsync(TurnPriority.Background, batchCt).ConfigureAwait(false);
            }

            if (aimdGovernor is not null)
            {
                try
                {
                    aimdLease = await aimdGovernor.AcquireAsync(plan.Routing.Wire.Endpoint, batchCt).ConfigureAwait(false);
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
                Ttl = options.DefaultLeaseTtl,
            };

            wtLease = await leaseManager.AcquireAsync(
                leaseRequest,
                options.WorktreeLeaseWaitTimeout,
                batchCt).ConfigureAwait(false);

            // Re-check cancellation/budget after waiting on lease.
            if (batchCt.IsCancellationRequested || batch.IsShortCircuited)
            {
                batch.MarkCancelled(branchIndex, branchKey, plan.ChildThreadId, "Cancelled while awaiting lease.");
                batch.NotifyProgress();
                return new FanOutBranchExecutionRecord(null);
            }

            if (options.DefaultBranchTimeout is { } timeout)
                branch.CancelAfter(timeout);
            var runToken = branch.Token;
            renewal = RenewBranchLeaseAsync(wtLease, expiry, branch);

            batch.MarkRunning(branchIndex, plan.ChildThreadId);
            batch.NotifyProgress();

            BranchRunResult? lastResult = null;
            string? retryHint = null;
            var maxAttempts = 1 + Math.Max(0, options.MaxMalformedPortRetries);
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
                wtLease = await leaseManager.RequireValidLeaseAsync(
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
                    LeaseManager = leaseManager
                };

                lastResult = await runner.RunAsync(context, runToken).ConfigureAwait(false);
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
                batch.MarkFailed(branchIndex, branchKey, plan.ChildThreadId, null, FaultKind.Environment, "Branch returned no result.");
                aimdLease?.ReportOutcome(new AimdSignal(AimdSignalKind.ServerOverloaded));
                CheckShortCircuit(batch);
                batch.NotifyProgress();
                return new FanOutBranchExecutionRecord(null);
            }

            var aggregated = lastResult with
            {
                InputTokens = totalIn,
                OutputTokens = totalOut,
                CacheHitTokens = totalCacheHit,
                CacheMissTokens = totalCacheMiss,
                CostUsd = totalCost,
            };

            await leaseManager.RequireValidLeaseAsync(
                wtLease, plan.CanonicalWorktreePath, leaseMode, runToken).ConfigureAwait(false);
            runToken.ThrowIfCancellationRequested();
            var validPort = plan.Branch.Role is not (ContractRole.Qa or ContractRole.Review)
                || (aggregated.OutputPort is { } port && plan.Specialist.OutputPorts.Contains(port, StringComparer.Ordinal));
            if (aggregated.Succeeded && string.IsNullOrWhiteSpace(aggregated.ErrorMessage) && validPort
                && (aggregated.OutputPort != "pass" || aggregated.FaultKind is null))
            {
                aimdLease?.ReportSuccess();
                batch.MarkCompleted(
                    branchIndex,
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
                    branchIndex,
                    branchKey,
                    plan.ChildThreadId,
                    aggregated.RunId,
                    aggregated.FaultKind ?? FaultKind.Work,
                    aggregated.ErrorMessage ?? aggregated.Summary);
                CheckShortCircuit(batch);
            }

            batch.NotifyProgress();
            return new FanOutBranchExecutionRecord(aggregated);
        }
        catch (OperationCanceledException)
        {
            batch.MarkCancelled(branchIndex, branchKey, plan.ChildThreadId, "Branch was cancelled.");
            batch.NotifyProgress();
            return new FanOutBranchExecutionRecord(null);
        }
        catch (Exception ex)
        {
            batch.MarkFailed(branchIndex, branchKey, plan.ChildThreadId, null, FaultKind.Environment, ex.Message);
            CheckShortCircuit(batch);
            batch.NotifyProgress();
            return new FanOutBranchExecutionRecord(null);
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
                    await leaseManager.ReleaseAsync(wtLease, CancellationToken.None).ConfigureAwait(false);
            }
        }
    }

    public static bool ShouldShortCircuit(FanOutBatchState batch, FanOutRequest request, FanOutExecutionOptions exec)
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

    private static void CheckShortCircuit(FanOutBatchState batch)
    {
        if (ShouldShortCircuit(batch, batch.Request, batch.ExecutionOptions))
        {
            batch.Cancel("FailFast triggered after branch failure.");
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
                var remaining = lease.ExpiresAt - time.GetUtcNow();
                if (remaining <= TimeSpan.Zero)
                {
                    await branch.CancelAsync().ConfigureAwait(false);
                    return;
                }
                expiry.CancelAfter(remaining);
                var delay = TimeSpan.FromTicks(Math.Max(TimeSpan.TicksPerMillisecond, remaining.Ticks / 3));
                await Task.Delay(delay, time, branch.Token).ConfigureAwait(false);
                lease = await leaseManager.RenewAsync(lease, lease.OwnerEpoch,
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

    private IReadOnlyCollection<string> ResolveAllowedOutputs(ContractRole role, SpecialistContract specialist)
    {
        var preset = specialists is SpecialistRegistryService registryService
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
}
