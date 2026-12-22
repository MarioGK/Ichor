using System.Globalization;
using Noe.Contracts.Events;
using Noe.Primitives;

namespace Noe.Events.Execution;

public sealed partial class DurableHandlerExecutor
{
    // ---- Recovery --------------------------------------------------------------------------------------------------

    /// <summary>
    /// Idempotent startup recovery: re-enqueue queued runs and stale running runs, re-arm the deadline item of every
    /// waiting subscription and finish settling resolved waits whose run has not consumed them. Returns the number of
    /// items touched.
    /// </summary>
    public async ValueTask<int> RecoverAsync(CancellationToken ct = default)
    {
        var touched = 0;
        var queuedRuns = await _runs.ListByStatusAsync(EventHandlerRunStatus.Queued, ct).ConfigureAwait(false);
        var runningRuns = await _runs.ListByStatusAsync(EventHandlerRunStatus.Running, ct).ConfigureAwait(false);
        var waitingRuns = await _runs.ListByStatusAsync(EventHandlerRunStatus.Waiting, ct).ConfigureAwait(false);

        var nonTerminalRuns = new Dictionary<HandlerRunId, HandlerRunState>(queuedRuns.Count + runningRuns.Count + waitingRuns.Count);
        for (var i = 0; i < queuedRuns.Count; i++)
        {
            nonTerminalRuns[queuedRuns[i].RunId] = queuedRuns[i];
        }

        for (var i = 0; i < runningRuns.Count; i++)
        {
            nonTerminalRuns[runningRuns[i].RunId] = runningRuns[i];
        }

        for (var i = 0; i < waitingRuns.Count; i++)
        {
            nonTerminalRuns[waitingRuns[i].RunId] = waitingRuns[i];
        }

        foreach (var run in queuedRuns)
        {
            await EnqueueAsync(run, HandlerRunQueue.RunLane, HandlerRunQueue.RunKey(run.RunId), null, null, ct).ConfigureAwait(false);
            touched++;
        }

        var waitingSubscriptions = await _waits.ListByStateAsync(WaitSubscriptionState.Waiting, ct).ConfigureAwait(false);
        var matchedSubscriptions = await _waits.ListByStateAsync(WaitSubscriptionState.Matched, ct).ConfigureAwait(false);
        var timedOutSubscriptions = await _waits.ListByStateAsync(WaitSubscriptionState.TimedOut, ct).ConfigureAwait(false);

        Dictionary<HandlerRunId, int>? resolvedCountByRun = null;
        if (runningRuns.Count > 0 && (matchedSubscriptions.Count > 0 || timedOutSubscriptions.Count > 0))
        {
            resolvedCountByRun = new Dictionary<HandlerRunId, int>();
            CountResolvedByRun(matchedSubscriptions, resolvedCountByRun);
            CountResolvedByRun(timedOutSubscriptions, resolvedCountByRun);
        }

        // A run left Running longer than a lease holds no live lease (the executor never extends one): its item was
        // either re-delivered or dead-lettered by lease expiry with nobody to notice (RNEW4-M13). A fresh item fenced
        // by the attempt number makes sure it moves on; it shares the run's ordering key, so it never executes beside a
        // re-delivered original, and an item processed after the run moved on is ignored.
        var staleBefore = NowMs - (long)_options.LeaseVisibility.TotalMilliseconds;
        foreach (var run in runningRuns)
        {
            if (run.UpdatedAtMs > staleBefore)
            {
                continue;
            }

            // Each recovery item is a fresh queue item with a fresh MaxQueueAttempts budget: without a run-level cap a
            // run that keeps crashing its host would be recovered forever (FX-EVSEC3 M3).
            // A run legitimately resumes once per resolved wait, so resolved waits never count against MaxTotalAttempts.
            var resolvedWaits = resolvedCountByRun is not null && resolvedCountByRun.TryGetValue(run.RunId, out var count) ? count : 0;
            var retries = Math.Max(0, run.Attempt - resolvedWaits);
            if (retries >= _options.MaxTotalAttempts)
            {
                var message = string.Create(CultureInfo.InvariantCulture,
                    $"RetriesExhausted: the run was executed {retries} time(s) outside resumes of a resolved wait (limit {_options.MaxTotalAttempts}) and was stopped instead of being recovered again; it needs you.");
                if (await InterruptExhaustedRunAsync(run.RunId, message).ConfigureAwait(false))
                {
                    nonTerminalRuns.Remove(run.RunId);
                    touched++;
                }

                continue;
            }

            await EnqueueAsync(run, HandlerRunQueue.RunLane, HandlerRunQueue.RecoverKey(run.RunId, run.Attempt), null, null, ct).ConfigureAwait(false);
            touched++;
        }

        var runsWithWaitingSubscription = waitingSubscriptions.Count > 0
            ? new HashSet<HandlerRunId>(waitingSubscriptions.Count)
            : null;
        foreach (var subscription in waitingSubscriptions)
        {
            runsWithWaitingSubscription!.Add(subscription.HandlerRunId);
            if (nonTerminalRuns.TryGetValue(subscription.HandlerRunId, out var run))
            {
                await ScheduleTimeoutAsync(run, subscription, ct).ConfigureAwait(false);
                touched++;
            }
        }

        if (waitingRuns.Count == 0 || (matchedSubscriptions.Count == 0 && timedOutSubscriptions.Count == 0))
        {
            return touched;
        }

        var resolvedByWaitingRun = new Dictionary<HandlerRunId, List<WaitSubscription>>();
        CollectResolvedForWaitingRuns(matchedSubscriptions, nonTerminalRuns, resolvedByWaitingRun);
        CollectResolvedForWaitingRuns(timedOutSubscriptions, nonTerminalRuns, resolvedByWaitingRun);

        foreach (var (runId, group) in resolvedByWaitingRun)
        {
            HandlerRunState? run = nonTerminalRuns[runId];
            var waitingOnAnother = runsWithWaitingSubscription is not null && runsWithWaitingSubscription.Contains(runId);

            var latest = group[0];
            for (var i = 1; i < group.Count; i++)
            {
                var candidate = group[i];
                if ((candidate.ResolvedAtMs ?? 0, candidate.CreatedAtMs).CompareTo((latest.ResolvedAtMs ?? 0, latest.CreatedAtMs)) > 0)
                {
                    latest = candidate;
                }
            }

            Dictionary<Noe.Primitives.CallIdentity, RecordedCall>? callsByIdentity = null;
            if (_callReader is not null)
            {
                var calls = await _callReader.ListByRunAsync(runId, ct).ConfigureAwait(false);
                callsByIdentity = new Dictionary<Noe.Primitives.CallIdentity, RecordedCall>(calls.Count);
                for (var i = 0; i < calls.Count; i++)
                {
                    callsByIdentity[calls[i].Identity] = calls[i];
                }
            }

            foreach (var subscription in group)
            {
                if (!NeedsSettling(subscription, waitingOnAnother, ReferenceEquals(subscription, latest), callsByIdentity))
                {
                    continue;
                }

                var stoppedRun = await SettleResolvedWaitAsync(subscription, ct, insideAttempt: false, knownRun: run, recordedCalls: callsByIdentity).ConfigureAwait(false);
                if (stoppedRun)
                {
                    run = null;
                }

                touched++;
            }
        }

        return touched;
    }

    private static void CountResolvedByRun(
        IReadOnlyList<WaitSubscription> subscriptions,
        Dictionary<HandlerRunId, int> counts)
    {
        for (var i = 0; i < subscriptions.Count; i++)
        {
            var runId = subscriptions[i].HandlerRunId;
            counts[runId] = counts.TryGetValue(runId, out var existing) ? existing + 1 : 1;
        }
    }

    private static void CollectResolvedForWaitingRuns(
        IReadOnlyList<WaitSubscription> subscriptions,
        Dictionary<HandlerRunId, HandlerRunState> nonTerminalRuns,
        Dictionary<HandlerRunId, List<WaitSubscription>> target)
    {
        for (var i = 0; i < subscriptions.Count; i++)
        {
            var subscription = subscriptions[i];
            if (!nonTerminalRuns.TryGetValue(subscription.HandlerRunId, out var run)
                || run.Status != EventHandlerRunStatus.Waiting)
            {
                continue;
            }

            if (!target.TryGetValue(subscription.HandlerRunId, out var list))
            {
                list = [];
                target[subscription.HandlerRunId] = list;
            }

            list.Add(subscription);
        }
    }

    /// <summary>
    /// Whether a resolved wait of a waiting run still needs settling (RNEW4-L10): its ledger call is still open, or the
    /// run waits on nothing else and this is its latest resolution (one resume replays every earlier one). A wait whose
    /// call is settled while the run already waits on a later one was consumed: re-enqueueing it on every restart would
    /// only replay the run again.
    /// </summary>
    private static bool NeedsSettling(
        WaitSubscription subscription,
        bool waitingOnAnother,
        bool latest,
        IReadOnlyDictionary<Noe.Primitives.CallIdentity, RecordedCall>? callsByIdentity)
    {
        if (callsByIdentity is null)
        {
            // Without a ledger reader the call's state is unknown: settling is idempotent and the resume is deduplicated.
            return true;
        }

        if (callsByIdentity.TryGetValue(subscription.CallIdentity, out var call) && !call.Completed)
        {
            return true;
        }

        return !waitingOnAnother && latest;
    }
}
