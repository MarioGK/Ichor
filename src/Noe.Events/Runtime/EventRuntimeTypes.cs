using System.Text.Json.Nodes;
using Noe.Events.Replay;

namespace Noe.Events.Runtime;

/// <summary>
/// Per-slice Jint limits and aggregate whole-run limits (plan §16.6, Astra M18). A slice is one synchronous stretch of
/// script: a top-level engine entry or one promise job (the script resuming after an <c>await</c>). Every slice is
/// metered from its first to its last instant and charged to the whole-run totals; its own memory and time budget is
/// the per-slice limit capped by what is left of the run's budget, so a fresh promise job never restores an exhausted
/// run budget (T15-H2).
/// </summary>
public sealed record EventRuntimeLimits
{
    public long MemoryBytesPerSlice { get; init; } = 32L * 1024 * 1024;

    public TimeSpan TimeoutPerSlice { get; init; } = TimeSpan.FromSeconds(30);

    public int MaxStatementsPerSlice { get; init; } = 10_000_000;

    public int MaxRecursionDepth { get; init; } = 256;

    public uint MaxArraySize { get; init; } = 1_000_000;

    public TimeSpan RegexTimeout { get; init; } = TimeSpan.FromSeconds(2);

    /// <summary>Aggregate: host calls per run (replayed calls included).</summary>
    public int MaxHostCalls { get; init; } = 500;

    /// <summary>Aggregate: script CPU time summed across slices.</summary>
    public TimeSpan MaxCpuTime { get; init; } = TimeSpan.FromSeconds(30);

    /// <summary>Aggregate: wall time of one execution, excluding persisted waits (the engine is disposed while waiting).</summary>
    public TimeSpan MaxWallTime { get; init; } = TimeSpan.FromMinutes(10);

    /// <summary>Aggregate: bytes of host responses handed to the script.</summary>
    public long MaxResponseBytes { get; init; } = 16L * 1024 * 1024;

    /// <summary>Aggregate: bytes allocated by script slices.</summary>
    public long MaxAllocatedBytes { get; init; } = 512L * 1024 * 1024;

    /// <summary>
    /// Aggregate: script slices (top-level entries and promise jobs) per execution. Bounds loops whose every slice stays
    /// far below the per-slice limits, such as <c>for (;;) { await null; }</c>.
    /// </summary>
    public int MaxSlicesPerRun { get; init; } = 10_000;

    /// <summary>How long a finished or failed run waits for host calls still in flight to record their outcome.</summary>
    public TimeSpan DrainTimeout { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>
    /// Wall time of one registration pass (<see cref="NoeEventRuntime.Register"/>), which publishing and scheduling run
    /// synchronously; its slices, statements, memory and CPU are bounded by the same limits as a handler run.
    /// </summary>
    public TimeSpan MaxRegistrationTime { get; init; } = TimeSpan.FromSeconds(10);

    public static EventRuntimeLimits Default { get; } = new();

    /// <summary>
    /// The longest delay a timer takes (<see cref="CancellationTokenSource.CancelAfter(TimeSpan)"/>,
    /// <see cref="Task.WaitAsync(TimeSpan)"/>, <see cref="Task.Delay(TimeSpan)"/>): <see cref="uint.MaxValue"/> − 1
    /// milliseconds, about 49.7 days.
    /// </summary>
    internal static TimeSpan MaxTimerDelay { get; } = TimeSpan.FromMilliseconds(uint.MaxValue - 1);

    /// <summary>Reject limits the runtime cannot enforce (FX-EVSEC3 L3, FX-EVSEC4 L2).</summary>
    /// <exception cref="ArgumentOutOfRangeException">A limit is out of range.</exception>
    internal void Validate()
    {
        // Each run arms a CancelAfter timer with its wall-time bound and waits on in-flight calls for DrainTimeout: a
        // value the timer cannot take would otherwise throw from ExecuteAsync or Register instead of here.
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(MaxWallTime, TimeSpan.Zero, nameof(MaxWallTime));
        ArgumentOutOfRangeException.ThrowIfGreaterThan(MaxWallTime, MaxTimerDelay, nameof(MaxWallTime));
        ArgumentOutOfRangeException.ThrowIfGreaterThan(MaxRegistrationTime, MaxTimerDelay, nameof(MaxRegistrationTime));
        ArgumentOutOfRangeException.ThrowIfLessThan(DrainTimeout, TimeSpan.Zero, nameof(DrainTimeout));
        ArgumentOutOfRangeException.ThrowIfGreaterThan(DrainTimeout, MaxTimerDelay, nameof(DrainTimeout));

        ArgumentOutOfRangeException.ThrowIfLessThan(MemoryBytesPerSlice, 1, nameof(MemoryBytesPerSlice));
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxAllocatedBytes, 1, nameof(MaxAllocatedBytes));

        // Jint counts statements in an int: int.MaxValue could never be exceeded, so it would mean "no limit".
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxStatementsPerSlice, 1, nameof(MaxStatementsPerSlice));
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(MaxStatementsPerSlice, int.MaxValue, nameof(MaxStatementsPerSlice));
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxSlicesPerRun, 1, nameof(MaxSlicesPerRun));

        // A regex timeout must be positive and finite (Timeout.InfiniteTimeSpan is negative), and Regex caps it below
        // int.MaxValue milliseconds.
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(RegexTimeout, TimeSpan.Zero, nameof(RegexTimeout));
        ArgumentOutOfRangeException.ThrowIfGreaterThanOrEqual(RegexTimeout, TimeSpan.FromMilliseconds(int.MaxValue), nameof(RegexTimeout));
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(MaxRegistrationTime, TimeSpan.Zero, nameof(MaxRegistrationTime));
    }
}

/// <summary>An event delivered to a handler.</summary>
public sealed record EventEnvelope(string Id, string Type, long OccurredAtMs, JsonObject Payload);

/// <summary>A request to run one registered callback of a handler script.</summary>
public sealed record EventRunRequest
{
    public required string HandlerRunId { get; init; }

    /// <summary>The index of the matched registration (see <see cref="HandlerRegistrationSet"/>).</summary>
    public required int HandlerIndex { get; init; }

    public required EventEnvelope Event { get; init; }

    /// <summary>1 for the first execution; later attempts replay recorded calls.</summary>
    public int Attempt { get; init; } = 1;

    /// <summary>The run's recorded clock; <c>Date.now()</c> and <c>new Date()</c> return it. Defaults to the event time.</summary>
    public DateTimeOffset? Clock { get; init; }

    /// <summary>Optional handler version identifier pinned for the entire run (RMERGE-H9).</summary>
    public string? HandlerVersion { get; init; }

    /// <summary>Optional capability manifest digest pinned for the entire run (RMERGE-H9).</summary>
    public string? ManifestDigest { get; init; }

    /// <summary>Optional effective policy digest pinned for the entire run (RMERGE-H9).</summary>
    public string? PolicyDigest { get; init; }
}

/// <summary>One <c>on(type, [options], callback)</c> registration.</summary>
public sealed record EventRegistration(int Index, string Type, JsonObject? Options)
{
    /// <summary><c>react</c> (default), <c>context</c> or <c>ignore</c>.</summary>
    public string Routing => Options?["routing"] is JsonValue v && v.TryGetValue<string>(out var r) ? r : "react";

    public JsonObject? Filter => Options?["filter"] as JsonObject;
}

/// <summary>The registrations a script makes, collected without any host call.</summary>
public sealed record HandlerRegistrationSet(HandlerMeta Meta, string ScriptSha256, IReadOnlyList<EventRegistration> Registrations)
{
    public IEnumerable<EventRegistration> For(string eventType) =>
        Registrations.Where(r => string.Equals(r.Type, eventType, StringComparison.Ordinal));
}

/// <summary>A host call routed to <see cref="IEventHostBridge"/> after the capability check and the durable ledger.</summary>
/// <param name="Arguments">The options object without <c>stepKey</c>/<c>itemKey</c>.</param>
/// <param name="Reattach">A resumable call left in flight by a crash: re-attach rather than start again.</param>
public sealed record HostCall(
    string Operation,
    JsonObject Arguments,
    string StepKey,
    string? ItemKey,
    CallIdentity Identity,
    string HandlerRunId,
    int Attempt,
    HandlerMeta Handler,
    bool Reattach);

/// <summary>
/// Performs the effects of <c>@noe/events</c> host calls. Throw <see cref="HostCallFailedException"/> for an operation
/// failure the script may observe (recorded and replayed); any other exception is an infrastructure failure that stops
/// the run and leaves the call <c>started</c> for crash recovery.
/// </summary>
public interface IEventHostBridge
{
    ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken);
}

/// <summary>The outcome of a handler run.</summary>
public enum HandlerRunStatus
{
    Completed,

    /// <summary>Waiting on a persisted <c>events.waitFor</c>; resume by replaying after the wait resolves.</summary>
    Suspended,

    /// <summary>Stopped visibly (replay mismatch or an in-flight non-resumable call); raises <c>Needs you</c>.</summary>
    Interrupted,

    Failed,

    Cancelled,
}

/// <summary>How one host call of a run was served.</summary>
public sealed record HostCallTrace(string Operation, string StepKey, string? ItemKey, CallDisposition Disposition);

/// <summary>Aggregate counters of one execution.</summary>
/// <param name="CpuTime">Script time summed over every slice, from its first to its last instant.</param>
/// <param name="AllocatedBytes">Bytes allocated on the engine thread while a slice ran, summed over every slice.</param>
/// <param name="Slices">Top-level engine entries and promise jobs the execution ran.</param>
public sealed record RunUsage(int HostCalls, TimeSpan CpuTime, TimeSpan WallTime, long ResponseBytes, long AllocatedBytes, int Slices = 0);

public sealed record HandlerRunResult(HandlerRunStatus Status, Exception? Error, WaitSubscriptionSpec? Wait, IReadOnlyList<HostCallTrace> Calls, RunUsage Usage)
{
    public bool NeedsYou => Status is HandlerRunStatus.Interrupted;
}
