using System.Collections.Immutable;
using System.Runtime.InteropServices;
using Noe.Contracts.Agents;
using Noe.Primitives;

namespace Noe.Agents.Orchestration;

/// <summary>
/// Thread-safe per-batch state for <see cref="FanOutDispatcher"/> using index-addressed
/// <see cref="FanOutBranchOutcome"/> storage and O(1) incremental status counters.
/// </summary>
internal sealed class FanOutBatchState
{
    private readonly Lock _gate = new();
    private readonly CancellationTokenSource _cts;
    private readonly TimeProvider _time;
    private readonly FanOutBranchOutcome[] _outcomes;
    private Action<FanOutBatchSnapshot>? _onProgress;

    private int _doneCount;
    private int _runningCount;
    private int _queuedCount;
    private int _failedCount;
    private int _cancelledCount;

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

    public FanOutBatchState(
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

        var count = request.Branches.Count;
        _outcomes = new FanOutBranchOutcome[count];
        for (var i = 0; i < count; i++)
        {
            var b = request.Branches[i];
            _outcomes[i] = new FanOutBranchOutcome(
                b.BranchKey,
                new ThreadId($"{request.ParentThreadId.Value}:{b.BranchKey}"),
                null,
                FanOutBranchStatus.Pending,
                null,
                null,
                null,
                null);
        }

        _queuedCount = count;
    }

    public FanOutRequest Request { get; }
    public FanOutExecutionOptions ExecutionOptions { get; }
    public decimal MaxTotalCostUsd { get; }

    public bool IsShortCircuited { get { lock (_gate) return _shortCircuited; } }
    public bool BudgetExceeded { get { lock (_gate) return _budgetExceeded; } }
    public decimal TotalCostUsd { get { lock (_gate) return _costUsd; } }
    public int FailedCount { get { lock (_gate) return _failedCount; } }
    public DateTimeOffset? CompletedAtUtc { get { lock (_gate) return _completedAtUtc; } }

    public void SetPriming(bool triggered, string? reason)
    {
        lock (_gate)
        {
            _primingTriggered = triggered;
            _primingReason = reason;
        }
    }

    public void MarkRunning(int branchIndex, ThreadId threadId)
    {
        lock (_gate)
        {
            SetOutcomeLocked(branchIndex, _outcomes[branchIndex] with
            {
                ThreadId = threadId,
                Status = FanOutBranchStatus.Running,
            });
        }
    }

    public void MarkCompleted(
        int branchIndex,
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
            SetOutcomeLocked(branchIndex, new FanOutBranchOutcome(
                branchKey, threadId, runId, FanOutBranchStatus.Completed, outputPort, headSha, faultKind, summary));
        }
    }

    public void MarkFailed(
        int branchIndex,
        string branchKey,
        ThreadId threadId,
        RunId? runId,
        FaultKind? faultKind,
        string? summary)
    {
        lock (_gate)
        {
            SetOutcomeLocked(branchIndex, new FanOutBranchOutcome(
                branchKey, threadId, runId, FanOutBranchStatus.Failed, null, null, faultKind, summary));
        }
    }

    public void MarkCancelled(int branchIndex, string branchKey, ThreadId threadId, string? summary)
    {
        lock (_gate)
        {
            if (_outcomes[branchIndex].Status is FanOutBranchStatus.Completed or FanOutBranchStatus.Failed)
                return;

            SetOutcomeLocked(branchIndex, new FanOutBranchOutcome(
                branchKey, threadId, null, FanOutBranchStatus.Cancelled, null, null, null, summary));
        }
    }

    public void CancelRemaining(ReadOnlySpan<FanOutBranchPlan> plans)
    {
        lock (_gate)
        {
            for (var i = 0; i < plans.Length; i++)
            {
                var idx = plans[i].BranchIndex;
                var existing = _outcomes[idx];
                if (existing.Status is FanOutBranchStatus.Pending or FanOutBranchStatus.Running)
                {
                    SetOutcomeLocked(idx, existing with { Status = FanOutBranchStatus.Cancelled, Summary = "Cancelled." });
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
            for (var i = 0; i < _outcomes.Length; i++)
            {
                var outcome = _outcomes[i];
                if (outcome.Status == FanOutBranchStatus.Pending)
                {
                    SetOutcomeLocked(i, outcome with { Status = FanOutBranchStatus.Cancelled, Summary = reason });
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

    private void SetOutcomeLocked(int index, FanOutBranchOutcome next)
    {
        var previousStatus = _outcomes[index].Status;
        if (previousStatus != next.Status)
        {
            AdjustCounterLocked(previousStatus, -1);
            AdjustCounterLocked(next.Status, +1);
        }

        _outcomes[index] = next;
    }

    private void AdjustCounterLocked(FanOutBranchStatus status, int delta)
    {
        switch (status)
        {
            case FanOutBranchStatus.Pending:
                _queuedCount += delta;
                break;
            case FanOutBranchStatus.Running:
                _runningCount += delta;
                break;
            case FanOutBranchStatus.Completed:
                _doneCount += delta;
                break;
            case FanOutBranchStatus.Failed:
                _failedCount += delta;
                break;
            case FanOutBranchStatus.Cancelled:
                _cancelledCount += delta;
                break;
        }
    }

    private FanOutBatchSnapshot BuildSnapshotLocked()
    {
        var copy = new FanOutBranchOutcome[_outcomes.Length];
        Array.Copy(_outcomes, copy, _outcomes.Length);
        var outcomes = ImmutableCollectionsMarshal.AsImmutableArray(copy);

        var done = _doneCount;
        var running = _runningCount;
        var queued = _queuedCount;
        var failed = _failedCount;
        var cancelled = _cancelledCount;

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
