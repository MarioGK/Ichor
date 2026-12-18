using System.Text.Json.Nodes;
using Noe.Events.Runtime;

namespace Noe.Events.Replay;

/// <summary>
/// A replayed call has the identity of a recorded call but a different <see cref="StoredValidation"/> (operation,
/// arguments or script changed), or the run's pinned version header diverged on replay. The run is interrupted and no
/// second side effect is produced (ReplayMismatchError).
/// </summary>
public sealed class ReplayDivergenceException : NoeEventsException
{
    public ReplayDivergenceException(CallIdentity identity, string stepKey, string? itemKey, StoredValidation stored, StoredValidation replayed)
        : this(identity, stepKey, itemKey, stored, replayed, stored.Differences(replayed))
    {
    }

    public ReplayDivergenceException(
        CallIdentity identity,
        string stepKey,
        string? itemKey,
        StoredValidation stored,
        StoredValidation replayed,
        IReadOnlyList<string> changedFields)
        : base($"ReplayMismatchError: step '{stepKey}'{(itemKey is null ? string.Empty : $" item '{itemKey}'")} diverged from its recorded call ({string.Join(", ", changedFields)} changed).")
    {
        Identity = identity;
        StepKey = stepKey;
        ItemKey = itemKey;
        Stored = stored;
        Replayed = replayed;
        ChangedFields = changedFields;
    }

    public ReplayDivergenceException(PinnedRunVersion pinned, PinnedRunVersion current)
        : base($"ReplayMismatchError: handler run '{pinned.HandlerRunId}' diverged from its pinned version ({string.Join(", ", pinned.Differences(current))} changed) before dispatching any host call.")
    {
        Identity = default;
        StepKey = string.Empty;
        ItemKey = null;
        Stored = new StoredValidation("run.header", pinned.HandlerVersion ?? string.Empty, pinned.ScriptDigest);
        Replayed = new StoredValidation("run.header", current.HandlerVersion ?? string.Empty, current.ScriptDigest);
        ChangedFields = pinned.Differences(current);
        PinnedRun = pinned;
        CurrentRun = current;
    }

    public CallIdentity Identity { get; }

    public string StepKey { get; }

    public string? ItemKey { get; }

    public StoredValidation Stored { get; }

    public StoredValidation Replayed { get; }

    public IReadOnlyList<string> ChangedFields { get; }

    public PinnedRunVersion? PinnedRun { get; }

    public PinnedRunVersion? CurrentRun { get; }
}

/// <summary>Two live calls of one execution share a <c>stepKey</c>/<c>itemKey</c> (DuplicateStepKeyError).</summary>
public sealed class DuplicateStepKeyException(CallIdentity identity, string stepKey, string? itemKey)
    : NoeEventsException($"DuplicateStepKeyError: step '{stepKey}'{(itemKey is null ? string.Empty : $" item '{itemKey}'")} was called twice in one run; add a distinct itemKey inside loops.")
{
    public CallIdentity Identity { get; } = identity;

    public string StepKey { get; } = stepKey;

    public string? ItemKey { get; } = itemKey;
}

/// <summary>
/// A non-resumable call (<c>bot.postSummary</c>, <c>merge.request</c>, <c>github.comment</c>, <c>http.fetch</c>, …) was
/// left <c>started</c> by a crash, so its outcome is unknown. The run stops as <c>Interrupted</c>; nothing is retried blindly.
/// </summary>
public sealed class CallInterruptedException(CallIdentity identity, string operation, string stepKey)
    : NoeEventsException($"Interrupted: non-resumable '{operation}' (step '{stepKey}') was in flight when the run stopped; its outcome is unknown and it is never retried blindly.")
{
    public CallIdentity Identity { get; } = identity;

    public string Operation { get; } = operation;

    public string StepKey { get; } = stepKey;
}

/// <summary>What an <c>events.waitFor</c> call persists as a <c>wait_subscriptions</c> row plus a deadline queue item.</summary>
public sealed record WaitSubscriptionSpec(
    string HandlerRunId,
    CallIdentity Identity,
    string StepKey,
    string? ItemKey,
    string EventType,
    JsonObject? Filter,
    long TimeoutSeconds,
    long DeadlineAtMs);

/// <summary>
/// Thrown when a run reaches an <c>events.waitFor</c> whose result is not recorded yet: the engine is disposed and the
/// run resumes by replay once <see cref="DurableCallLedger.ResolveWaitAsync"/> records the event or the timeout.
/// </summary>
public sealed class SuspendForWaitException(WaitSubscriptionSpec spec)
    : NoeEventsException($"Suspended: waiting for '{spec.EventType}' (step '{spec.StepKey}') until {spec.DeadlineAtMs}.")
{
    public WaitSubscriptionSpec Spec { get; } = spec;
}

/// <summary>A recorded call failed; replays reproduce the same failure to the script without re-running it.</summary>
public sealed class HostCallFailedException(string operation, string message, Exception? inner = null)
    : NoeEventsException($"{operation} failed: {message}", inner)
{
    public string Operation { get; } = operation;

    public string Reason { get; } = message;
}
