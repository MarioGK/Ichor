using Noe.Contracts.Providers;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>A stored run attempt plus the failure classification the <see cref="RunAttempt"/> contract does not carry.</summary>
public sealed record RunAttemptRecord(
    RunAttempt Attempt,
    FaultKind? Fault = null,
    ProviderFailureKind? FailureKind = null,
    int ToolCallCount = 0,
    int CompactionCount = 0)
{
    public bool IsTerminal => RunAttemptLifecycle.IsTerminal(Attempt.Status);
}

public enum RunAttemptUpsertOutcome
{
    Inserted,
    Updated,
    Unchanged,

    /// <summary>The stored attempt is terminal; terminal attempts are immutable.</summary>
    RejectedTerminal,

    /// <summary>The status change is not a legal lifecycle transition.</summary>
    RejectedInvalidTransition,

    /// <summary>The attempt's identity (run, thread, number) conflicts with the stored attempt.</summary>
    RejectedConflict,

    /// <summary>The attempt's owner epoch is strictly older than the stored epoch for that thread or attempt.</summary>
    RejectedStaleEpoch,
}

/// <summary>
/// Run attempt persistence. The default is <see cref="InMemoryRunAttemptStore"/>; a SQLite-backed store (D-packets)
/// replaces it by registering its own <see cref="IRunAttemptStore"/> before <c>AddNoeExecutionEvents</c>.
/// </summary>
public interface IRunAttemptStore
{
    ValueTask<RunAttemptUpsertOutcome> UpsertAsync(RunAttemptRecord record, CancellationToken ct);
    ValueTask<RunAttemptRecord?> GetAsync(RunAttemptId attemptId, CancellationToken ct);

    /// <summary>The attempt with the highest attempt number for the run.</summary>
    ValueTask<RunAttemptRecord?> GetLatestAsync(RunId runId, CancellationToken ct);

    ValueTask<IReadOnlyList<RunAttemptRecord>> ListByRunAsync(RunId runId, CancellationToken ct);

    /// <summary>Non-terminal attempts, optionally of one thread.</summary>
    ValueTask<IReadOnlyList<RunAttemptRecord>> ListActiveAsync(ThreadId? threadId, CancellationToken ct);
}

/// <summary>Lifecycle rules: <c>Queued → Running → Completed | Failed | Interrupted | Cancelled</c>.</summary>
public static class RunAttemptLifecycle
{
    public static bool IsTerminal(RunStatus status) =>
        status is RunStatus.Completed or RunStatus.Failed or RunStatus.Interrupted or RunStatus.Cancelled;

    public static bool CanTransition(RunStatus from, RunStatus to) => from switch
    {
        RunStatus.Queued => to is RunStatus.Queued or RunStatus.Running or RunStatus.Failed or RunStatus.Interrupted or RunStatus.Cancelled,
        RunStatus.Running => to is RunStatus.Running or RunStatus.Completed or RunStatus.Failed or RunStatus.Interrupted or RunStatus.Cancelled,
        _ => from == to,
    };

    /// <summary>Classifies a provider failure for analytics: harness/transport problems are environment faults.</summary>
    public static FaultKind? FaultOf(ProviderFailureKind failure) => failure switch
    {
        ProviderFailureKind.Cancelled => null,
        ProviderFailureKind.ContextOverflow => FaultKind.Work,
        _ => FaultKind.Environment,
    };

    public static RunStatus StatusOf(ProviderEvent.TurnCompleted completed) =>
        completed.StopReason == TurnStopReason.Interrupted ? RunStatus.Interrupted : RunStatus.Completed;

    public static RunAttemptEndReason EndReasonOf(RunStatus status) => status switch
    {
        RunStatus.Completed => RunAttemptEndReason.Completed,
        RunStatus.Interrupted => RunAttemptEndReason.Interrupted,
        RunStatus.Cancelled => RunAttemptEndReason.Cancelled,
        _ => RunAttemptEndReason.Failed,
    };

    internal static void ValidateRecord(RunAttemptRecord record, string paramName = "record")
    {
        ArgumentNullException.ThrowIfNull(record, paramName);
        var attempt = record.Attempt;
        if (string.IsNullOrEmpty(attempt.AttemptId.Value) || string.IsNullOrEmpty(attempt.RunId.Value))
            throw new ArgumentException("RunAttempt must carry an attempt id and a run id.", paramName);
        ArgumentOutOfRangeException.ThrowIfLessThan(attempt.AttemptNumber, 1, paramName);
    }

    internal static RunAttemptUpsertOutcome EvaluateUpsert(
        RunAttemptRecord? existing,
        RunAttemptRecord incoming,
        OwnerEpoch threadMaxEpoch)
    {
        var attempt = incoming.Attempt;
        if (existing is null)
        {
            return attempt.OwnerEpoch < threadMaxEpoch
                ? RunAttemptUpsertOutcome.RejectedStaleEpoch
                : RunAttemptUpsertOutcome.Inserted;
        }

        var stored = existing.Attempt;
        if (stored.RunId != attempt.RunId || stored.ThreadId != attempt.ThreadId || stored.AttemptNumber != attempt.AttemptNumber)
            return RunAttemptUpsertOutcome.RejectedConflict;
        if (attempt.OwnerEpoch < stored.OwnerEpoch)
            return RunAttemptUpsertOutcome.RejectedStaleEpoch;
        if (existing == incoming)
            return RunAttemptUpsertOutcome.Unchanged;
        if (existing.IsTerminal)
            return RunAttemptUpsertOutcome.RejectedTerminal;
        if (attempt.OwnerEpoch < threadMaxEpoch && !IsFencingClosure(attempt))
            return RunAttemptUpsertOutcome.RejectedStaleEpoch;
        if (!CanTransition(stored.Status, attempt.Status))
            return RunAttemptUpsertOutcome.RejectedInvalidTransition;

        return RunAttemptUpsertOutcome.Updated;
    }

    internal static bool IsFencingClosure(RunAttempt attempt) =>
        (attempt.Status == RunStatus.Cancelled && attempt.EndReason == RunAttemptEndReason.StaleEpoch)
        || (attempt.Status == RunStatus.Interrupted && attempt.EndReason == RunAttemptEndReason.RetiredOnRestart);
}

/// <summary>Thread-safe in-memory <see cref="IRunAttemptStore"/>.</summary>
public sealed class InMemoryRunAttemptStore : IRunAttemptStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<RunAttemptId, RunAttemptRecord> _attempts = [];
    private readonly Dictionary<RunId, List<RunAttemptId>> _byRun = [];
    private readonly Dictionary<ThreadId, OwnerEpoch> _threadEpochs = [];

    public int Count
    {
        get
        {
            lock (_gate)
                return _attempts.Count;
        }
    }

    public ValueTask<RunAttemptUpsertOutcome> UpsertAsync(RunAttemptRecord record, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        RunAttemptLifecycle.ValidateRecord(record);
        var attempt = record.Attempt;

        lock (_gate)
        {
            _threadEpochs.TryGetValue(attempt.ThreadId, out var threadMaxEpoch);
            _attempts.TryGetValue(attempt.AttemptId, out var existing);

            var outcome = RunAttemptLifecycle.EvaluateUpsert(existing, record, threadMaxEpoch);
            if (outcome == RunAttemptUpsertOutcome.Inserted)
            {
                _attempts[attempt.AttemptId] = record;
                if (!_byRun.TryGetValue(attempt.RunId, out var ids))
                    _byRun[attempt.RunId] = ids = [];
                ids.Add(attempt.AttemptId);
                if (attempt.OwnerEpoch > threadMaxEpoch)
                    _threadEpochs[attempt.ThreadId] = attempt.OwnerEpoch;
            }
            else if (outcome == RunAttemptUpsertOutcome.Updated)
            {
                _attempts[attempt.AttemptId] = record;
                if (attempt.OwnerEpoch > threadMaxEpoch)
                    _threadEpochs[attempt.ThreadId] = attempt.OwnerEpoch;
            }

            return ValueTask.FromResult(outcome);
        }
    }

    public ValueTask<RunAttemptRecord?> GetAsync(RunAttemptId attemptId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
            return ValueTask.FromResult(_attempts.GetValueOrDefault(attemptId));
    }

    public ValueTask<RunAttemptRecord?> GetLatestAsync(RunId runId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_byRun.TryGetValue(runId, out var ids) || ids.Count == 0)
                return ValueTask.FromResult<RunAttemptRecord?>(null);
            RunAttemptRecord? latest = null;
            foreach (var id in ids)
            {
                var candidate = _attempts[id];
                if (latest is null || candidate.Attempt.AttemptNumber > latest.Attempt.AttemptNumber)
                    latest = candidate;
            }
            return ValueTask.FromResult(latest);
        }
    }

    public ValueTask<IReadOnlyList<RunAttemptRecord>> ListByRunAsync(RunId runId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<RunAttemptRecord> result = _byRun.TryGetValue(runId, out var ids)
                ? [.. ids.Select(id => _attempts[id]).OrderBy(static r => r.Attempt.AttemptNumber)]
                : [];
            return ValueTask.FromResult(result);
        }
    }

    public ValueTask<IReadOnlyList<RunAttemptRecord>> ListActiveAsync(ThreadId? threadId, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            IReadOnlyList<RunAttemptRecord> result =
            [
                .. _attempts.Values
                    .Where(r => !r.IsTerminal && (threadId is null || r.Attempt.ThreadId == threadId.Value))
                    .OrderBy(static r => r.Attempt.StartedAt),
            ];
            return ValueTask.FromResult(result);
        }
    }
}

/// <summary>Descriptive, PII-free metadata about a run, registered by the kernel before the first turn event.</summary>
public sealed record RunDescriptor(
    RunId RunId,
    ThreadId ThreadId,
    string ModelId,
    ModelTier Tier,
    ModelProfileRef? Profile = null,
    Contracts.Agents.SpecialistRole? Specialist = null,
    bool Foreground = false);
