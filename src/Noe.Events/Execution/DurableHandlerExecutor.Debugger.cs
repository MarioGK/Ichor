using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Events;
using Noe.Events.Catalog;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Primitives;
using LedgerCallIdentity = Noe.Primitives.CallIdentity;
using LedgerValidation = Noe.Contracts.Policy.StoredValidation;

namespace Noe.Events.Execution;

/// <summary>The Event Replay &amp; Dry-Run Debugger (plan §20.4) behind the U08 timeline.</summary>
public sealed partial class DurableHandlerExecutor
{
    /// <inheritdoc cref="DryRunDetailedAsync"/>
    public async ValueTask<EventDryRunResult> DryRunAsync(EventDryRunRequest request, CancellationToken ct = default) =>
        (await DryRunDetailedAsync(request, ct).ConfigureAwait(false)).Result;

    /// <summary>
    /// Run a handler script against a sample event in a completely isolated sandbox: a fresh <see cref="NoeEventRuntime"/>
    /// over an in-memory call ledger and a recording mock host. Nothing is written to the <see cref="Noe.Abstractions.Policy.IExecutionLedger"/>,
    /// the queue or any store. A suspended <c>events.waitFor</c> continues with a simulated <c>{ timedOut: true }</c>.
    /// Returns the filter trace and, per call, <c>(stepKey, operation, args, callIdentity, capabilityAllowed,
    /// simulatedResult, durationMs)</c>.
    /// </summary>
    public async ValueTask<DryRunReport> DryRunDetailedAsync(EventDryRunRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var stopwatch = Stopwatch.StartNew();
        var diagnostics = new List<string>();
        DryRunReport Failed(string diagnostic, Sha256Digest digest, bool typeChecked = false, IReadOnlyList<string>? planned = null, IReadOnlyList<string>? missing = null)
        {
            diagnostics.Add(diagnostic);
            return new DryRunReport(
                new EventDryRunResult(false, digest, typeChecked, [], planned ?? [], missing ?? [], [], diagnostics, stopwatch.ElapsedMilliseconds), [], []);
        }

        CompiledEventScript script;
        try
        {
            script = EventScriptCompiler.Compile(request.ScriptSource);
        }
        catch (EventScriptCompileException ex)
        {
            return Failed(ex.Message, Sha256Digest.Compute(request.ScriptSource ?? string.Empty));
        }

        var digest = ExecutionScripts.ScriptDigest(script);
        var typeChecked = script.TypeCheck == TypeCheckStatus.TypeChecked;
        IReadOnlyList<string> granted = request.GrantedCapabilities ?? [];
        var planned = script.Meta.Capabilities;
        IReadOnlyList<string> missing = [.. planned.Where(c => !CapabilityManifest.Grants(granted, c))];
        foreach (var capability in missing)
        {
            diagnostics.Add($"capability '{capability}' is not within the granted set: activation needs owner approval");
        }

        EventEnvelope evt;
        HandlerRegistrationSet registrations;
        try
        {
            evt = EventDocuments.ToRuntime(request.SampleEvent);
            registrations = ExecutionScripts.Register(script, _options.Limits, ct);
        }
        catch (Exception ex) when (ex is ArgumentException or JsonException or NoeEventsException)
        {
            return Failed(ex.Message, digest, typeChecked, planned, missing);
        }

        var filterTrace = new List<FilterTraceEntry>();
        var toRun = new List<EventRegistration>();
        foreach (var registration in registrations.For(evt.Type))
        {
            var (matched, rules) = EventDocuments.Evaluate(registration.Filter, evt, "dry-run-" + registration.Index.ToString(CultureInfo.InvariantCulture));
            foreach (var (pointer, ruleMatched, actual) in rules)
            {
                filterTrace.Add(new FilterTraceEntry(registration.Index, pointer, ruleMatched, actual));
                diagnostics.Add($"#{registration.Index} {registration.Type} {pointer}: {(ruleMatched ? "matched" : "failed")} (value {actual ?? "missing"})");
            }

            var reacts = string.Equals(registration.Routing, "react", StringComparison.Ordinal);
            diagnostics.Add($"#{registration.Index} {registration.Type}: filter {(matched ? "matched" : "failed")}, routing {registration.Routing}");
            if (matched && reacts)
            {
                toRun.Add(registration);
            }
        }

        if (toRun.Count == 0)
        {
            diagnostics.Add($"no registration reacts to '{evt.Type}'");
        }

        var limits = _options.Limits with { MaxHostCalls = Math.Clamp(request.MaxHostCalls, 1, _options.Limits.MaxHostCalls) };
        var steps = new DryRunSteps();
        var succeeded = true;
        foreach (var registration in toRun)
        {
            var runId = new HandlerRunId("dry-run-" + Guid.CreateVersion7().ToString("N"));
            var ledger = new DurableCallLedger(new InMemoryCallStore(), _time);
            var runtime = new NoeEventRuntime(new DryRunBridge(runId, registration.Index, granted, steps), ledger, limits);
            var clock = _time.GetUtcNow();
            HandlerRunResult result;
            var attempt = 1;
            while (true)
            {
                result = await runtime.ExecuteAsync(script, new EventRunRequest
                {
                    HandlerRunId = runId.Value,
                    HandlerIndex = registration.Index,
                    Event = evt,
                    Attempt = attempt,
                    Clock = clock,
                }, ct).ConfigureAwait(false);
                if (result is not { Status: HandlerRunStatus.Suspended, Wait: { } wait } || attempt > _options.MaxDryRunResumes)
                {
                    break;
                }

                steps.AddWait(runId, registration.Index, wait, granted);
                await ledger.ResolveWaitAsync(runId.Value, wait.StepKey, wait.ItemKey, JsonNode.Parse(TimedOutResult), ct).ConfigureAwait(false);
                attempt++;
            }

            diagnostics.Add($"#{registration.Index} {registration.Type}: {result.Status}{(result.Error is null ? string.Empty : ": " + result.Error.Message)}");
            if (result.Status is not (HandlerRunStatus.Completed or HandlerRunStatus.Suspended))
            {
                succeeded = false;
            }
        }

        var trace = steps.Snapshot();
        var dryRun = new EventDryRunResult(
            succeeded,
            digest,
            typeChecked,
            [.. toRun.Select(static r => r.Type).Distinct(StringComparer.Ordinal)],
            planned,
            missing,
            [.. trace.Select(static s => s.ToJson())],
            diagnostics,
            stopwatch.ElapsedMilliseconds);
        return new DryRunReport(dryRun, trace, filterTrace);
    }

    /// <inheritdoc cref="ReplayDetailedAsync"/>
    public async ValueTask<EventHandlerRunRecord> ReplayAsync(EventReplayRequest request, CancellationToken ct = default) =>
        (await ReplayDetailedAsync(request, ct).ConfigureAwait(false)).Run;

    /// <summary>
    /// Replay a recorded handler run (by <see cref="EventReplayRequest.OriginalRunId"/>, or the latest run of
    /// <see cref="EventReplayRequest.EventId"/>) against its recorded ledger calls in <b>read-only</b> mode: nothing is
    /// written to the ledger, the queue or the stores, and no unrecorded call is dispatched. Each call is reported as
    /// <see cref="ReplayStepStatus.Cached"/>, <see cref="ReplayStepStatus.Diverged"/>,
    /// <see cref="ReplayStepStatus.WouldDispatch"/>, <see cref="ReplayStepStatus.Suspended"/> or
    /// <see cref="ReplayStepStatus.Interrupted"/>. With <see cref="EventReplayRequest.TargetVersionId"/> the run is
    /// replayed on another version (version diff): only operations and input digests are compared, so a mismatch shows
    /// exactly where that version would raise ReplayMismatchError. The replay is always read-only whatever
    /// <see cref="EventReplayRequest.DryRun"/> says; "re-run for real" is a new run through <see cref="RunAsync"/>.
    /// </summary>
    public async ValueTask<EventReplayReport> ReplayDetailedAsync(EventReplayRequest request, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var reader = _callReader ?? throw new NotSupportedException("The replay debugger needs an ILedgerCallReader (SQLite storage).");
        HandlerRunState run;
        if (request.OriginalRunId is { } originalRunId)
        {
            run = await _runs.GetAsync(originalRunId, ct).ConfigureAwait(false) ?? throw new KeyNotFoundException($"Unknown handler run '{originalRunId.Value}'.");
        }
        else if (request.EventId is { } eventId)
        {
            run = await _runs.FindByEventAsync(eventId, null, ct).ConfigureAwait(false) ?? throw new KeyNotFoundException($"No handler run for event '{eventId.Value}'.");
        }
        else
        {
            throw new ArgumentException("A replay needs OriginalRunId or EventId.", nameof(request));
        }

        var versionId = request.TargetVersionId ?? run.VersionId;
        var version = await _registry.GetVersionAsync(versionId, ct).ConfigureAwait(false) ?? throw new KeyNotFoundException($"Unknown handler version '{versionId.Value}'.");
        var crossVersion = versionId != run.VersionId;
        var diagnostics = new List<string>();
        var script = ExecutionScripts.Compile(version.ScriptSource);
        var evt = EventDocuments.Deserialize(run.EventJson);
        var handlerIndex = run.HandlerIndex;
        if (crossVersion)
        {
            diagnostics.Add($"version diff: run of '{run.VersionId.Value}' replayed on '{versionId.Value}'; operations and input digests are compared");
            var registrations = ExecutionScripts.Register(script, _options.Limits, ct).Registrations;
            if (handlerIndex >= registrations.Count || !string.Equals(registrations[handlerIndex].Type, evt.Type, StringComparison.Ordinal))
            {
                handlerIndex = registrations.FirstOrDefault(r => string.Equals(r.Type, evt.Type, StringComparison.Ordinal))?.Index ?? -1;
            }
        }
        else if (ExecutionScripts.ScriptDigest(script) != run.ScriptDigest)
        {
            diagnostics.Add($"the pinned version's script changed since the run started ({run.ScriptDigest.Value} → {ExecutionScripts.ScriptDigest(script).Value})");
        }

        var policyDigest = await _policyDigests.GetPolicyDigestAsync(version, ct).ConfigureAwait(false);
        var manifestDigest = ExecutionScripts.ManifestDigest(script);
        var recorded = await reader.ListByRunAsync(run.RunId, ct).ConfigureAwait(false);
        var steps = new ReplaySteps();
        var store = new ReplayCallStore(run.RunId, recorded, manifestDigest, policyDigest, crossVersion, _waits, steps);
        var status = EventHandlerRunStatus.Skipped;
        string? code = "NoMatchingRegistration";
        string? message = $"Version '{versionId.Value}' has no registration for '{evt.Type}'.";
        RunUsage? usage = null;
        if (handlerIndex >= 0)
        {
            var runtime = new NoeEventRuntime(new ReplayBridge(run.RunId, steps), new DurableCallLedger(store, _time), _options.Limits);
            var result = await runtime.ExecuteAsync(script, new EventRunRequest
            {
                HandlerRunId = run.RunId.Value,
                HandlerIndex = handlerIndex,
                Event = evt,
                Attempt = run.Attempt + 1,
                Clock = DateTimeOffset.FromUnixTimeMilliseconds(run.ClockMs),
                HandlerVersion = versionId.Value,
                ManifestDigest = manifestDigest.Value,
                PolicyDigest = policyDigest.Value,
            }, ct).ConfigureAwait(false);
            usage = result.Usage;
            status = result.Status switch
            {
                HandlerRunStatus.Completed => EventHandlerRunStatus.Completed,
                HandlerRunStatus.Suspended => EventHandlerRunStatus.Waiting,
                HandlerRunStatus.Interrupted => EventHandlerRunStatus.Interrupted,
                _ => EventHandlerRunStatus.Failed,
            };
            (code, message) = Describe(result.Error, store.Divergences);
            if (message is not null)
            {
                diagnostics.Add(message);
            }
        }

        var now = _time.GetUtcNow();
        var record = run.ToRecord() with
        {
            VersionId = versionId,
            Status = status,
            Replayed = true,
            ErrorCode = code,
            ErrorMessage = message,
            HostCallsUsed = usage?.HostCalls ?? 0,
            CpuMs = (long)(usage?.CpuTime.TotalMilliseconds ?? 0),
            WallMs = (long)(usage?.WallTime.TotalMilliseconds ?? 0),
            ResponseBytes = usage?.ResponseBytes ?? 0,
            StartedAt = now,
            CompletedAt = now,
        };
        return new EventReplayReport(record, run.RunId, versionId, steps.Snapshot(), diagnostics);
    }

    /// <summary>The recording mock host of a dry run: computes the capability check and returns a simulated result.</summary>
    private sealed class DryRunBridge(HandlerRunId runId, int registrationIndex, IReadOnlyList<string> granted, DryRunSteps steps) : IEventHostBridge
    {
        public ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
        {
            var started = Stopwatch.GetTimestamp();
            var capability = NoeEventsFacade.TryGet(call.Operation, out var operation) ? CapabilityManifest.Required(operation, call.Arguments) : call.Operation;
            var identity = LedgerCallIdentity.Create(runId, call.StepKey, call.ItemKey);
            var simulated = SimulatedResults.For(call.Operation, identity);
            steps.Add(registrationIndex, call.StepKey, call.ItemKey, call.Operation, (JsonObject)call.Arguments.DeepClone(), identity,
                new Sha256Digest(Hashing.CanonicalArgumentDigest(call.Arguments)), capability, CapabilityManifest.Grants(granted, capability),
                Hashing.CanonicalJson(simulated), Stopwatch.GetElapsedTime(started).TotalMilliseconds, call.Reattach ? "Reattach" : "Simulated");
            return ValueTask.FromResult<JsonNode?>(simulated);
        }
    }

    private sealed class DryRunSteps
    {
        private readonly Lock _gate = new();
        private readonly List<DryRunStep> _steps = [];

        public void Add(int registrationIndex, string stepKey, string? itemKey, string operation, JsonObject arguments, LedgerCallIdentity identity,
            Sha256Digest inputDigest, string capability, bool allowed, string? simulated, double durationMs, string disposition)
        {
            lock (_gate)
            {
                _steps.Add(new DryRunStep(_steps.Count + 1, registrationIndex, stepKey, itemKey, operation, arguments, identity, inputDigest,
                    capability, allowed, simulated, durationMs, disposition));
            }
        }

        public void AddWait(HandlerRunId runId, int registrationIndex, WaitSubscriptionSpec wait, IReadOnlyList<string> granted)
        {
            var arguments = new JsonObject { ["type"] = wait.EventType, ["timeoutSeconds"] = wait.TimeoutSeconds };
            if (wait.Filter is { } filter)
            {
                arguments["filter"] = filter.DeepClone();
            }

            const string capability = "events.waitFor";
            Add(registrationIndex, wait.StepKey, wait.ItemKey, capability, arguments, LedgerCallIdentity.Create(runId, wait.StepKey, wait.ItemKey),
                new Sha256Digest(Hashing.CanonicalArgumentDigest(arguments)), capability, CapabilityManifest.Grants(granted, capability),
                TimedOutResult, 0, "Suspended");
        }

        public IReadOnlyList<DryRunStep> Snapshot()
        {
            lock (_gate)
            {
                return [.. _steps];
            }
        }
    }

    /// <summary>The replay debugger's host: it never dispatches; it reports the call and returns a simulated result.</summary>
    private sealed class ReplayBridge(HandlerRunId runId, ReplaySteps steps) : IEventHostBridge
    {
        public ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
        {
            var identity = LedgerCallIdentity.Create(runId, call.StepKey, call.ItemKey);
            var simulated = SimulatedResults.For(call.Operation, identity);
            steps.Add(call.StepKey, call.ItemKey, call.Operation, identity, ReplayStepStatus.WouldDispatch, Hashing.CanonicalJson(simulated), [],
                call.Reattach
                    ? "resumable call left in flight: a real run re-attaches to it"
                    : "not recorded: a real run would dispatch it (refused in replay)");
            return ValueTask.FromResult<JsonNode?>(simulated);
        }
    }

    private sealed class ReplaySteps
    {
        private readonly Lock _gate = new();
        private readonly List<ReplayStep> _steps = [];

        public void Add(string stepKey, string? itemKey, string operation, LedgerCallIdentity identity, ReplayStepStatus status, string? resultJson,
            IReadOnlyList<string> changedFields, string? detail)
        {
            lock (_gate)
            {
                _steps.Add(new ReplayStep(_steps.Count + 1, stepKey, itemKey, operation, identity, status, resultJson, changedFields, detail));
            }
        }

        public bool Contains(LedgerCallIdentity identity, ReplayStepStatus status)
        {
            lock (_gate)
            {
                return _steps.Exists(s => s.CallIdentity == identity && s.Status == status);
            }
        }

        public IReadOnlyList<ReplayStep> Snapshot()
        {
            lock (_gate)
            {
                return [.. _steps];
            }
        }
    }

    /// <summary>
    /// A read-only <see cref="ICallStore"/> over the recorded <c>handler_calls</c> of one run: recorded calls are
    /// validated and replayed; unrecorded calls run against <see cref="ReplayBridge"/>; nothing is ever written.
    /// </summary>
    private sealed class ReplayCallStore(
        HandlerRunId runId,
        IReadOnlyList<RecordedCall> recorded,
        Sha256Digest manifestDigest,
        Sha256Digest policyDigest,
        bool operationAndInputOnly,
        IWaitSubscriptionStore waits,
        ReplaySteps steps) : ICallStore
    {
        private readonly Dictionary<LedgerCallIdentity, RecordedCall> _recorded = recorded.ToDictionary(static c => c.Identity);
        private readonly Lock _gate = new();
        private readonly Dictionary<Noe.Events.Replay.CallIdentity, CallRecord> _records = [];
        private readonly List<LedgerDivergence> _divergences = [];

        public IReadOnlyList<LedgerDivergence> Divergences
        {
            get
            {
                lock (_gate)
                {
                    return [.. _divergences];
                }
            }
        }

        public ValueTask<CallRecord?> GetAsync(Noe.Events.Replay.CallIdentity identity, CancellationToken cancellationToken = default)
        {
            lock (_gate)
            {
                return ValueTask.FromResult(_records.GetValueOrDefault(identity));
            }
        }

        public async ValueTask<bool> TryInsertAsync(CallRecord record, CancellationToken cancellationToken = default)
        {
            var identity = LedgerCallIdentity.Create(runId, record.StepKey, record.ItemKey);
            var operation = record.Validation.Operation;
            if (!_recorded.TryGetValue(identity, out var call))
            {
                Remember(record);
                return true;
            }

            var replayed = new LedgerValidation(operation, new Sha256Digest(record.Validation.CanonicalArgumentDigest),
                new Sha256Digest(record.Validation.ScriptDigest), manifestDigest, policyDigest);
            var changed = LedgerDivergences.Compare(call.Validation, replayed, operationAndInputOnly);
            if (changed.Count > 0)
            {
                var divergence = LedgerDivergences.Create(record, identity, call.Validation, replayed, operationAndInputOnly);
                lock (_gate)
                {
                    _divergences.Add(divergence.Detail);
                }

                steps.Add(record.StepKey, record.ItemKey, operation, identity, ReplayStepStatus.Diverged, null, changed,
                    $"a real replay raises ReplayMismatchError ({string.Join(", ", changed)} changed); nothing is dispatched");
                throw divergence.Exception;
            }

            if (call is { Completed: true, ResultJson: { } json })
            {
                var applied = CallResultEnvelope.Apply(record, json);
                steps.Add(record.StepKey, record.ItemKey, operation, identity, ReplayStepStatus.Cached,
                    applied.State == CallState.Done ? applied.ResultJson : null, [],
                    applied.State == CallState.Failed ? "recorded failure: " + applied.Error : null);
                Remember(applied);
                return false;
            }

            if (string.Equals(operation, LedgerCallStore.WaitForOperation, StringComparison.Ordinal))
            {
                var subscription = await waits.GetByKeyAsync(WaitSubscription.KeyFor(identity), cancellationToken).ConfigureAwait(false);
                if (subscription is { IsResolved: true, ResultJson: { } result })
                {
                    steps.Add(record.StepKey, record.ItemKey, operation, identity, ReplayStepStatus.Cached, result, [], "resolved wait");
                    Remember(record with { State = CallState.Done, ResultJson = result });
                    return false;
                }

                if (subscription is { State: WaitSubscriptionState.Waiting })
                {
                    steps.Add(record.StepKey, record.ItemKey, operation, identity, ReplayStepStatus.Suspended, null, [],
                        $"waiting for '{subscription.EventType}' until {subscription.TimeoutAtMs}");
                    Remember(record with { State = CallState.Waiting, Wait = subscription.ToSpec(record.Identity) });
                    return false;
                }
            }

            if (call.Resumable)
            {
                Remember(record with { Resumable = true });
                return false;
            }

            steps.Add(record.StepKey, record.ItemKey, operation, identity, ReplayStepStatus.Interrupted, null, [],
                "non-resumable call left in flight: its outcome is unknown; a real replay stops visibly and never retries it");
            throw new CallInterruptedException(record.Identity, operation, record.StepKey);
        }

        public ValueTask UpdateAsync(CallRecord record, CancellationToken cancellationToken = default)
        {
            if (record is { State: CallState.Waiting, Wait: { } wait })
            {
                var identity = LedgerCallIdentity.Create(runId, record.StepKey, record.ItemKey);
                if (!steps.Contains(identity, ReplayStepStatus.Suspended))
                {
                    steps.Add(record.StepKey, record.ItemKey, record.Validation.Operation, identity, ReplayStepStatus.Suspended, null, [],
                        $"a real run suspends waiting for '{wait.EventType}'");
                }
            }

            Remember(record);
            return ValueTask.CompletedTask;
        }

        public ValueTask<IReadOnlyList<CallRecord>> ListByRunAsync(string handlerRunId, CancellationToken cancellationToken = default)
        {
            lock (_gate)
            {
                IReadOnlyList<CallRecord> list = [.. _records.Values];
                return ValueTask.FromResult(list);
            }
        }

        public ValueTask<PinnedRunVersion> GetOrPinRunAsync(PinnedRunVersion header, CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(header);
            if (operationAndInputOnly || recorded.Count == 0)
            {
                return ValueTask.FromResult(header);
            }

            var first = recorded[0].Validation;
            return ValueTask.FromResult(new PinnedRunVersion(
                header.HandlerRunId,
                first.ScriptDigest.Value,
                header.HandlerVersion,
                first.ManifestDigest.Value,
                first.PolicyDigest.Value));
        }

        public ValueTask<bool> TryCompleteWaitingAsync(
            Noe.Events.Replay.CallIdentity identity,
            string? resultJson,
            long completedAtMs,
            CancellationToken cancellationToken = default) =>
            ValueTask.FromResult(false);

        private void Remember(CallRecord record)
        {
            lock (_gate)
            {
                _records[record.Identity] = record;
            }
        }
    }
}
