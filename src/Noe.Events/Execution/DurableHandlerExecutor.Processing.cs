using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Events.Bus;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Execution;

public sealed partial class DurableHandlerExecutor
{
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

        var manifestDigest = ExecutionScripts.ManifestDigest(script);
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
}
