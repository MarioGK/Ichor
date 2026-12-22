using System.Text.Json.Nodes;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Events.Replay;
using Noe.Primitives;

namespace Noe.Events.Execution;

public sealed partial class DurableHandlerExecutor
{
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
        var waiting = await _waits.ListWaitingAsync(envelope.EventType, ct).ConfigureAwait(false);
        if (waiting.Count == 0)
        {
            return [];
        }

        var evt = EventDocuments.ToRuntime(envelope);
        using var eventDoc = EventDocuments.ParseDocument(evt);
        string? matchedResult = null;
        var resolved = new List<string>();
        var now = NowMs;
        foreach (var subscription in waiting)
        {
            if (subscription.ProjectId != envelope.ProjectId
                || !EventDocuments.EvaluateMatched(subscription.Predicate, eventDoc.RootElement, subscription.WaitKey))
            {
                continue;
            }

            if (now >= subscription.TimeoutAtMs)
            {
                // Expired wait cannot match a late event; resolve consistently as timed out (RMERGE-M5).
                await ResolveWaitAsync(subscription, WaitSubscriptionState.TimedOut, TimedOutResult, null, ct).ConfigureAwait(false);
                continue;
            }

            matchedResult ??= EventDocuments.SerializeMatchedWaitResult(evt);
            if (await ResolveWaitAsync(subscription, WaitSubscriptionState.Matched, matchedResult, envelope.EventId.Value, ct).ConfigureAwait(false))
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
            var result = EventDocuments.SerializeMatchedWaitResult(evt);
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
    /// Returns <see langword="true"/> if this call stopped the run terminally.
    /// </summary>
    private async ValueTask<bool> SettleResolvedWaitAsync(
        WaitSubscription subscription,
        CancellationToken ct,
        bool insideAttempt = false,
        HandlerRunState? knownRun = null,
        IReadOnlyDictionary<Noe.Primitives.CallIdentity, RecordedCall>? recordedCalls = null)
    {
        if (!await TryCompleteWaitCallAsync(subscription, recordedCalls, ct).ConfigureAwait(false))
        {
            await _queue.CancelByKeyAsync(HandlerRunQueue.Name, subscription.TimeoutIdempotencyKey, ct).ConfigureAwait(false);
            var rejected = new WaitResultRejectedException(subscription.StepKey, subscription.ItemKey);
            if (insideAttempt)
            {
                throw rejected;
            }

            var stopped = knownRun ?? await _runs.GetAsync(subscription.HandlerRunId, ct).ConfigureAwait(false);
            if (stopped is { IsTerminal: false })
            {
                await FinishAsync(stopped, EventHandlerRunStatus.Failed, "WaitResultRejected", rejected.Message, ct).ConfigureAwait(false);
                return true;
            }

            return false;
        }

        if (subscription.State == WaitSubscriptionState.Matched)
        {
            await _queue.CancelByKeyAsync(HandlerRunQueue.Name, subscription.TimeoutIdempotencyKey, ct).ConfigureAwait(false);
        }

        var run = knownRun ?? await _runs.GetAsync(subscription.HandlerRunId, ct).ConfigureAwait(false);
        if (run is { IsTerminal: false })
        {
            await EnqueueAsync(run, HandlerRunQueue.ResumeLane, HandlerRunQueue.ResumeKey(run.RunId, subscription.WaitId, run.Attempt), subscription.WaitId, null, ct).ConfigureAwait(false);
        }

        return false;
    }

    /// <summary>
    /// Record a resolved wait's result on its begun <c>events.waitFor</c> ledger call. Returns <c>false</c> only when the
    /// result was refused (D07 rejects secret-bearing data, and a redacted subscription stored none): replaying could never settle the call, so the
    /// run must stop rather than retry. A missing call (a wait registered outside a script call: the resumed attempt
    /// settles it when it reaches the call) or an already-settled one is not a refusal (RNEW4-M12).
    /// </summary>
    private async ValueTask<bool> TryCompleteWaitCallAsync(
        WaitSubscription subscription,
        IReadOnlyDictionary<Noe.Primitives.CallIdentity, RecordedCall>? recordedCalls,
        CancellationToken ct)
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
            if (recordedCalls is not null)
            {
                return !recordedCalls.TryGetValue(subscription.CallIdentity, out var knownCall) || knownCall.Completed;
            }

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
}
