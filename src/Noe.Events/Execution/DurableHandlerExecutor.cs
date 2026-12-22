using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Primitives;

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
        if (versions.Count == 0)
        {
            return [];
        }

        var activeByHandler = await _registry.ListActiveVersionsAsync(projectId, ct).ConfigureAwait(false);
        var latestByHandler = new Dictionary<HandlerId, HandlerVersionRecord>();
        var order = new List<HandlerId>();
        for (var i = 0; i < versions.Count; i++)
        {
            var version = versions[i];
            if (!latestByHandler.TryGetValue(version.HandlerId, out var current))
            {
                latestByHandler[version.HandlerId] = version;
                order.Add(version.HandlerId);
            }
            else if (version.Version > current.Version)
            {
                latestByHandler[version.HandlerId] = version;
            }
        }

        var list = new List<EventHandlerDescriptor>(order.Count);
        for (var i = 0; i < order.Count; i++)
        {
            var handlerId = order[i];
            var chosen = activeByHandler.TryGetValue(handlerId, out var active) ? active : latestByHandler[handlerId];
            list.Add(chosen.ToDescriptor());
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

        var cachedRegistrations = ExecutionScripts.GetRegistrations(script, _options.Limits, ct);
        var matched = Match(cachedRegistrations, evt);
        if (matched.Count == 0)
        {
            return [];
        }

        var subjectValue = subject ?? EventDocuments.Subject(evt);
        var manifestDigest = ExecutionScripts.ManifestDigest(script);
        var eventJson = EventDocuments.Serialize(evt);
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
                EventJson = eventJson,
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

    private static List<EventRegistration> Match(CachedRegistrations cached, EventEnvelope evt)
    {
        var indices = cached.IndicesFor(evt.Type);
        if (indices.IsEmpty)
        {
            return [];
        }

        var registrations = cached.Set.Registrations;
        var compiledFilters = cached.CompiledFilters;
        var filterErrors = cached.FilterErrors;
        JsonDocument? eventDoc = null;
        var matched = new List<EventRegistration>(indices.Length);
        try
        {
            for (var i = 0; i < indices.Length; i++)
            {
                var idx = indices[i];
                var registration = registrations[idx];
                if (!string.Equals(registration.Routing, "react", StringComparison.Ordinal))
                {
                    continue;
                }

                if (filterErrors[idx] is not null)
                {
                    continue;
                }

                if (compiledFilters[idx] is { } compiled)
                {
                    eventDoc ??= EventDocuments.ParseDocument(evt);
                    if (!compiled.Matches(eventDoc.RootElement))
                    {
                        continue;
                    }
                }

                matched.Add(registration);
            }
        }
        finally
        {
            eventDoc?.Dispose();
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
}
