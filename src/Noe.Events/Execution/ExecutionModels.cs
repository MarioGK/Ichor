using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Events;
using Noe.Events.Filtering;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Primitives;
using LedgerCallIdentity = Noe.Primitives.CallIdentity;
using LedgerValidation = Noe.Contracts.Policy.StoredValidation;

namespace Noe.Events.Execution;

/// <summary>
/// One immutable handler version (plan §16.8): its script, the <c>ScriptDigest</c> and manifest digest that are pinned
/// by every run, and its approval status. A version id never changes its script; a new script is a new version.
/// </summary>
public sealed record HandlerVersionRecord
{
    public required HandlerId HandlerId { get; init; }

    public required HandlerVersionId VersionId { get; init; }

    public required ProjectId ProjectId { get; init; }

    /// <summary>The <c>meta.name</c> of the script.</summary>
    public required string Name { get; init; }

    /// <summary>The <c>meta.version</c> of the script.</summary>
    public required int Version { get; init; }

    public EventHandlerSource Source { get; init; } = EventHandlerSource.Repository;

    /// <summary>Approval status. Only <see cref="EventHandlerStatus.Active"/> (and <c>TranspiledNotTypeChecked</c>) versions run.</summary>
    public required EventHandlerStatus Status { get; init; }

    public required string ScriptSource { get; init; }

    /// <summary>sha256 of <see cref="ScriptSource"/>; immutable per version.</summary>
    public required Sha256Digest ScriptDigest { get; init; }

    /// <summary>sha256 of the canonical <c>meta</c> object (the immutable capability manifest).</summary>
    public required Sha256Digest ManifestDigest { get; init; }

    public IReadOnlyList<string> Capabilities { get; init; } = [];

    public IReadOnlyList<string> SubscribedEventTypes { get; init; } = [];

    public IReadOnlyList<EventFilter> Filters { get; init; } = [];

    public bool TypeChecked { get; init; }

    public EventRouting DefaultRouting { get; init; } = EventRouting.React;

    public DateTimeOffset CreatedAt { get; init; }

    public DateTimeOffset UpdatedAt { get; init; }

    /// <summary>Whether runs of this version may start or keep calling the host.</summary>
    public bool IsRunnable => Status is EventHandlerStatus.Active or EventHandlerStatus.TranspiledNotTypeChecked;

    public EventHandlerDescriptor ToDescriptor() => new(
        HandlerId, VersionId, ProjectId, Name, Version, Source, Status, ScriptDigest, SubscribedEventTypes, Capabilities, Filters,
        DefaultRouting, TypeChecked, 0, UpdatedAt);

    /// <summary>Compile <paramref name="scriptSource"/> and derive the version's digests, manifest and subscriptions.</summary>
    /// <param name="limits">
    /// The limits registration runs under (the executor's configured <see cref="DurableEventsOptions.Limits"/>);
    /// <see cref="EventRuntimeLimits.Default"/> when omitted.
    /// </param>
    /// <exception cref="EventScriptCompileException">The script does not compile.</exception>
    /// <exception cref="ResourceLimitExceededException">Registering the script's handlers exceeded a runtime limit.</exception>
    public static HandlerVersionRecord FromScript(
        HandlerId handlerId,
        HandlerVersionId versionId,
        ProjectId projectId,
        string scriptSource,
        EventHandlerStatus status,
        DateTimeOffset now,
        EventHandlerSource source = EventHandlerSource.Repository,
        EventRuntimeLimits? limits = null,
        CancellationToken cancellationToken = default)
    {
        var script = ExecutionScripts.Compile(scriptSource);
        var registrations = ExecutionScripts.Register(script, limits, cancellationToken);
        var filters = new List<EventFilter>();
        foreach (var registration in registrations.Registrations)
        {
            if (registration.Filter is { } filter)
            {
                foreach (var (pointer, value) in filter)
                {
                    filters.Add(new EventFilter(pointer, Hashing.CanonicalJson(value)));
                }
            }
        }

        return new HandlerVersionRecord
        {
            HandlerId = handlerId,
            VersionId = versionId,
            ProjectId = projectId,
            Name = script.Meta.Name,
            Version = script.Meta.Version,
            Source = source,
            Status = status,
            ScriptSource = scriptSource,
            ScriptDigest = ExecutionScripts.ScriptDigest(script),
            ManifestDigest = ExecutionScripts.ManifestDigest(script),
            Capabilities = [.. script.Meta.Capabilities],
            SubscribedEventTypes = [.. registrations.Registrations.Select(static r => r.Type).Distinct(StringComparer.Ordinal)],
            Filters = filters,
            TypeChecked = script.TypeCheck == TypeCheckStatus.TypeChecked,
            CreatedAt = now,
            UpdatedAt = now,
        };
    }
}

/// <summary>
/// The durable row of one handler run (<c>handler_runs</c>). It pins the handler version, the script, manifest and
/// policy digests and the recorded clock at run start, so an updated handler never mutates an in-flight run.
/// </summary>
public sealed record HandlerRunState
{
    public required HandlerRunId RunId { get; init; }

    public required HandlerId HandlerId { get; init; }

    public required HandlerVersionId VersionId { get; init; }

    public required ProjectId ProjectId { get; init; }

    public required EventId EventId { get; init; }

    public required string EventType { get; init; }

    /// <summary>The event as the runtime sees it: <c>{ id, type, occurredAtMs, payload }</c>.</summary>
    public required string EventJson { get; init; }

    /// <summary>The index of the matched <c>on(…)</c> registration.</summary>
    public required int HandlerIndex { get; init; }

    public required string Subject { get; init; }

    /// <summary><c>handler:{handlerId}:{subject}</c>: runs of one handler on one subject are serialized.</summary>
    public required string OrderingKey { get; init; }

    public required EventHandlerRunStatus Status { get; init; }

    /// <summary>The number of executions started so far (0 while queued).</summary>
    public int Attempt { get; init; }

    public required Sha256Digest ScriptDigest { get; init; }

    public required Sha256Digest ManifestDigest { get; init; }

    public required Sha256Digest PolicyDigest { get; init; }

    /// <summary>The recorded clock: <c>Date.now()</c> of every attempt.</summary>
    public required long ClockMs { get; init; }

    public long Seed { get; init; }

    public AuthorityTerm AuthorityTerm { get; init; }

    public int HostCallsUsed { get; init; }

    public long CpuMs { get; init; }

    public long WallMs { get; init; }

    public long ResponseBytes { get; init; }

    public bool Replayed { get; init; }

    public string? ErrorCode { get; init; }

    public string? ErrorMessage { get; init; }

    public required long StartedAtMs { get; init; }

    public long? CompletedAtMs { get; init; }

    public long UpdatedAtMs { get; init; }

    public bool IsTerminal => Status is EventHandlerRunStatus.Completed or EventHandlerRunStatus.Failed
        or EventHandlerRunStatus.Interrupted or EventHandlerRunStatus.Skipped;

    public EventHandlerRunRecord ToRecord() => new(
        RunId, HandlerId, VersionId, EventId, ProjectId, Status, AuthorityTerm, HostCallsUsed, CpuMs, WallMs, ResponseBytes,
        DateTimeOffset.FromUnixTimeMilliseconds(StartedAtMs),
        CompletedAtMs is { } completed ? DateTimeOffset.FromUnixTimeMilliseconds(completed) : null,
        ErrorCode, ErrorMessage, Replayed);
}

/// <summary>The lifecycle of a persisted <c>events.waitFor</c> subscription.</summary>
public enum WaitSubscriptionState
{
    Waiting,
    Matched,
    TimedOut,
    Cancelled,
}

/// <summary>
/// A persisted one-shot <c>events.waitFor</c> subscription (<c>wait_subscriptions</c>). The engine is disposed while
/// waiting; a matching event or the timeout queue item resolves it and enqueues a <c>resume</c> run.
/// </summary>
public sealed record WaitSubscription
{
    public required string WaitId { get; init; }

    /// <summary><c>wait:{callIdentity}</c>; unique per durable call.</summary>
    public required string WaitKey { get; init; }

    public required HandlerRunId HandlerRunId { get; init; }

    public required HandlerId HandlerId { get; init; }

    public required ProjectId ProjectId { get; init; }

    /// <summary>The ledger identity of the <c>events.waitFor</c> call.</summary>
    public required LedgerCallIdentity CallIdentity { get; init; }

    public required string StepKey { get; init; }

    public string? ItemKey { get; init; }

    public required string EventType { get; init; }

    /// <summary>JSON-Pointer scalar predicate over <c>{ id, type, occurredAtMs, payload }</c>.</summary>
    public JsonObject? Predicate { get; init; }

    public required long TimeoutSeconds { get; init; }

    public required long TimeoutAtMs { get; init; }

    public WaitSubscriptionState State { get; init; } = WaitSubscriptionState.Waiting;

    public string? MatchedEventId { get; init; }

    /// <summary>The recorded result of the wait: <c>{ timedOut, event? }</c>.</summary>
    public string? ResultJson { get; init; }

    public AuthorityTerm AuthorityTerm { get; init; }

    public long CreatedAtMs { get; init; }

    public long? ResolvedAtMs { get; init; }

    public bool IsResolved => State is WaitSubscriptionState.Matched or WaitSubscriptionState.TimedOut;

    /// <summary>The idempotency key of the one-shot timeout queue item.</summary>
    public string TimeoutIdempotencyKey => HandlerRunQueue.WaitTimeoutKey(HandlerRunId, StepKey, ItemKey);

    public static string KeyFor(LedgerCallIdentity identity) => "wait:" + identity.Value;

    internal WaitSubscriptionSpec ToSpec(Noe.Events.Replay.CallIdentity scriptIdentity) =>
        new(HandlerRunId.Value, scriptIdentity, StepKey, ItemKey, EventType, Predicate?.DeepClone() as JsonObject, TimeoutSeconds, TimeoutAtMs);
}

/// <summary>A row of D07's <c>handler_calls</c> table, read for the replay debugger.</summary>
public sealed record RecordedCall(
    LedgerCallIdentity Identity,
    string HandlerRunId,
    LedgerValidation Validation,
    bool Resumable,
    bool Completed,
    string? ResultJson);

/// <summary>How the replay debugger classifies each call of a replayed run (U08 timeline).</summary>
public enum ReplayStepStatus
{
    /// <summary>The recorded result is reused; nothing is dispatched.</summary>
    Cached,

    /// <summary>The call's <see cref="LedgerValidation"/> differs from the recorded one: a real replay raises ReplayMismatchError.</summary>
    Diverged,

    /// <summary>No recorded result: a real run would dispatch this call (re-attach for a resumable in-flight call).</summary>
    WouldDispatch,

    /// <summary>The run would suspend on <c>events.waitFor</c>.</summary>
    Suspended,

    /// <summary>A non-resumable call was left in flight: a real replay stops visibly as uncertain.</summary>
    Interrupted,
}

/// <summary>One call of a replayed run.</summary>
public sealed record ReplayStep(
    int Sequence,
    string StepKey,
    string? ItemKey,
    string Operation,
    LedgerCallIdentity CallIdentity,
    ReplayStepStatus Status,
    string? ResultJson,
    IReadOnlyList<string> ChangedFields,
    string? Detail);

/// <summary>The outcome of <see cref="DurableHandlerExecutor.ReplayDetailedAsync"/>.</summary>
public sealed record EventReplayReport(
    EventHandlerRunRecord Run,
    HandlerRunId OriginalRunId,
    HandlerVersionId VersionId,
    IReadOnlyList<ReplayStep> Steps,
    IReadOnlyList<string> Diagnostics);

/// <summary>One JSON-Pointer filter rule evaluated by a dry run.</summary>
public sealed record FilterTraceEntry(int RegistrationIndex, string Pointer, bool Matched, string? ActualJson);

/// <summary>One simulated call of a dry run.</summary>
public sealed record DryRunStep(
    int Sequence,
    int RegistrationIndex,
    string StepKey,
    string? ItemKey,
    string Operation,
    JsonObject Arguments,
    LedgerCallIdentity CallIdentity,
    Sha256Digest InputDigest,
    string Capability,
    bool CapabilityAllowed,
    string? SimulatedResultJson,
    double DurationMs,
    string Disposition)
{
    public string ToJson() => Hashing.CanonicalJson(new JsonObject
    {
        ["sequence"] = Sequence,
        ["registrationIndex"] = RegistrationIndex,
        ["stepKey"] = StepKey,
        ["itemKey"] = ItemKey,
        ["operation"] = Operation,
        ["args"] = Arguments.DeepClone(),
        ["callIdentity"] = CallIdentity.Value,
        ["inputDigest"] = InputDigest.Value,
        ["capability"] = Capability,
        ["capabilityAllowed"] = CapabilityAllowed,
        ["simulatedResult"] = SimulatedResultJson is null ? null : JsonNode.Parse(SimulatedResultJson),
        ["durationMs"] = Math.Round(DurationMs, 3),
        ["disposition"] = Disposition,
    });
}

/// <summary>The outcome of <see cref="DurableHandlerExecutor.DryRunDetailedAsync"/>.</summary>
public sealed record DryRunReport(EventDryRunResult Result, IReadOnlyList<DryRunStep> Steps, IReadOnlyList<FilterTraceEntry> FilterTrace);

/// <summary>What processing one <c>handler_runs</c> queue item did.</summary>
public enum HandlerLeaseOutcome
{
    /// <summary>The run completed.</summary>
    Completed,

    /// <summary>The run suspended on <c>events.waitFor</c>; the engine was disposed.</summary>
    Waiting,

    /// <summary>The run stopped visibly (replay mismatch, uncertain effect, version drift): Needs you.</summary>
    Interrupted,

    /// <summary>The run failed terminally (script error, policy denial, limit).</summary>
    Failed,

    /// <summary>An infrastructure fault: the item was released for a retry that replays recorded calls.</summary>
    Retrying,

    /// <summary>A wait was resolved by its timeout and a resume was enqueued.</summary>
    WaitResolved,

    /// <summary>A duplicate or stale item: acknowledged without effect.</summary>
    Ignored,

    /// <summary>
    /// Not this executor's item (another consumer shares <c>handler_runs</c>): released unacknowledged, with
    /// <see cref="DurableEventsOptions.ForeignItemRetryAfter"/>, for the consumer that owns it.
    /// </summary>
    Released,

    /// <summary>An item that cannot be read (not a JSON object, or a known kind without its id): dead-lettered at once.</summary>
    DeadLettered,

    /// <summary>A V01 router dispatch whose events were admitted as queued runs (idempotently) and acknowledged.</summary>
    Admitted,
}

/// <summary>Where the durable execution stores live.</summary>
public enum DurableEventsStorage
{
    /// <summary>Thread-safe in-memory stores (single process, tests).</summary>
    InMemory,

    /// <summary>SQLite stores on the D04 <c>noe.db</c> writer, next to D07's <c>handler_calls</c> and D05's <c>queue_items</c>.</summary>
    Sqlite,
}

/// <summary>Options of <see cref="DurableHandlerExecutor"/>.</summary>
public sealed class DurableEventsOptions
{
    public DurableEventsStorage Storage { get; set; } = DurableEventsStorage.InMemory;

    public EventRuntimeLimits Limits { get; set; } = EventRuntimeLimits.Default;

    /// <summary>The lease of a <c>handler_runs</c> item; longer than <see cref="EventRuntimeLimits.MaxWallTime"/>.</summary>
    public TimeSpan LeaseVisibility { get; set; } = TimeSpan.FromMinutes(11);

    /// <summary>Queue attempts of one run item before it is dead-lettered (infrastructure faults only).</summary>
    public int MaxQueueAttempts { get; set; } = 8;

    /// <summary>
    /// Executions a run may take that were not resumes of a resolved <c>events.waitFor</c> (first run, infrastructure
    /// retries, recoveries) before <see cref="DurableHandlerExecutor.RecoverAsync"/> stops it as <c>RetriesExhausted</c>
    /// instead of re-enqueueing it with a fresh queue item (FX-EVSEC3 M3).
    /// </summary>
    public int MaxTotalAttempts { get; set; } = 16;

    /// <summary>Delay before a run interrupted by an infrastructure fault is retried; <c>null</c> uses the queue backoff.</summary>
    public TimeSpan? RetryAfter { get; set; }

    /// <summary>How many times a dry run continues past a simulated <c>events.waitFor</c> timeout.</summary>
    public int MaxDryRunResumes { get; set; } = 16;

    /// <summary>The current authority term stamped on runs and queue items (optional).</summary>
    public Func<AuthorityTerm>? CurrentTerm { get; set; }

    /// <summary>
    /// How long a <c>handler_runs</c> item the executor does not own (no recognized <c>kind</c>) stays invisible after
    /// the executor releases it, so the consumer that owns it gets it first. Never acknowledged by the executor.
    /// </summary>
    public TimeSpan ForeignItemRetryAfter { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Whether <see cref="DurableHandlerWorkerHostedService"/> drains <c>handler_runs</c> in the background. A host that
    /// pumps the queue itself (tests, a custom worker) turns it off.
    /// </summary>
    public bool RunHostedWorker { get; set; } = true;

    /// <summary>How long the hosted worker sleeps when a pass found nothing to process.</summary>
    public TimeSpan WorkerIdleDelay { get; set; } = TimeSpan.FromSeconds(1);

    /// <summary>How long the hosted worker backs off after a pass failed (it never stops on one bad pass).</summary>
    public TimeSpan WorkerFaultBackoff { get; set; } = TimeSpan.FromSeconds(5);

    internal void Validate()
    {
        ArgumentNullException.ThrowIfNull(Limits);
        Limits.Validate();
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(LeaseVisibility, TimeSpan.Zero);

        // The executor never extends a lease: it must outlive the longest execution and its drain, or the item is
        // re-delivered to a second worker while the first still runs it (FX-EVSEC3 L3).
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(Limits.MaxWallTime, TimeSpan.Zero, "Limits.MaxWallTime");
        ArgumentOutOfRangeException.ThrowIfLessThan(Limits.DrainTimeout, TimeSpan.Zero, "Limits.DrainTimeout");
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(LeaseVisibility, Limits.MaxWallTime + Limits.DrainTimeout, nameof(LeaseVisibility));
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxQueueAttempts, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxTotalAttempts, 1);
        ArgumentOutOfRangeException.ThrowIfLessThan(MaxDryRunResumes, 0);
        ArgumentOutOfRangeException.ThrowIfLessThan(ForeignItemRetryAfter, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(WorkerIdleDelay, TimeSpan.Zero);
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(WorkerFaultBackoff, TimeSpan.Zero);

        // The hosted worker sleeps with Task.Delay, which takes at most uint.MaxValue - 1 milliseconds (FX-EVSEC4 L2).
        ArgumentOutOfRangeException.ThrowIfGreaterThan(WorkerIdleDelay, EventRuntimeLimits.MaxTimerDelay);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(WorkerFaultBackoff, EventRuntimeLimits.MaxTimerDelay);
    }
}

/// <summary>
/// The digest of the effective policy a handler version runs under. It is part of every call's
/// <see cref="LedgerValidation"/>, so a replay under a changed policy is interrupted instead of reusing a result the new
/// policy might not authorize.
/// </summary>
public interface IHandlerPolicyDigestSource
{
    ValueTask<Sha256Digest> GetPolicyDigestAsync(HandlerVersionRecord version, CancellationToken ct);
}

/// <summary>
/// The default policy digest: the version's identity and manifest grant set. Hosts plug in the trusted-base
/// <c>PolicySnapshot.Digest</c> by registering their own <see cref="IHandlerPolicyDigestSource"/>.
/// </summary>
public sealed class ManifestPolicyDigestSource : IHandlerPolicyDigestSource
{
    public ValueTask<Sha256Digest> GetPolicyDigestAsync(HandlerVersionRecord version, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(version);
        var json = new JsonObject
        {
            ["projectId"] = version.ProjectId.Value,
            ["handlerId"] = version.HandlerId.Value,
            ["handlerVersionId"] = version.VersionId.Value,
            ["capabilities"] = new JsonArray([.. version.Capabilities.Order(StringComparer.Ordinal).Select(static c => (JsonNode?)JsonValue.Create(c))]),
        };
        return ValueTask.FromResult(Sha256Digest.Compute(Hashing.CanonicalJson(json)));
    }
}

/// <summary>
/// The <c>handler_runs</c> queue (plan §5.7): lanes <c>run</c> and <c>resume</c> ordered by <c>handler:{id}:{subject}</c>,
/// plus the one-shot <c>events.waitFor</c> deadline items and the <c>merge</c> queue that <c>merge.request</c> feeds.
/// </summary>
/// <remarks>
/// D05's <see cref="QueueLane"/> is a closed enum (<c>control</c>, <c>turns</c>, <c>titles</c>, <c>housekeeping</c>,
/// <c>default</c>), so each logical lane maps to a physical one and the logical name is also written into the payload:
/// <c>run</c> → <c>default</c>, <c>resume</c> → <c>control</c> (resumes go first), <c>wait_timeout</c> →
/// <c>housekeeping</c> (no ordering key, so a pending deadline never blocks its handler's FIFO), <c>merge</c> →
/// <c>default</c> on the <c>merge</c> queue.
/// </remarks>
public static class HandlerRunQueue
{
    public const string QueueNameValue = "handler_runs";
    public const string MergeQueueNameValue = "merge";
    public const string RunLane = "run";
    public const string ResumeLane = "resume";
    public const string WaitTimeoutLane = "wait_timeout";
    public const string MergeLane = "merge";

    public static QueueName Name { get; } = new(QueueNameValue);

    public static QueueName MergeQueue { get; } = new(MergeQueueNameValue);

    public static QueueLane Physical(string lane) => lane switch
    {
        RunLane => QueueLane.Default,
        ResumeLane => QueueLane.Control,
        WaitTimeoutLane => QueueLane.Housekeeping,
        MergeLane => QueueLane.Default,
        _ => throw new ArgumentOutOfRangeException(nameof(lane), lane, "Unknown handler queue lane."),
    };

    public static string OrderingKey(HandlerId handlerId, string subject) => $"handler:{handlerId.Value}:{subject}";

    public static string RunKey(HandlerRunId runId) => "run:" + runId.Value;

    /// <summary>The recovery item of a stale running run, fenced by its attempt: one per attempt, however often recovery runs.</summary>
    public static string RecoverKey(HandlerRunId runId, int attempt) =>
        string.Create(System.Globalization.CultureInfo.InvariantCulture, $"recover:{runId.Value}:{attempt}");

    public static string ResumeKey(HandlerRunId runId, string waitId, int attempt) =>
        string.Create(System.Globalization.CultureInfo.InvariantCulture, $"resume:{runId.Value}:{waitId}:{attempt}");

    public static string WaitTimeoutKey(HandlerRunId runId, string stepKey, string? itemKey) =>
        itemKey is null ? $"wait-timeout:{runId.Value}:{stepKey}" : $"wait-timeout:{runId.Value}:{stepKey}:{itemKey}";

    public static string MergeOrderingKey(ProjectId projectId, string baseRef) => $"repo:{projectId.Value}:{baseRef}";

    public static string MergeRequestKey(LedgerCallIdentity identity) => "merge-request:" + identity.Value;
}

/// <summary>What a leased <c>handler_runs</c> item is to the durable executor.</summary>
internal enum HandlerRunItemKind
{
    Run,
    Resume,
    WaitTimeout,

    /// <summary>
    /// A V01 router dispatch (<c>HandlerDispatchPayload</c>: no <c>kind</c>, <c>lane</c> <c>run</c>, a
    /// <c>subscriptionId</c>, a <c>versionId</c> and an <c>events</c> array): the executor admits its events.
    /// </summary>
    Dispatch,

    /// <summary>A JSON object without one of the executor's kinds and not a router dispatch: another consumer's item.</summary>
    Foreign,

    /// <summary>Not a JSON object, or one of the executor's kinds without its id: no consumer can use it.</summary>
    Malformed,
}

/// <summary>A classified <c>handler_runs</c> item: <c>{"kind":"run"|"resume","handlerRunId":…}</c> or <c>{"kind":"wait_timeout","waitId":…}</c>.</summary>
internal readonly record struct HandlerRunItem(HandlerRunItemKind Kind, HandlerRunId? RunId, string? WaitId, string? Problem)
{
    public static HandlerRunItem Parse(string payloadJson)
    {
        JsonObject? payload;
        try
        {
            payload = JsonNode.Parse(payloadJson) as JsonObject;
        }
        catch (JsonException)
        {
            payload = null;
        }

        if (payload is null)
        {
            return Malformed("A handler_runs item must be a JSON object.");
        }

        var kind = Text(payload, "kind");
        switch (kind)
        {
            case HandlerRunQueue.RunLane or HandlerRunQueue.ResumeLane:
                var runId = Text(payload, "handlerRunId");
                return string.IsNullOrEmpty(runId)
                    ? Malformed($"A handler_runs '{kind}' item needs a handlerRunId.")
                    : new HandlerRunItem(kind == HandlerRunQueue.RunLane ? HandlerRunItemKind.Run : HandlerRunItemKind.Resume, new HandlerRunId(runId), null, null);

            case HandlerRunQueue.WaitTimeoutLane:
                var waitId = Text(payload, "waitId");
                return string.IsNullOrEmpty(waitId)
                    ? Malformed("A handler_runs 'wait_timeout' item needs a waitId.")
                    : new HandlerRunItem(HandlerRunItemKind.WaitTimeout, null, waitId, null);

            case null when IsRouterDispatch(payload):
                return new HandlerRunItem(HandlerRunItemKind.Dispatch, null, null, null);

            default:
                return new HandlerRunItem(HandlerRunItemKind.Foreign, null, null, null);
        }
    }

    private static bool IsRouterDispatch(JsonObject payload) =>
        string.Equals(Text(payload, "lane"), HandlerRunQueue.RunLane, StringComparison.Ordinal)
        && !string.IsNullOrEmpty(Text(payload, "subscriptionId"))
        && !string.IsNullOrEmpty(Text(payload, "versionId"))
        && payload["events"] is JsonArray;

    private static HandlerRunItem Malformed(string problem) => new(HandlerRunItemKind.Malformed, null, null, problem);

    private static string? Text(JsonObject payload, string name) =>
        payload[name] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}

/// <summary>A handler policy check denied a host call before anything was dispatched (fatal; scripts cannot catch it).</summary>
public sealed class HandlerPolicyDeniedException(string operation, string capability, string code, string reason, bool requiresOwnerApproval)
    : NoeEventsException($"{code}: '{operation}' (capability '{capability}') was denied: {reason}")
{
    public string Operation { get; } = operation;

    public string Capability { get; } = capability;

    /// <summary><c>InactiveUntilApproved</c>, <c>HandlerDisabled</c> or <c>CapabilityDenied</c>.</summary>
    public string Code { get; } = code;

    public string Reason { get; } = reason;

    public bool RequiresOwnerApproval { get; } = requiresOwnerApproval;
}

/// <summary>
/// The pinned handler version no longer has the script or manifest the run started with (a forced overwrite). The run
/// is interrupted before any call so nothing executes under a different script.
/// </summary>
public sealed class HandlerVersionDriftException(HandlerVersionId versionId, string field, string pinned, string current)
    : NoeEventsException($"HandlerVersionDrift: handler version '{versionId.Value}' {field} changed from {pinned} to {current} while a run was in flight.")
{
    public HandlerVersionId VersionId { get; } = versionId;

    public string Field { get; } = field;
}

/// <summary>A handler version id was re-registered with a different script or manifest.</summary>
public sealed class HandlerVersionImmutableException(HandlerVersionId versionId)
    : InvalidOperationException($"Handler version '{versionId.Value}' is immutable; publish a new version instead.")
{
    public HandlerVersionId VersionId { get; } = versionId;
}

/// <summary>
/// Another handler of the project already uses this name (<c>handlers</c> is unique on <c>(project_id, name)</c>).
/// </summary>
public sealed class HandlerNameConflictException(ProjectId projectId, string name, HandlerId handlerId, HandlerId existingHandlerId)
    : InvalidOperationException($"Handler name '{name}' is already used by handler '{existingHandlerId.Value}' in project '{projectId.Value}'; handler '{handlerId.Value}' needs another name.")
{
    public ProjectId ProjectId { get; } = projectId;

    public string Name { get; } = name;

    public HandlerId HandlerId { get; } = handlerId;

    public HandlerId ExistingHandlerId { get; } = existingHandlerId;
}

/// <summary>
/// The execution ledger refused to persist the result of an <c>events.waitFor</c> call because it carries
/// secret-bearing data (D07). No replay can settle the call, so the run stops terminally instead of retrying until its
/// queue item is dead-lettered (RNEW4-M12). The message names the wait, never the refused result.
/// </summary>
public sealed class WaitResultRejectedException(string stepKey, string? itemKey, Exception? inner = null)
    : NoeEventsException(
        $"WaitResultRejected: the result of events.waitFor step '{stepKey}'{(itemKey is null ? string.Empty : $" item '{itemKey}'")} carries secret-bearing data, which the execution ledger refuses to persist; the run was stopped instead of resuming.",
        inner)
{
    public string StepKey { get; } = stepKey;

    public string? ItemKey { get; } = itemKey;
}

/// <summary>Cached registration set, type index and pre-compiled scalar filters for one <c>(ScriptSha256, limits)</c> pair.</summary>
internal sealed class CachedRegistrations
{
    private readonly FrozenDictionary<string, int[]> _indicesByType;

    public CachedRegistrations(HandlerRegistrationSet set)
    {
        Set = set;
        var registrations = set.Registrations;
        var count = registrations.Count;
        var compiledFilters = new CompiledFilterSet?[count];
        var filterErrors = new string?[count];
        Dictionary<string, List<int>>? byType = null;

        for (var i = 0; i < count; i++)
        {
            var registration = registrations[i];
            if (registration.Filter is { Count: > 0 } filter)
            {
                var id = "registration-" + registration.Index.ToString(CultureInfo.InvariantCulture);
                if (EventDocuments.TryCompileFilter(filter, id, out var compiled, out var error))
                {
                    compiledFilters[i] = compiled;
                }
                else
                {
                    filterErrors[i] = error;
                }
            }

            byType ??= new Dictionary<string, List<int>>(StringComparer.Ordinal);
            if (!byType.TryGetValue(registration.Type, out var indices))
            {
                indices = [];
                byType[registration.Type] = indices;
            }

            indices.Add(i);
        }

        CompiledFilters = compiledFilters;
        FilterErrors = filterErrors;
        _indicesByType = byType is null
            ? FrozenDictionary<string, int[]>.Empty
            : byType.ToFrozenDictionary(static pair => pair.Key, static pair => pair.Value.ToArray(), StringComparer.Ordinal);
    }

    public HandlerRegistrationSet Set { get; }

    public CompiledFilterSet?[] CompiledFilters { get; }

    public string?[] FilterErrors { get; }

    public ReadOnlySpan<int> IndicesFor(string eventType) =>
        _indicesByType.TryGetValue(eventType, out var indices) ? indices : ReadOnlySpan<int>.Empty;
}

/// <summary>Compiled-script cache, registration collector and digests shared by the executor and the debugger.</summary>
internal static class ExecutionScripts
{
    private const int MaxCachedScripts = 256;
    private const int MaxCachedRegistrations = 256;
    private static readonly ConcurrentDictionary<string, CompiledEventScript> Cache = new(StringComparer.Ordinal);
    private static readonly ConcurrentDictionary<RegistrationCacheKey, CachedRegistrations> RegistrationCache = new();
    private static readonly RegistrationOnlyBridge RegistrationBridge = new();

    // Registration makes no host call and opens no ledger session: one ledger serves every registrar.
    private static readonly DurableCallLedger RegistrationLedger = new(new InMemoryCallStore());
    private static readonly NoeEventRuntime DefaultRegistrar = new(RegistrationBridge, RegistrationLedger);

    /// <summary>Compile a registered handler version's script (cached by source digest).</summary>
    public static CompiledEventScript Compile(string source)
    {
        ArgumentNullException.ThrowIfNull(source);
        var digest = Hashing.Sha256Hex(source);
        if (Cache.TryGetValue(digest, out var cached))
        {
            return cached;
        }

        var compiled = EventScriptCompiler.Compile(source);
        if (Cache.Count >= MaxCachedScripts)
        {
            Cache.Clear();
        }

        return Cache.GetOrAdd(digest, compiled);
    }

    /// <summary>
    /// Collect registrations and pre-compiled scalar filters without any host call, cached per
    /// <c>(ScriptSha256, limits)</c> and bounded like a run by <paramref name="limits"/> (the executor's
    /// configured <see cref="DurableEventsOptions.Limits"/>; <see cref="EventRuntimeLimits.Default"/> when null): slices,
    /// statements, memory, CPU, <see cref="EventRuntimeLimits.MaxRegistrationTime"/> and cancellation (FX-EVSEC4 L1).
    /// </summary>
    public static CachedRegistrations GetRegistrations(CompiledEventScript script, EventRuntimeLimits? limits, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(script);
        cancellationToken.ThrowIfCancellationRequested();

        var effectiveLimits = limits ?? EventRuntimeLimits.Default;
        var key = new RegistrationCacheKey(script.ScriptSha256, effectiveLimits);
        if (RegistrationCache.TryGetValue(key, out var cached))
        {
            return cached;
        }

        var registrar = ReferenceEquals(effectiveLimits, EventRuntimeLimits.Default) || effectiveLimits == EventRuntimeLimits.Default
            ? DefaultRegistrar
            : new NoeEventRuntime(RegistrationBridge, RegistrationLedger, effectiveLimits);
        var registrations = registrar.Register(script, cancellationToken);
        var entry = new CachedRegistrations(registrations);
        if (RegistrationCache.Count >= MaxCachedRegistrations)
        {
            RegistrationCache.Clear();
        }

        return RegistrationCache.GetOrAdd(key, entry);
    }

    /// <inheritdoc cref="GetRegistrations"/>
    public static HandlerRegistrationSet Register(CompiledEventScript script, EventRuntimeLimits? limits, CancellationToken cancellationToken = default) =>
        GetRegistrations(script, limits, cancellationToken).Set;

    public static Sha256Digest ScriptDigest(CompiledEventScript script) => new(script.ScriptSha256);

    public static Sha256Digest ManifestDigest(CompiledEventScript script) => new(script.ManifestDigest);

    public static Sha256Digest ManifestDigest(HandlerMeta meta) => new(Hashing.CanonicalSha256Hex(meta.Raw));

    /// <summary>The seed V02 derives <c>Math.random</c> from (recorded on the run row for transparency).</summary>
    public static long Seed(HandlerRunId runId) =>
        BinaryPrimitives.ReadUInt32BigEndian(SHA256.HashData(Encoding.UTF8.GetBytes("noe-events-seed\0" + runId.Value)));

    private readonly record struct RegistrationCacheKey(string ScriptSha256, EventRuntimeLimits Limits);

    private sealed class RegistrationOnlyBridge : IEventHostBridge
    {
        public ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken) =>
            throw new InvalidOperationException("Registration never reaches the host.");
    }
}

/// <summary>Conversions between the contract envelope, the runtime envelope and the persisted event JSON.</summary>
internal static class EventDocuments
{
    public static EventEnvelope ToRuntime(NoeEventEnvelope envelope)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        return new EventEnvelope(envelope.EventId.Value, envelope.EventType, envelope.OccurredAt.ToUnixTimeMilliseconds(), ParsePayload(envelope.PayloadJson));
    }

    public static JsonObject ParsePayload(string? json)
    {
        if (string.IsNullOrWhiteSpace(json))
        {
            return [];
        }

        return JsonNode.Parse(json) as JsonObject ?? throw new ArgumentException("An event payload must be a JSON object.", nameof(json));
    }

    public static JsonObject ToJson(EventEnvelope envelope) => new()
    {
        ["id"] = envelope.Id,
        ["type"] = envelope.Type,
        ["occurredAtMs"] = envelope.OccurredAtMs,
        ["payload"] = envelope.Payload.DeepClone(),
    };

    public static string Serialize(EventEnvelope envelope)
    {
        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            WriteCanonicalEnvelope(writer, envelope);
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    /// <summary>Canonical JSON for a matched <c>events.waitFor</c> result (<c>{"event":…,"timedOut":false}</c>) without cloning the payload.</summary>
    public static string SerializeMatchedWaitResult(EventEnvelope envelope)
    {
        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WritePropertyName("event"u8);
            WriteCanonicalEnvelope(writer, envelope);
            writer.WriteBoolean("timedOut"u8, false);
            writer.WriteEndObject();
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    /// <summary>Materializes a <see cref="JsonDocument"/> for filter evaluation without cloning <see cref="EventEnvelope.Payload"/> or allocating an intermediate JSON string.</summary>
    public static JsonDocument ParseDocument(EventEnvelope envelope)
    {
        using var buffer = new PooledByteBufferWriter(512);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("id"u8, envelope.Id);
            writer.WriteString("type"u8, envelope.Type);
            writer.WriteNumber("occurredAtMs"u8, envelope.OccurredAtMs);
            writer.WritePropertyName("payload"u8);
            envelope.Payload.WriteTo(writer);
            writer.WriteEndObject();
        }

        var reader = new Utf8JsonReader(buffer.WrittenSpan);
        return JsonDocument.ParseValue(ref reader);
    }

    public static EventEnvelope Deserialize(string json)
    {
        var node = JsonNode.Parse(json) as JsonObject ?? throw new InvalidDataException("Invalid persisted event.");
        return new EventEnvelope(
            node["id"]!.GetValue<string>(),
            node["type"]!.GetValue<string>(),
            node["occurredAtMs"]!.GetValue<long>(),
            node["payload"] as JsonObject ?? []);
    }

    /// <summary>The serialization subject of an event: its PR, its branch or the event itself.</summary>
    public static string Subject(EventEnvelope envelope)
    {
        if (envelope.Payload["prNumber"] is JsonValue pr && pr.TryGetValue<double>(out var number))
        {
            return string.Create(CultureInfo.InvariantCulture, $"pr:{number}");
        }

        if (envelope.Payload["branch"] is JsonValue branch && branch.TryGetValue<string>(out var name) && name.Length > 0)
        {
            return "branch:" + name;
        }

        return "event:" + envelope.Id;
    }

    public static bool TryCompileFilter(JsonObject filter, string id, out CompiledFilterSet? compiled, out string? error)
    {
        using var buffer = new PooledByteBufferWriter(256);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            filter.WriteTo(writer);
        }

        var reader = new Utf8JsonReader(buffer.WrittenSpan);
        using var filterDocument = JsonDocument.ParseValue(ref reader);
        try
        {
            compiled = JsonPointerFilterEngine.CompileFromJsonObject(id, filterDocument.RootElement);
            error = null;
            return true;
        }
        catch (Exception ex) when (ex is ArgumentException or FormatException or JsonException or InvalidOperationException)
        {
            compiled = null;
            error = ex.Message;
            return false;
        }
    }

    /// <summary>Fast-path filter evaluation when per-rule diagnostics are not needed.</summary>
    public static bool EvaluateMatched(JsonObject? filter, JsonElement documentRoot, string id)
    {
        if (filter is null || filter.Count == 0)
        {
            return true;
        }

        return TryCompileFilter(filter, id, out var compiled, out _) && compiled!.Matches(documentRoot);
    }

    /// <summary>Fast-path filter evaluation when per-rule diagnostics are not needed.</summary>
    public static bool EvaluateMatched(JsonObject? filter, EventEnvelope envelope, string id)
    {
        if (filter is null || filter.Count == 0)
        {
            return true;
        }

        using var document = ParseDocument(envelope);
        return EvaluateMatched(filter, document.RootElement, id);
    }

    /// <summary>Evaluate a JSON-Pointer scalar filter (the V01 engine) against an event document, rule by rule.</summary>
    public static (bool Matched, IReadOnlyList<(string Pointer, bool Matched, string? Actual)> Rules) Evaluate(JsonObject? filter, EventEnvelope envelope, string id)
    {
        if (filter is null || filter.Count == 0)
        {
            return (true, []);
        }

        if (!TryCompileFilter(filter, id, out var compiled, out var error))
        {
            return (false, [(string.Empty, false, error)]);
        }

        using var document = ParseDocument(envelope);
        var rules = new List<(string, bool, string?)>(compiled!.Count);
        var all = true;
        foreach (var rule in compiled.Rules)
        {
            var matched = rule.Matches(document.RootElement);
            all &= matched;
            var actual = rule.TryEvaluate(document.RootElement, out var value) ? value.GetRawText() : null;
            rules.Add((rule.RawPointer, matched, actual));
        }

        return (all, rules);
    }

    private static void WriteCanonicalEnvelope(Utf8JsonWriter writer, EventEnvelope envelope)
    {
        writer.WriteStartObject();
        writer.WriteString("id"u8, envelope.Id);
        writer.WriteNumber("occurredAtMs"u8, envelope.OccurredAtMs);
        writer.WritePropertyName("payload"u8);
        Hashing.WriteCanonical(writer, envelope.Payload);
        writer.WriteString("type"u8, envelope.Type);
        writer.WriteEndObject();
    }
}
