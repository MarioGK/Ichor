using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Events.Bus;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Execution;

/// <summary>
/// Durable <c>@noe/events</c> handler execution (packet V03, plan §16.4–§16.7, §6.4). Wraps V02's
/// <see cref="NoeEventRuntime"/> with:
/// <list type="bullet">
/// <item>the D07 <see cref="IExecutionLedger"/> through <see cref="LedgerCallStore"/>, so completed calls replay after a
/// crash with zero duplicate host calls and a changed replay is interrupted with zero second effect;</item>
/// <item>handler version pinning: each run pins its <see cref="HandlerVersionId"/>, script, manifest and policy digests
/// at start, so a new or updated handler version never mutates an in-flight or suspended run;</item>
/// <item><see cref="IPolicyEngine.AuthorizeHandlerAsync"/> before every dispatched host call;</item>
/// <item>the D05 <see cref="INoeQueue"/>: <c>handler_runs</c> items on the <c>run</c>/<c>resume</c> lanes ordered by
/// <c>handler:{handlerId}:{subject}</c>, and one-shot <c>events.waitFor</c> deadline items;</item>
/// <item>persistent <c>events.waitFor</c> subscriptions resumed by a matching event or by their timeout;</item>
/// <item>the dry-run and read-only replay debugger (see <c>DurableHandlerExecutor.Debugger.cs</c>).</item>
/// </list>
/// </summary>
public sealed partial class DurableHandlerExecutor : IEventHandlerRuntime
{
    private const int MaxErrorLength = 2000;
    private const string TimedOutResult = """{"timedOut":true}""";

    private readonly IExecutionLedger _ledger;
    private readonly INoeQueue _queue;
    private readonly IPolicyEngine _policy;
    private readonly IHandlerRegistryStore _registry;
    private readonly IHandlerRunStore _runs;
    private readonly IWaitSubscriptionStore _waits;
    private readonly IEventHostBridge _effects;
    private readonly IHandlerPolicyDigestSource _policyDigests;
    private readonly ILedgerCallReader? _callReader;
    private readonly DurableEventsOptions _options;
    private readonly TimeProvider _time;

    public DurableHandlerExecutor(
        IExecutionLedger ledger,
        INoeQueue queue,
        IPolicyEngine policy,
        IHandlerRegistryStore registry,
        IHandlerRunStore runs,
        IWaitSubscriptionStore waits,
        IEventHostBridge effects,
        IHandlerPolicyDigestSource? policyDigests = null,
        ILedgerCallReader? callReader = null,
        DurableEventsOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _ledger = ledger ?? throw new ArgumentNullException(nameof(ledger));
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _policy = policy ?? throw new ArgumentNullException(nameof(policy));
        _registry = registry ?? throw new ArgumentNullException(nameof(registry));
        _runs = runs ?? throw new ArgumentNullException(nameof(runs));
        _waits = waits ?? throw new ArgumentNullException(nameof(waits));
        _effects = effects ?? throw new ArgumentNullException(nameof(effects));
        _policyDigests = policyDigests ?? new ManifestPolicyDigestSource();
        _callReader = callReader;
        _options = options ?? new DurableEventsOptions();
        _options.Validate();
        _time = timeProvider ?? TimeProvider.System;
    }

    public IHandlerRegistryStore Registry => _registry;

    public IHandlerRunStore Runs => _runs;

    public IWaitSubscriptionStore Waits => _waits;

    private long NowMs => _time.GetUtcNow().ToUnixTimeMilliseconds();

    private AuthorityTerm CurrentTerm => _options.CurrentTerm?.Invoke() ?? default;

    // ---- Handler registry ------------------------------------------------------------------------------------------

    /// <summary>
    /// Compile and register an immutable handler version. With <paramref name="activate"/> it becomes the handler's
    /// active version (new events run on it; in-flight runs keep their pinned version); otherwise it stays
    /// <see cref="EventHandlerStatus.ApprovalRequired"/> (inactive until approved).
    /// </summary>
    public async ValueTask<HandlerVersionRecord> PublishVersionAsync(
        HandlerId handlerId,
        ProjectId projectId,
        string scriptSource,
        bool activate = true,
        HandlerVersionId? versionId = null,
        EventHandlerSource source = EventHandlerSource.Repository,
        CancellationToken ct = default)
    {
        var status = activate ? EventHandlerStatus.Active : EventHandlerStatus.ApprovalRequired;
        var record = HandlerVersionRecord.FromScript(handlerId, versionId ?? HandlerVersionId.New(), projectId, scriptSource, status, _time.GetUtcNow(), source, _options.Limits, ct);
        await _registry.RegisterVersionAsync(record, ct).ConfigureAwait(false);
        if (activate)
        {
            await _registry.ActivateAsync(record.VersionId, ct).ConfigureAwait(false);
        }

        return await _registry.GetVersionAsync(record.VersionId, ct).ConfigureAwait(false) ?? record;
    }

    public async ValueTask<EventHandlerDescriptor?> GetHandlerAsync(HandlerVersionId versionId, CancellationToken ct = default) =>
        (await _registry.GetVersionAsync(versionId, ct).ConfigureAwait(false))?.ToDescriptor();

    /// <summary>One descriptor per handler of the project: its active version, else its latest version.</summary>
    public async ValueTask<IReadOnlyList<EventHandlerDescriptor>> ListHandlersAsync(ProjectId projectId, CancellationToken ct = default)
    {
        var versions = await _registry.ListVersionsAsync(projectId, ct).ConfigureAwait(false);
        var list = new List<EventHandlerDescriptor>();
        foreach (var group in versions.GroupBy(static v => v.HandlerId))
        {
            var active = await _registry.GetActiveVersionAsync(group.Key, ct).ConfigureAwait(false);
            list.Add((active ?? group.MaxBy(static v => v.Version)!).ToDescriptor());
        }

        return list;
    }

    public async ValueTask<EventHandlerRunRecord?> GetRunAsync(HandlerRunId runId, CancellationToken ct = default) =>
        (await _runs.GetAsync(runId, ct).ConfigureAwait(false))?.ToRecord();

    // ---- Scheduling ------------------------------------------------------------------------------------------------

    /// <summary>
    /// Admit <paramref name="envelope"/> for handler version <paramref name="versionId"/>: persist a <c>queued</c> run
    /// and enqueue it on <c>handler_runs</c>/<c>run</c>. Returns the first run, or a non-persisted <c>Skipped</c> record
    /// when no registration reacts to the event. Execution happens when the queue item is processed
    /// (<see cref="ProcessPendingAsync"/> / <see cref="ProcessLeaseAsync"/>).
    /// </summary>
    public async ValueTask<EventHandlerRunRecord> RunAsync(HandlerVersionId versionId, NoeEventEnvelope envelope, CancellationToken ct = default)
    {
        var runs = await ScheduleAsync(versionId, envelope, null, ct).ConfigureAwait(false);
        if (runs.Count > 0)
        {
            return runs[0];
        }

        var version = await _registry.GetVersionAsync(versionId, ct).ConfigureAwait(false);
        var now = _time.GetUtcNow();
        return new EventHandlerRunRecord(
            HandlerRunId.New(), version?.HandlerId ?? new HandlerId("unknown"), versionId, envelope.EventId, envelope.ProjectId,
            EventHandlerRunStatus.Skipped, CurrentTerm, 0, 0, 0, 0, now, now, "NoMatchingRegistration",
            $"No registration of handler version '{versionId.Value}' reacts to '{envelope.EventType}'.");
    }

    /// <summary>Admit an event for every matching registration of a handler version (one durable run each).</summary>
    public ValueTask<IReadOnlyList<EventHandlerRunRecord>> ScheduleAsync(
        HandlerVersionId versionId, NoeEventEnvelope envelope, string? subject = null, CancellationToken ct = default) =>
        ScheduleAsync(versionId, envelope, subject, runIdFor: null, ct);

    /// <param name="runIdFor">The id of the run admitted for a registration; <c>null</c> mints a new one. A deterministic
    /// id makes admission idempotent: a repeat creates nothing and re-enqueues nothing (both are keyed by the id).</param>
    private async ValueTask<IReadOnlyList<EventHandlerRunRecord>> ScheduleAsync(
        HandlerVersionId versionId, NoeEventEnvelope envelope, string? subject, Func<EventRegistration, HandlerRunId>? runIdFor, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        var version = await _registry.GetVersionAsync(versionId, ct).ConfigureAwait(false)
            ?? throw new KeyNotFoundException($"Unknown handler version '{versionId.Value}'.");
        if (envelope.Routing == EventRouting.Ignore)
        {
            return [];
        }

        var evt = EventDocuments.ToRuntime(envelope);
        var script = ExecutionScripts.Compile(version.ScriptSource);
        var scriptDigest = ExecutionScripts.ScriptDigest(script);
        if (scriptDigest != version.ScriptDigest)
        {
            throw new HandlerVersionDriftException(versionId, "ScriptDigest", version.ScriptDigest.Value, scriptDigest.Value);
        }

        var matched = Match(script, evt, _options.Limits, ct);
        if (matched.Count == 0)
        {
            return [];
        }

        var subjectValue = subject ?? EventDocuments.Subject(evt);
        var manifestDigest = ExecutionScripts.ManifestDigest(script.Meta);
        var now = NowMs;
        HandlerRunState NewRun(EventRegistration registration, Sha256Digest policyDigest)
        {
            var runId = runIdFor?.Invoke(registration) ?? HandlerRunId.New();
            return new HandlerRunState
            {
                RunId = runId,
                HandlerId = version.HandlerId,
                VersionId = version.VersionId,
                ProjectId = version.ProjectId,
                EventId = envelope.EventId,
                EventType = evt.Type,
                EventJson = EventDocuments.Serialize(evt),
                HandlerIndex = registration.Index,
                Subject = subjectValue,
                OrderingKey = HandlerRunQueue.OrderingKey(version.HandlerId, subjectValue),
                Status = EventHandlerRunStatus.Queued,
                ScriptDigest = scriptDigest,
                ManifestDigest = manifestDigest,
                PolicyDigest = policyDigest,
                ClockMs = now,
                Seed = ExecutionScripts.Seed(runId),
                AuthorityTerm = CurrentTerm,
                StartedAtMs = now,
                UpdatedAtMs = now,
            };
        }

        if (!version.IsRunnable)
        {
            // Visible, never queued: an inactive (unapproved, disabled) version blocks cleanly.
            var code = HandlerPolicy.InactiveCode(version.Status);
            var skipped = NewRun(matched[0], version.ManifestDigest) with
            {
                Status = EventHandlerRunStatus.Skipped,
                ErrorCode = code,
                ErrorMessage = $"{code}: handler version '{version.VersionId.Value}' is {version.Status}; no host call was made.",
                CompletedAtMs = now,
            };
            await _runs.CreateAsync(skipped, ct).ConfigureAwait(false);
            return [skipped.ToRecord()];
        }

        var policyDigest = await _policyDigests.GetPolicyDigestAsync(version, ct).ConfigureAwait(false);
        var records = new List<EventHandlerRunRecord>(matched.Count);
        foreach (var registration in matched)
        {
            var run = NewRun(registration, policyDigest);
            if (!await _runs.CreateAsync(run, ct).ConfigureAwait(false))
            {
                // A deterministic id admitted before (a redelivered router dispatch): never a second run. Its item is
                // enqueued again only while the run is still Queued (a crash between creating and enqueueing it); the
                // queue dedupes the key, and a run that already started is left to its own items.
                run = await _runs.GetAsync(run.RunId, ct).ConfigureAwait(false) ?? run;
                if (run.Status != EventHandlerRunStatus.Queued)
                {
                    records.Add(run.ToRecord());
                    continue;
                }
            }

            await EnqueueAsync(run, HandlerRunQueue.RunLane, HandlerRunQueue.RunKey(run.RunId), null, null, ct).ConfigureAwait(false);
            records.Add(run.ToRecord());
        }

        return records;
    }

    private static List<EventRegistration> Match(CompiledEventScript script, EventEnvelope evt, EventRuntimeLimits limits, CancellationToken ct)
    {
        var matched = new List<EventRegistration>();
        foreach (var registration in ExecutionScripts.Register(script, limits, ct).For(evt.Type))
        {
            if (string.Equals(registration.Routing, "react", StringComparison.Ordinal)
                && EventDocuments.Evaluate(registration.Filter, evt, "registration-" + registration.Index.ToString(System.Globalization.CultureInfo.InvariantCulture)).Matched)
            {
                matched.Add(registration);
            }
        }

        return matched;
    }

    private ValueTask<EnqueueResult> EnqueueAsync(HandlerRunState run, string lane, string idempotencyKey, string? waitId, DateTimeOffset? notBefore, CancellationToken ct)
    {
        var payload = new JsonObject
        {
            ["kind"] = lane,
            ["lane"] = lane,
            ["handlerRunId"] = run.RunId.Value,
            ["handlerId"] = run.HandlerId.Value,
            ["handlerVersionId"] = run.VersionId.Value,
        };
        if (waitId is not null)
        {
            payload["waitId"] = waitId;
        }

        return _queue.EnqueueAsync(HandlerRunQueue.Name, new EnqueueRequest
        {
            PayloadJson = Hashing.CanonicalJson(payload),
            IdempotencyKey = idempotencyKey,
            // Deadline items carry no ordering key: a pending timeout must never block its handler's FIFO.
            OrderingKey = lane == HandlerRunQueue.WaitTimeoutLane ? null : run.OrderingKey,
            Lane = HandlerRunQueue.Physical(lane),
            NotBefore = notBefore,
            MaxAttempts = _options.MaxQueueAttempts,
            AuthorityTerm = run.AuthorityTerm,
            CorrelationId = run.RunId.Value,
        }, ct);
    }

    // ---- Queue processing ------------------------------------------------------------------------------------------

    /// <summary>
    /// Drain visible <c>handler_runs</c> items (wait timeouts, then resumes, then runs) one at a time, honoring the
    /// per-ordering-key FIFO. Returns the number of this executor's items processed: a foreign item another consumer
    /// owns is released for it (<see cref="HandlerLeaseOutcome.Released"/>) and not counted, though it still counts
    /// towards <paramref name="maxItems"/> leases taken.
    /// </summary>
    public async ValueTask<int> ProcessPendingAsync(int maxItems = 256, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxItems, 1);
        string[] lanes = [HandlerRunQueue.WaitTimeoutLane, HandlerRunQueue.ResumeLane, HandlerRunQueue.RunLane];
        var processed = 0;
        var leased = 0;
        while (leased < maxItems)
        {
            var progressed = false;
            foreach (var lane in lanes)
            {
                if (leased >= maxItems)
                {
                    break;
                }

                var leases = await _queue.DequeueAsync(HandlerRunQueue.Name, HandlerRunQueue.Physical(lane), 1, _options.LeaseVisibility, ct).ConfigureAwait(false);
                foreach (var lease in leases)
                {
                    var outcome = await ProcessLeaseAsync(lease, ct).ConfigureAwait(false);
                    leased++;
                    progressed = true;
                    if (outcome != HandlerLeaseOutcome.Released)
                    {
                        processed++;
                    }
                }
            }

            if (!progressed)
            {
                break;
            }
        }

        return processed;
    }

    /// <summary>
    /// Process one leased <c>handler_runs</c> item and acknowledge it (or release it for a retry). A V01 router dispatch
    /// (<see cref="HandlerDispatchPayload"/>: no <c>kind</c>, a <c>subscriptionId</c>, a <c>versionId</c> and its
    /// <c>events</c>) is admitted: each event is scheduled on the dispatched version under run ids derived from the
    /// dispatch, so a redelivered dispatch admits nothing twice (<see cref="HandlerLeaseOutcome.Admitted"/>). Any other
    /// item that is not this executor's (no recognized <c>kind</c>: another consumer shares the queue) is never
    /// acknowledged: it is released with <see cref="DurableEventsOptions.ForeignItemRetryAfter"/> for its owner
    /// (<see cref="HandlerLeaseOutcome.Released"/>). One that cannot be read at all (not a JSON object, or one of this
    /// executor's kinds without its id) is dead-lettered at once (<see cref="HandlerLeaseOutcome.DeadLettered"/>).
    /// </summary>
    public async ValueTask<HandlerLeaseOutcome> ProcessLeaseAsync(QueueLease lease, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(lease);
        var item = HandlerRunItem.Parse(lease.PayloadJson);
        switch (item.Kind)
        {
            case HandlerRunItemKind.Foreign:
                await _queue.NackAsync(lease, new QueueFailure(
                    "not a durable handler executor item; released for the consumer that owns it", "ForeignItem",
                    RetryAfter: _options.ForeignItemRetryAfter), CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.Released;

            case HandlerRunItemKind.Malformed:
                await _queue.NackAsync(lease, new QueueFailure(
                    item.Problem ?? "malformed handler_runs item", "MalformedItem", Permanent: true), CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.DeadLettered;
        }

        HandlerDispatchPayload? dispatch = null;
        if (item.Kind == HandlerRunItemKind.Dispatch)
        {
            try
            {
                dispatch = JsonSerializer.Deserialize<HandlerDispatchPayload>(lease.PayloadJson, NoeJsonConventions.Options);
            }
            catch (Exception ex) when (ex is JsonException or ArgumentException or NotSupportedException)
            {
                dispatch = null;
            }

            if (dispatch?.Events is null || dispatch.Events.Any(static e => e is null))
            {
                await _queue.NackAsync(lease, new QueueFailure(
                    "a router dispatch item that cannot be read", "MalformedItem", Permanent: true), CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.DeadLettered;
            }
        }

        HandlerLeaseOutcome outcome;
        string? retryReason = null;
        var executedRun = item.Kind is HandlerRunItemKind.Run or HandlerRunItemKind.Resume ? item.RunId : null;
        try
        {
            outcome = item.Kind switch
            {
                HandlerRunItemKind.Run => await ExecuteRunAsync(item.RunId!.Value, resume: false, ct).ConfigureAwait(false),
                HandlerRunItemKind.Resume => await ExecuteRunAsync(item.RunId!.Value, resume: true, ct).ConfigureAwait(false),
                HandlerRunItemKind.Dispatch => await AdmitDispatchAsync(lease, dispatch!, ct).ConfigureAwait(false),
                _ => await FireWaitTimeoutAsync(item.WaitId!, ct).ConfigureAwait(false),
            };
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            try
            {
                if (executedRun is { } cancelledRun && lease.Attempt >= lease.MaxAttempts)
                {
                    // The queue dead-letters the item on this nack too (attempts >= max_attempts): a shutdown during the
                    // last attempt must stop the run visibly, never leave it Running with nothing to move it (FX-EVSEC3 M2,
                    // the RNEW4-M13 rule). The interruption is written with CancellationToken.None so it persists.
                    await InterruptExhaustedRunAsync(cancelledRun, ExhaustedItemMessage(lease.Attempt,
                        "cancelled: the host stopped during the item's last attempt")).ConfigureAwait(false);
                }
            }
            finally
            {
                await _queue.NackAsync(lease, new QueueFailure("cancelled", "Cancelled", RetryAfter: TimeSpan.Zero), CancellationToken.None).ConfigureAwait(false);
            }

            throw;
        }
        catch (Exception ex)
        {
            outcome = HandlerLeaseOutcome.Retrying;
            retryReason = Truncate(ex.GetType().Name + ": " + ex.Message);
        }

        if (outcome == HandlerLeaseOutcome.Retrying)
        {
            var failure = new QueueFailure(retryReason ?? "infrastructure fault; the retry replays recorded calls", "InfrastructureFault", RetryAfter: _options.RetryAfter);
            try
            {
                if (executedRun is { } runId && lease.Attempt >= lease.MaxAttempts)
                {
                    // The queue dead-letters this item now: stop the run visibly rather than leave it Running (RNEW4-M13).
                    await InterruptExhaustedRunAsync(runId, ExhaustedItemMessage(lease.Attempt, retryReason)).ConfigureAwait(false);
                    outcome = HandlerLeaseOutcome.Interrupted;
                }
            }
            finally
            {
                await _queue.NackAsync(lease, failure, CancellationToken.None).ConfigureAwait(false);
            }
        }
        else
        {
            await _queue.AckAsync(lease, CancellationToken.None).ConfigureAwait(false);
        }

        return outcome;
    }

    private static string ExhaustedItemMessage(int attempts, string? lastError) => string.Create(CultureInfo.InvariantCulture,
        $"RetriesExhausted: the run's queue item failed {attempts} attempt(s) and was dead-lettered; the run was stopped and needs you. Last error: {lastError ?? "infrastructure fault"}");

    /// <summary>Stop a non-terminal run as <c>Interrupted</c>/<c>RetriesExhausted</c> (written with <see cref="CancellationToken.None"/>).</summary>
    private async ValueTask<bool> InterruptExhaustedRunAsync(HandlerRunId runId, string message)
    {
        var run = await _runs.GetAsync(runId, CancellationToken.None).ConfigureAwait(false);
        if (run is null || run.IsTerminal)
        {
            return false;
        }

        var now = NowMs;
        await _runs.UpdateAsync(run with
        {
            Status = EventHandlerRunStatus.Interrupted,
            ErrorCode = "RetriesExhausted",
            ErrorMessage = Truncate(message),
            CompletedAtMs = now,
            UpdatedAtMs = now,
        }, CancellationToken.None).ConfigureAwait(false);
        return true;
    }

    /// <summary>
    /// Admit a V01 router dispatch (L2): schedule each of its events on the dispatched version. A run's id is derived from
    /// the dispatch item, the event and the registration, so a redelivered or retried dispatch finds its runs already
    /// created and their run items already enqueued instead of admitting them twice.
    /// </summary>
    private async ValueTask<HandlerLeaseOutcome> AdmitDispatchAsync(QueueLease lease, HandlerDispatchPayload dispatch, CancellationToken ct)
    {
        var dispatchKey = lease.IdempotencyKey ?? "item:" + lease.Id.ToString(CultureInfo.InvariantCulture);
        foreach (var envelope in dispatch.Events)
        {
            await ScheduleAsync(dispatch.VersionId, envelope, null, registration => DispatchRunId(dispatchKey, envelope.EventId, registration.Index), ct)
                .ConfigureAwait(false);
        }

        return HandlerLeaseOutcome.Admitted;
    }

    /// <summary>A deterministic (version 8) run id for one registration of one event of one router dispatch.</summary>
    internal static HandlerRunId DispatchRunId(string dispatchKey, EventId eventId, int registrationIndex)
    {
        Span<byte> hash = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(string.Create(CultureInfo.InvariantCulture,
            $"noe-dispatch-run\0{dispatchKey}\0{eventId.Value}\0{registrationIndex}")), hash);
        hash[6] = (byte)((hash[6] & 0x0F) | 0x80);
        hash[8] = (byte)((hash[8] & 0x3F) | 0x80);
        return new HandlerRunId(new Guid(hash[..16], bigEndian: true).ToString("D"));
    }

    private async ValueTask<HandlerLeaseOutcome> ExecuteRunAsync(HandlerRunId runId, bool resume, CancellationToken ct)
    {
        var run = await _runs.GetAsync(runId, ct).ConfigureAwait(false);
        if (run is null || run.IsTerminal || (!resume && run.Status == EventHandlerRunStatus.Waiting))
        {
            return HandlerLeaseOutcome.Ignored;
        }

        var version = await _registry.GetVersionAsync(run.VersionId, ct).ConfigureAwait(false);
        if (version is null)
        {
            return await FinishAsync(run, EventHandlerRunStatus.Interrupted, "HandlerMissing", $"Pinned handler version '{run.VersionId.Value}' no longer exists.", ct).ConfigureAwait(false);
        }

        // Version pinning: the run executes exactly the script and manifest it started with, or stops visibly.
        CompiledEventScript script;
        try
        {
            script = ExecutionScripts.Compile(version.ScriptSource);
        }
        catch (EventScriptCompileException ex)
        {
            var drift = new HandlerVersionDriftException(run.VersionId, "ScriptDigest", run.ScriptDigest.Value, Hashing.Sha256Hex(version.ScriptSource));
            return await FinishAsync(run, EventHandlerRunStatus.Interrupted, "HandlerVersionDrift", drift.Message + " " + ex.Message, ct).ConfigureAwait(false);
        }

        var scriptDigest = ExecutionScripts.ScriptDigest(script);
        if (scriptDigest != run.ScriptDigest)
        {
            var drift = new HandlerVersionDriftException(run.VersionId, "ScriptDigest", run.ScriptDigest.Value, scriptDigest.Value);
            return await FinishAsync(run, EventHandlerRunStatus.Interrupted, "HandlerVersionDrift", drift.Message, ct).ConfigureAwait(false);
        }

        var manifestDigest = ExecutionScripts.ManifestDigest(script.Meta);
        if (manifestDigest != run.ManifestDigest)
        {
            var drift = new HandlerVersionDriftException(run.VersionId, "ManifestDigest", run.ManifestDigest.Value, manifestDigest.Value);
            return await FinishAsync(run, EventHandlerRunStatus.Interrupted, "HandlerVersionDrift", drift.Message, ct).ConfigureAwait(false);
        }

        if (!version.IsRunnable)
        {
            var code = HandlerPolicy.InactiveCode(version.Status);
            return await FinishAsync(run, EventHandlerRunStatus.Failed, code, $"{code}: handler version '{version.VersionId.Value}' is {version.Status}; the run was stopped before its next host call.", ct).ConfigureAwait(false);
        }

        var policyDigest = await _policyDigests.GetPolicyDigestAsync(version, ct).ConfigureAwait(false);
        if (run.Attempt > 0 && policyDigest != run.PolicyDigest)
        {
            // A resume or retry runs under the policy the run pinned on its first execution, or stops visibly (RNEW4-L9).
            var drift = new HandlerVersionDriftException(run.VersionId, "PolicyDigest", run.PolicyDigest.Value, policyDigest.Value);
            return await FinishAsync(run, EventHandlerRunStatus.Interrupted, "HandlerVersionDrift", drift.Message, ct).ConfigureAwait(false);
        }

        var attempt = run.Attempt + 1;

        // The first execution pins the policy digest its ledger calls are recorded under (scheduling only proposed one).
        run = run with { Status = EventHandlerRunStatus.Running, Attempt = attempt, PolicyDigest = policyDigest, ErrorCode = null, ErrorMessage = null, UpdatedAtMs = NowMs };
        await _runs.UpdateAsync(run, ct).ConfigureAwait(false);

        var current = run;
        var store = new LedgerCallStore(_ledger, run.RunId, attempt, manifestDigest, policyDigest, _waits, _callReader,
            (record, token) => SuspendAsync(current, record, token), _time);
        var evt = EventDocuments.Deserialize(run.EventJson);
        var baseRef = evt.Payload["baseRef"] is JsonValue b && b.TryGetValue<string>(out var reference) ? reference : null;
        var bridge = new PolicyEnforcingBridge(run, _registry, _policy, _ledger, _queue, _effects, run.AuthorityTerm, baseRef);
        var runtime = new NoeEventRuntime(bridge, new DurableCallLedger(store, _time), _options.Limits);
        var result = await runtime.ExecuteAsync(script, new EventRunRequest
        {
            HandlerRunId = run.RunId.Value,
            HandlerIndex = run.HandlerIndex,
            Event = evt,
            Attempt = attempt,
            Clock = DateTimeOffset.FromUnixTimeMilliseconds(run.ClockMs),
            HandlerVersion = run.VersionId.Value,
            ManifestDigest = manifestDigest.Value,
            PolicyDigest = policyDigest.Value,
        }, ct).ConfigureAwait(false);

        return await CompleteAttemptAsync(run, result, store, ct).ConfigureAwait(false);
    }

    private async ValueTask<HandlerLeaseOutcome> CompleteAttemptAsync(HandlerRunState run, HandlerRunResult result, LedgerCallStore store, CancellationToken ct)
    {
        var usage = result.Usage;
        run = run with
        {
            HostCallsUsed = usage.HostCalls,
            CpuMs = run.CpuMs + (long)usage.CpuTime.TotalMilliseconds,
            WallMs = run.WallMs + (long)usage.WallTime.TotalMilliseconds,
            ResponseBytes = usage.ResponseBytes,
            UpdatedAtMs = NowMs,
        };

        switch (result.Status)
        {
            case HandlerRunStatus.Completed:
                await _runs.UpdateAsync(run with { Status = EventHandlerRunStatus.Completed, CompletedAtMs = NowMs }, CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.Completed;

            case HandlerRunStatus.Suspended:
                // The wait subscription and its deadline item were persisted before the engine was disposed.
                await _runs.UpdateAsync(run with { Status = EventHandlerRunStatus.Waiting }, CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.Waiting;

            case HandlerRunStatus.Interrupted:
            {
                var (code, message) = Describe(result.Error, store.Divergences);
                await _runs.UpdateAsync(run with { Status = EventHandlerRunStatus.Interrupted, ErrorCode = code, ErrorMessage = message, CompletedAtMs = NowMs }, CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.Interrupted;
            }

            default:
            {
                if (ct.IsCancellationRequested)
                {
                    await _runs.UpdateAsync(run, CancellationToken.None).ConfigureAwait(false);
                    throw new OperationCanceledException(ct);
                }

                if (IsInfrastructureFault(result.Error))
                {
                    // Not the script's fault: keep the run, release the item; the retry replays recorded calls.
                    await _runs.UpdateAsync(run with { ErrorCode = "InfrastructureFault", ErrorMessage = Truncate(result.Error!.GetType().Name + ": " + result.Error.Message) }, CancellationToken.None).ConfigureAwait(false);
                    return HandlerLeaseOutcome.Retrying;
                }

                var (code, message) = Describe(result.Error, store.Divergences);
                await _runs.UpdateAsync(run with { Status = EventHandlerRunStatus.Failed, ErrorCode = code, ErrorMessage = message, CompletedAtMs = NowMs }, CancellationToken.None).ConfigureAwait(false);
                return HandlerLeaseOutcome.Failed;
            }
        }
    }

    private async ValueTask<HandlerLeaseOutcome> FinishAsync(HandlerRunState run, EventHandlerRunStatus status, string code, string message, CancellationToken ct)
    {
        await _runs.UpdateAsync(run with { Status = status, ErrorCode = code, ErrorMessage = Truncate(message), CompletedAtMs = NowMs, UpdatedAtMs = NowMs }, ct).ConfigureAwait(false);
        return status == EventHandlerRunStatus.Interrupted ? HandlerLeaseOutcome.Interrupted : HandlerLeaseOutcome.Failed;
    }

    /// <summary>Script and policy failures are terminal; anything else (I/O, a crashed bridge, …) is retried by replay.</summary>
    private static bool IsInfrastructureFault(Exception? error) =>
        error is not null and not (NoeEventsException or Jint.JintException or OperationCanceledException);

    private static (string? Code, string? Message) Describe(Exception? error, IReadOnlyList<LedgerDivergence> divergences)
    {
        if (error is null)
        {
            return (null, null);
        }

        var code = error switch
        {
            ReplayDivergenceException => "ReplayMismatch",
            CallInterruptedException => "UncertainEffect",
            DrainTimeoutException => "DrainTimedOut",
            HandlerVersionDriftException => "HandlerVersionDrift",
            WaitResultRejectedException => "WaitResultRejected",
            HandlerPolicyDeniedException denied => denied.Code,
            CapabilityDeniedException => "CapabilityDenied",
            ReservedNamespaceException => "ReservedNamespace",
            DuplicateStepKeyException => "DuplicateStepKey",
            ResourceLimitExceededException limit => "ResourceLimit:" + limit.Limit,
            RegistrationSideEffectException => "RegistrationPhase",
            FacadeCallException => "FacadeCall",
            EventScriptCompileException => "ScriptCompile",
            Jint.JintException => "ScriptError",
            _ => "Failed",
        };
        var message = error.Message;
        if (error is ReplayDivergenceException divergence
            && divergences.FirstOrDefault(d => d.StepKey == divergence.StepKey && d.ItemKey == divergence.ItemKey) is { } detail)
        {
            var item = detail.ItemKey is null ? string.Empty : $" item '{detail.ItemKey}'";
            message = $"ReplayMismatchError: step '{detail.StepKey}'{item} diverged from its recorded call ({string.Join(", ", detail.ChangedFields)} changed); no second effect was produced.";
        }

        return (code, Truncate(message));
    }

    private static string Truncate(string text) => text.Length <= MaxErrorLength ? text : text[..MaxErrorLength];

    // ---- Persistent waits ------------------------------------------------------------------------------------------

    /// <summary>Called by <see cref="LedgerCallStore"/> when V02 suspends on <c>events.waitFor</c>: persist the wait.</summary>
    private async ValueTask SuspendAsync(HandlerRunState run, CallRecord record, CancellationToken ct)
    {
        var spec = record.Wait ?? throw new InvalidOperationException("A waiting call needs its wait specification.");
        var identity = LedgerCallStore.LedgerIdentity(run.RunId, spec.StepKey, spec.ItemKey);

        // The run's recorded clock is its schedule time, pinned for deterministic replay; the deadline is measured from
        // the real instant the wait starts (RNEW4-H5). The first insert wins by wait_key, so a replay that reaches an
        // already-persisted wait keeps the deadline recorded when it first suspended.
        var now = NowMs;
        var subscription = await _waits.AddAsync(new WaitSubscription
        {
            WaitId = Guid.CreateVersion7().ToString("D"),
            WaitKey = WaitSubscription.KeyFor(identity),
            HandlerRunId = run.RunId,
            HandlerId = run.HandlerId,
            ProjectId = run.ProjectId,
            CallIdentity = identity,
            StepKey = spec.StepKey,
            ItemKey = spec.ItemKey,
            EventType = spec.EventType,
            Predicate = spec.Filter?.DeepClone() as JsonObject,
            TimeoutSeconds = spec.TimeoutSeconds,
            TimeoutAtMs = WaitDeadlineAtMs(now, spec.TimeoutSeconds),
            AuthorityTerm = run.AuthorityTerm,
            CreatedAtMs = now,
        }, ct).ConfigureAwait(false);

        if (subscription.State == WaitSubscriptionState.Waiting)
        {
            await ScheduleTimeoutAsync(run, subscription, ct).ConfigureAwait(false);
        }
        else if (subscription.IsResolved)
        {
            // Resolved before this attempt re-reached the call (external RegisterWaitAsync): settle and resume again. A
            // refused result fails this attempt terminally (the caller records the run's outcome).
            await SettleResolvedWaitAsync(subscription, ct, insideAttempt: true).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// <paramref name="nowMs"/> + <paramref name="timeoutSeconds"/>, saturated at the latest instant a
    /// <see cref="DateTimeOffset"/> (and so the deadline queue item) can hold instead of overflowing.
    /// </summary>
    internal static long WaitDeadlineAtMs(long nowMs, long timeoutSeconds)
    {
        var latest = DateTimeOffset.MaxValue.ToUnixTimeMilliseconds();
        if (timeoutSeconds <= 0)
        {
            return Math.Min(nowMs, latest);
        }

        return nowMs >= latest || timeoutSeconds > (latest - nowMs) / 1000 ? latest : nowMs + (timeoutSeconds * 1000L);
    }

    private ValueTask<EnqueueResult> ScheduleTimeoutAsync(HandlerRunState run, WaitSubscription subscription, CancellationToken ct) =>
        EnqueueAsync(run, HandlerRunQueue.WaitTimeoutLane, subscription.TimeoutIdempotencyKey, subscription.WaitId,
            DateTimeOffset.FromUnixTimeMilliseconds(subscription.TimeoutAtMs), ct);

    /// <summary>
    /// Resolve every waiting <c>events.waitFor</c> of the event's project whose type and JSON-Pointer predicate match:
    /// record the event as the wait's result, cancel its timeout item and enqueue <c>handler_runs</c>/<c>resume</c>.
    /// Returns the resolved wait ids.
    /// </summary>
    public async ValueTask<IReadOnlyList<string>> NotifyEventAsync(NoeEventEnvelope envelope, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        var evt = EventDocuments.ToRuntime(envelope);
        var resolved = new List<string>();
        var now = NowMs;
        foreach (var subscription in await _waits.ListWaitingAsync(envelope.EventType, ct).ConfigureAwait(false))
        {
            if (subscription.ProjectId != envelope.ProjectId
                || !EventDocuments.Evaluate(subscription.Predicate, evt, subscription.WaitKey).Matched)
            {
                continue;
            }

            if (now >= subscription.TimeoutAtMs)
            {
                // Expired wait cannot match a late event; resolve consistently as timed out (RMERGE-M5).
                await ResolveWaitAsync(subscription, WaitSubscriptionState.TimedOut, TimedOutResult, null, ct).ConfigureAwait(false);
                continue;
            }

            var result = Hashing.CanonicalJson(new JsonObject { ["timedOut"] = false, ["event"] = EventDocuments.ToJson(evt) });
            if (await ResolveWaitAsync(subscription, WaitSubscriptionState.Matched, result, envelope.EventId.Value, ct).ConfigureAwait(false))
            {
                resolved.Add(subscription.WaitId);
            }
        }

        return resolved;
    }

    /// <summary>
    /// Resolve the wait <paramref name="waitKey"/> (its <see cref="WaitSubscription.WaitKey"/> or its <c>stepKey</c>)
    /// of run <paramref name="runId"/> with an event or the timeout, and enqueue the resume.
    /// </summary>
    public async ValueTask<EventHandlerRunRecord> ResumeWaitAsync(HandlerRunId runId, string waitKey, NoeEventEnvelope? matchedEvent, bool timedOut, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrEmpty(waitKey);
        var subscription = await _waits.GetByKeyAsync(waitKey, ct).ConfigureAwait(false)
            ?? await _waits.GetByKeyAsync(WaitSubscription.KeyFor(LedgerCallStore.LedgerIdentity(runId, waitKey, null)), ct).ConfigureAwait(false);
        if (subscription is null || subscription.HandlerRunId != runId)
        {
            throw new KeyNotFoundException($"Run '{runId.Value}' has no wait '{waitKey}'.");
        }

        if (timedOut)
        {
            await ResolveWaitAsync(subscription, WaitSubscriptionState.TimedOut, TimedOutResult, null, ct).ConfigureAwait(false);
        }
        else
        {
            ArgumentNullException.ThrowIfNull(matchedEvent);
            var evt = EventDocuments.ToRuntime(matchedEvent);
            var result = Hashing.CanonicalJson(new JsonObject { ["timedOut"] = false, ["event"] = EventDocuments.ToJson(evt) });
            await ResolveWaitAsync(subscription, WaitSubscriptionState.Matched, result, matchedEvent.EventId.Value, ct).ConfigureAwait(false);
        }

        return (await _runs.GetAsync(runId, ct).ConfigureAwait(false) ?? throw new KeyNotFoundException($"Unknown handler run '{runId.Value}'.")).ToRecord();
    }

    /// <summary>Persist a wait for a run from the contract <see cref="WaitForSpec"/> and schedule its deadline item.</summary>
    public async ValueTask RegisterWaitAsync(HandlerRunId runId, WaitForSpec waitSpec, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(waitSpec);
        var run = await _runs.GetAsync(runId, ct).ConfigureAwait(false) ?? throw new KeyNotFoundException($"Unknown handler run '{runId.Value}'.");
        var stepKey = waitSpec.StepKey ?? waitSpec.WaitKey;
        var identity = LedgerCallStore.LedgerIdentity(runId, stepKey, waitSpec.ItemKey);
        JsonObject? predicate = null;
        if (waitSpec.Filters.Count > 0)
        {
            predicate = [];
            foreach (var filter in waitSpec.Filters)
            {
                predicate[filter.Pointer] = JsonNode.Parse(filter.ExpectedJson);
            }
        }

        var subscription = await _waits.AddAsync(new WaitSubscription
        {
            WaitId = Guid.CreateVersion7().ToString("D"),
            WaitKey = WaitSubscription.KeyFor(identity),
            HandlerRunId = runId,
            HandlerId = run.HandlerId,
            ProjectId = run.ProjectId,
            CallIdentity = identity,
            StepKey = stepKey,
            ItemKey = waitSpec.ItemKey,
            EventType = waitSpec.EventType,
            Predicate = predicate,
            TimeoutSeconds = (long)Math.Ceiling(waitSpec.Timeout.TotalSeconds),
            TimeoutAtMs = waitSpec.ExpiresAt.ToUnixTimeMilliseconds(),
            AuthorityTerm = run.AuthorityTerm,
            CreatedAtMs = NowMs,
        }, ct).ConfigureAwait(false);
        if (subscription.State == WaitSubscriptionState.Waiting)
        {
            await ScheduleTimeoutAsync(run, subscription, ct).ConfigureAwait(false);
        }
    }

    private async ValueTask<HandlerLeaseOutcome> FireWaitTimeoutAsync(string waitId, CancellationToken ct)
    {
        var subscription = await _waits.GetAsync(waitId, ct).ConfigureAwait(false);
        if (subscription is null)
        {
            return HandlerLeaseOutcome.Ignored;
        }

        if (subscription.State == WaitSubscriptionState.Waiting)
        {
            if (NowMs < subscription.TimeoutAtMs)
            {
                // Reject premature timeout delivery; leave the lease to retry at its deadline (RMERGE-M5).
                return HandlerLeaseOutcome.Retrying;
            }

            return await ResolveWaitAsync(subscription, WaitSubscriptionState.TimedOut, TimedOutResult, null, ct).ConfigureAwait(false)
                ? HandlerLeaseOutcome.WaitResolved
                : HandlerLeaseOutcome.Ignored;
        }

        if (subscription.IsResolved)
        {
            await SettleResolvedWaitAsync(subscription, ct).ConfigureAwait(false);
        }

        return HandlerLeaseOutcome.Ignored;
    }

    /// <summary>
    /// Compare-and-set the subscription, then settle it (ledger result, timeout cancel, resume). A secret-bearing result
    /// is never written to <c>wait_subscriptions.result_json</c>: the subscription stores
    /// <see cref="WaitResultGuard.RedactedResult"/> and settling stops the run with <c>WaitResultRejected</c>.
    /// </summary>
    private async ValueTask<bool> ResolveWaitAsync(WaitSubscription subscription, WaitSubscriptionState state, string resultJson, string? matchedEventId, CancellationToken ct)
    {
        var now = NowMs;
        var stored = WaitResultGuard.Sanitize(resultJson);
        if (!await _waits.TryResolveAsync(subscription.WaitId, state, stored, matchedEventId, now, ct).ConfigureAwait(false))
        {
            return false;
        }

        await SettleResolvedWaitAsync(subscription with { State = state, ResultJson = stored, MatchedEventId = matchedEventId, ResolvedAtMs = now }, ct).ConfigureAwait(false);
        return true;
    }

    /// <summary>
    /// Idempotent: record the wait's result in the ledger, cancel its timeout, enqueue the resume. When the ledger refuses
    /// the result (secret-bearing data, D07) the run stops terminally instead: outside an attempt it is failed here;
    /// inside one (<paramref name="insideAttempt"/>) <see cref="WaitResultRejectedException"/> fails that attempt.
    /// </summary>
    private async ValueTask SettleResolvedWaitAsync(WaitSubscription subscription, CancellationToken ct, bool insideAttempt = false)
    {
        if (!await TryCompleteWaitCallAsync(subscription, ct).ConfigureAwait(false))
        {
            await _queue.CancelByKeyAsync(HandlerRunQueue.Name, subscription.TimeoutIdempotencyKey, ct).ConfigureAwait(false);
            var rejected = new WaitResultRejectedException(subscription.StepKey, subscription.ItemKey);
            if (insideAttempt)
            {
                throw rejected;
            }

            var stopped = await _runs.GetAsync(subscription.HandlerRunId, ct).ConfigureAwait(false);
            if (stopped is { IsTerminal: false })
            {
                await FinishAsync(stopped, EventHandlerRunStatus.Failed, "WaitResultRejected", rejected.Message, ct).ConfigureAwait(false);
            }

            return;
        }

        if (subscription.State == WaitSubscriptionState.Matched)
        {
            await _queue.CancelByKeyAsync(HandlerRunQueue.Name, subscription.TimeoutIdempotencyKey, ct).ConfigureAwait(false);
        }

        var run = await _runs.GetAsync(subscription.HandlerRunId, ct).ConfigureAwait(false);
        if (run is { IsTerminal: false })
        {
            await EnqueueAsync(run, HandlerRunQueue.ResumeLane, HandlerRunQueue.ResumeKey(run.RunId, subscription.WaitId, run.Attempt), subscription.WaitId, null, ct).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Record a resolved wait's result on its begun <c>events.waitFor</c> ledger call. Returns <c>false</c> only when the
    /// result was refused (D07 rejects secret-bearing data, and a redacted subscription stored none): replaying could never settle the call, so the
    /// run must stop rather than retry. A missing call (a wait registered outside a script call: the resumed attempt
    /// settles it when it reaches the call) or an already-settled one is not a refusal (RNEW4-M12).
    /// </summary>
    private async ValueTask<bool> TryCompleteWaitCallAsync(WaitSubscription subscription, CancellationToken ct)
    {
        if (WaitResultGuard.IsRedacted(subscription.ResultJson))
        {
            // The result was refused before it was stored: the placeholder is never recorded as the call's result.
            return false;
        }

        try
        {
            await _ledger.CompleteCallAsync(subscription.CallIdentity, new CallResult(CallResultEnvelope.Ok(subscription.ResultJson)), ct).ConfigureAwait(false);
            return true;
        }
        catch (InvalidOperationException ex) when (LedgerRefusals.IsSecretRejection(ex))
        {
            return false;
        }
        catch (InvalidOperationException ex) when (LedgerRefusals.IsCallRefusal(ex))
        {
            // D07 refuses a missing or already-settled call (and a secret-request call) with this one message. With a
            // reader, tell those apart from a refusal positively: a begun call that is still open was refused.
            return await FindRecordedCallAsync(subscription.HandlerRunId, subscription.CallIdentity, ct).ConfigureAwait(false) is not { Completed: false };
        }

        // Anything else (a stopping writer's ChannelClosedException or ObjectDisposedException, a locked database, …) is
        // an infrastructure fault, not a refusal (FX-EVSEC3 L1): it propagates, the resolved wait keeps its result, and a
        // retry or RecoverAsync settles the still-open call later.
    }

    private async ValueTask<RecordedCall?> FindRecordedCallAsync(HandlerRunId runId, Noe.Primitives.CallIdentity identity, CancellationToken ct)
    {
        if (_callReader is null)
        {
            return null;
        }

        var calls = await _callReader.ListByRunAsync(runId, ct).ConfigureAwait(false);
        return calls.FirstOrDefault(c => c.Identity == identity);
    }

    // ---- Recovery --------------------------------------------------------------------------------------------------

    /// <summary>
    /// Idempotent startup recovery: re-enqueue queued runs and stale running runs, re-arm the deadline item of every
    /// waiting subscription and finish settling resolved waits whose run has not consumed them. Returns the number of
    /// items touched.
    /// </summary>
    public async ValueTask<int> RecoverAsync(CancellationToken ct = default)
    {
        var touched = 0;
        foreach (var run in await _runs.ListByStatusAsync(EventHandlerRunStatus.Queued, ct).ConfigureAwait(false))
        {
            await EnqueueAsync(run, HandlerRunQueue.RunLane, HandlerRunQueue.RunKey(run.RunId), null, null, ct).ConfigureAwait(false);
            touched++;
        }

        // A run left Running longer than a lease holds no live lease (the executor never extends one): its item was
        // either re-delivered or dead-lettered by lease expiry with nobody to notice (RNEW4-M13). A fresh item fenced
        // by the attempt number makes sure it moves on; it shares the run's ordering key, so it never executes beside a
        // re-delivered original, and an item processed after the run moved on is ignored.
        var staleBefore = NowMs - (long)_options.LeaseVisibility.TotalMilliseconds;
        foreach (var run in await _runs.ListByStatusAsync(EventHandlerRunStatus.Running, ct).ConfigureAwait(false))
        {
            if (run.UpdatedAtMs > staleBefore)
            {
                continue;
            }

            // Each recovery item is a fresh queue item with a fresh MaxQueueAttempts budget: without a run-level cap a
            // run that keeps crashing its host would be recovered forever (FX-EVSEC3 M3).
            var retries = await RetryAttemptsAsync(run, ct).ConfigureAwait(false);
            if (retries >= _options.MaxTotalAttempts)
            {
                var message = string.Create(CultureInfo.InvariantCulture,
                    $"RetriesExhausted: the run was executed {retries} time(s) outside resumes of a resolved wait (limit {_options.MaxTotalAttempts}) and was stopped instead of being recovered again; it needs you.");
                if (await InterruptExhaustedRunAsync(run.RunId, message).ConfigureAwait(false))
                {
                    touched++;
                }

                continue;
            }

            await EnqueueAsync(run, HandlerRunQueue.RunLane, HandlerRunQueue.RecoverKey(run.RunId, run.Attempt), null, null, ct).ConfigureAwait(false);
            touched++;
        }

        foreach (var subscription in await _waits.ListByStateAsync(WaitSubscriptionState.Waiting, ct).ConfigureAwait(false))
        {
            if (await _runs.GetAsync(subscription.HandlerRunId, ct).ConfigureAwait(false) is { IsTerminal: false } run)
            {
                await ScheduleTimeoutAsync(run, subscription, ct).ConfigureAwait(false);
                touched++;
            }
        }

        WaitSubscriptionState[] resolvedStates = [WaitSubscriptionState.Matched, WaitSubscriptionState.TimedOut];
        var resolved = new List<WaitSubscription>();
        foreach (var state in resolvedStates)
        {
            resolved.AddRange(await _waits.ListByStateAsync(state, ct).ConfigureAwait(false));
        }

        foreach (var group in resolved.GroupBy(static s => s.HandlerRunId))
        {
            if (await _runs.GetAsync(group.Key, ct).ConfigureAwait(false) is not { Status: EventHandlerRunStatus.Waiting })
            {
                continue;
            }

            var waitingOnAnother = (await _waits.ListByRunAsync(group.Key, ct).ConfigureAwait(false))
                .Any(static s => s.State == WaitSubscriptionState.Waiting);
            var latest = group.MaxBy(static s => (s.ResolvedAtMs ?? 0, s.CreatedAtMs));
            foreach (var subscription in group)
            {
                if (await NeedsSettlingAsync(subscription, waitingOnAnother, ReferenceEquals(subscription, latest), ct).ConfigureAwait(false))
                {
                    await SettleResolvedWaitAsync(subscription, ct).ConfigureAwait(false);
                    touched++;
                }
            }
        }

        return touched;
    }

    /// <summary>
    /// The run's executions that were not the resume of a resolved <c>events.waitFor</c>: its first execution,
    /// infrastructure retries and recoveries. A run legitimately resumes once per wait, so waits never count against
    /// <see cref="DurableEventsOptions.MaxTotalAttempts"/>.
    /// </summary>
    private async ValueTask<int> RetryAttemptsAsync(HandlerRunState run, CancellationToken ct)
    {
        var resolvedWaits = (await _waits.ListByRunAsync(run.RunId, ct).ConfigureAwait(false)).Count(static w => w.IsResolved);
        return Math.Max(0, run.Attempt - resolvedWaits);
    }

    /// <summary>
    /// Whether a resolved wait of a waiting run still needs settling (RNEW4-L10): its ledger call is still open, or the
    /// run waits on nothing else and this is its latest resolution (one resume replays every earlier one). A wait whose
    /// call is settled while the run already waits on a later one was consumed: re-enqueueing it on every restart would
    /// only replay the run again.
    /// </summary>
    private async ValueTask<bool> NeedsSettlingAsync(WaitSubscription subscription, bool waitingOnAnother, bool latest, CancellationToken ct)
    {
        if (_callReader is null)
        {
            // Without a ledger reader the call's state is unknown: settling is idempotent and the resume is deduplicated.
            return true;
        }

        var call = await FindRecordedCallAsync(subscription.HandlerRunId, subscription.CallIdentity, ct).ConfigureAwait(false);
        if (call is { Completed: false })
        {
            return true;
        }

        return !waitingOnAnother && latest;
    }
}
