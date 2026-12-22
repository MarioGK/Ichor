using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Execution.Admission;
using Noe.Execution.Concurrency;
using Noe.Queues.Engine;

namespace Noe.Execution.Events;

public sealed partial class FourLaneOutbox
{
    /// <summary>
    /// Processes one lease end to end: fence (incarnation, epoch), handler lookup, lane permit, dispatch and ack/nack.
    /// Lane workers call <see cref="ProcessDequeuedLeaseAsync"/>; this entry point is public so custom consumers and
    /// tests can drive it directly.
    /// </summary>
    public ValueTask<OutboxDispatchOutcome> ProcessLeaseAsync(QueueLease lease, CancellationToken ct) =>
        ProcessLeaseCoreAsync(lease, freshlyDequeued: false, ct);

    /// <summary>
    /// Internal entry point for <see cref="OutboxLaneWorker"/> processing a lease just returned by this process's
    /// queue dequeue, avoiding an unconditional pre-dispatch <c>ExtendAsync</c> write transaction when remaining
    /// visibility is ample and no permit wait occurred.
    /// </summary>
    internal ValueTask<OutboxDispatchOutcome> ProcessDequeuedLeaseAsync(QueueLease lease, CancellationToken ct) =>
        ProcessLeaseCoreAsync(lease, freshlyDequeued: true, ct);

    private async ValueTask<OutboxDispatchOutcome> ProcessLeaseCoreAsync(
        QueueLease lease,
        bool freshlyDequeued,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(lease);
        if (AdmittedCommandDispatcher.CanDispatch(lease))
            return await ProcessAdmittedCommandAsync(lease, freshlyDequeued, ct).ConfigureAwait(false);

        if (!OutboxEnvelope.TryParse(lease.PayloadJson, out var envelope) || !_lanes.TryGetValue(lease.Lane, out var lane))
            return await DeadLetterAsync(lease, null, OutboxFailureClass.InvalidPayload, MalformedEnvelopeCode).ConfigureAwait(false);

        if (FenceOf(envelope) is { } staleReason)
            return await RetireAsync(lease, envelope, staleReason, wasInFlight: false).ConfigureAwait(false);

        if (!_handlers.TryGet(envelope.EffectType, out var handler))
        {
            _logger.LogWarning("No outbox handler for effect type {EffectType}; dead-lettering effect {EffectId}.", envelope.EffectType, envelope.EffectId.Value);
            return await DeadLetterAsync(lease, envelope, OutboxFailureClass.UnknownEffectType, null).ConfigureAwait(false);
        }

        if (lease.LeaseExpiresAt <= _time.GetUtcNow())
            return lane.Count(OutboxDispatchOutcome.LeaseLost);

        using var keeper = new LeaseKeeper(_queue.Value, lease, Options.VisibilityTimeout, _time);
        using var linkedDispatchCts = ct.CanBeCanceled
            ? CancellationTokenSource.CreateLinkedTokenSource(ct, keeper.LostToken)
            : null;
        var dispatchToken = linkedDispatchCts?.Token ?? keeper.LostToken;

        SemaphoreLease permit;
        bool waitedForPermit;
        try
        {
            var priority = envelope.Foreground ? TurnPriority.Foreground : TurnPriority.Background;
            (permit, waitedForPermit) = await AcquirePermitAsync(lane, priority, envelope.EffectId.Value, dispatchToken)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (keeper.Lost)
        {
            return lane.Count(OutboxDispatchOutcome.LeaseLost);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return await AbandonAsync(lease, lane).ConfigureAwait(false);
        }

        using (permit)
        {
            var inFlightKey = (lease.Id, lease.LeaseToken);
            var inFlight = new OutboxInFlightRegistry.InFlightEffect(inFlightKey, envelope.ThreadId, envelope.OwnerEpoch, dispatchToken);
            _inFlight.Register(inFlightKey, inFlight);
            try
            {
                // Re-check after registration: ownership may have moved while the lease waited for a permit.
                if (FenceOf(envelope) is { } lateReason)
                    return await RetireAsync(lease, envelope, lateReason, wasInFlight: false).ConfigureAwait(false);

                // Revalidate/renew the lease right before invoking the handler when needed (external lease,
                // permit wait, in-flight renewal, or visibility below half threshold).
                bool leaseValid;
                try
                {
                    leaseValid = await keeper.EnsureValidBeforeDispatchForWorkerAsync(freshlyDequeued, waitedForPermit, dispatchToken)
                        .ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (keeper.Lost)
                {
                    return lane.Count(OutboxDispatchOutcome.LeaseLost);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    return await AbandonAsync(lease, lane).ConfigureAwait(false);
                }

                if (!leaseValid)
                    return lane.Count(OutboxDispatchOutcome.LeaseLost);

                lane.Increment(ref lane.Dispatched);
                ExecutionEventsTelemetry.EffectsDispatched.Add(1, ExecutionEventsTelemetry.Lane(lane.Name));
                var context = new OutboxEffectContext(envelope, lease.Attempt, lease.MaxAttempts, Incarnation.Id, lease);

                OutboxEffectResult result;
                try
                {
                    result = await handler.HandleAsync(context, inFlight.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (inFlight.RetiredByEpoch)
                {
                    return await RetireAsync(lease, envelope, OutboxRetirementReason.StaleEpoch, wasInFlight: true).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (keeper.Lost)
                {
                    return lane.Count(OutboxDispatchOutcome.LeaseLost);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    return await AbandonAsync(lease, lane).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    var failure = OutboxFailureClassifier.Classify(ex);
                    // Only the exception type is recorded: messages may carry prompt text, paths or identities.
                    string reason = $"handler threw {ex.GetType().Name}";
                    result = OutboxFailureClassifier.IsRetryable(failure)
                        ? OutboxEffectResult.Retry(failure, reason, (ex as OutboxEffectException)?.RetryAfter)
                        : OutboxEffectResult.Fail(failure, reason);
                }

                // A finished effect is acknowledged even if ownership moved meanwhile; anything else is never retried
                // after the epoch was superseded.
                if (inFlight.RetiredByEpoch && result.Status != OutboxEffectStatus.Succeeded)
                    return await RetireAsync(lease, envelope, OutboxRetirementReason.StaleEpoch, wasInFlight: true).ConfigureAwait(false);

                return await CompleteAsync(lease, envelope, lane, result).ConfigureAwait(false);
            }
            finally
            {
                _inFlight.Unregister(inFlightKey, inFlight);
                inFlight.Dispose();
            }
        }
    }

    /// <summary>
    /// Routes an E02b admitted command on the shared <c>effects</c> queue without treating it as a malformed
    /// <see cref="OutboxEnvelope"/>. When no <see cref="AdmittedCommandDispatcher"/> is configured, the lease is
    /// released (never dead-lettered) so a dedicated command consumer can handle it.
    /// </summary>
    private async ValueTask<OutboxDispatchOutcome> ProcessAdmittedCommandAsync(
        QueueLease lease,
        bool freshlyDequeued,
        CancellationToken ct)
    {
        var lane = GetLaneOrNull(lease.Lane);
        if (_commandDispatcher.Value is not { } commandDispatcher)
        {
            if (_writer.Value is { } writer)
            {
                bool released = await ReleaseLeaseAttemptNeutralAsync(writer, lease, UnroutedCommandRetryDelay, CancellationToken.None).ConfigureAwait(false);
                var releasedOutcome = released ? OutboxDispatchOutcome.Released : OutboxDispatchOutcome.LeaseLost;
                return lane?.Count(releasedOutcome) ?? releasedOutcome;
            }

            if (lease.Attempt >= lease.MaxAttempts)
            {
                // Avoid calling NackAsync on the final attempt, which would mark the item dead in the queue engine.
                _logger.LogDebug("Leaving unrouted admitted command lease {LeaseId} on final attempt to expire instead of dead-lettering.", lease.Id);
                return lane?.Count(OutboxDispatchOutcome.Abandoned) ?? OutboxDispatchOutcome.Abandoned;
            }

            var nack = await _queue.Value.NackAsync(lease,
                    new QueueFailure("no admitted command dispatcher registered", UnroutedCommandCode, RetryAfter: UnroutedCommandRetryDelay),
                    CancellationToken.None)
                .ConfigureAwait(false);
            var unroutedOutcome = nack switch
            {
                NackOutcome.Requeued => OutboxDispatchOutcome.Requeued,
                NackOutcome.DeadLettered => OutboxDispatchOutcome.DeadLettered,
                _ => OutboxDispatchOutcome.LeaseLost,
            };
            return lane?.Count(unroutedOutcome) ?? unroutedOutcome;
        }

        if (lease.LeaseExpiresAt <= _time.GetUtcNow())
            return lane?.Count(OutboxDispatchOutcome.LeaseLost) ?? OutboxDispatchOutcome.LeaseLost;

        // Decode once and pass the validated command into the dispatcher so payload SHA-256 + JSON
        // deserialization are not performed twice per command.
        var decoded = AdmittedCommandDispatcher.TryDecode(lease);

        using var keeper = new LeaseKeeper(_queue.Value, lease, Options.VisibilityTimeout, _time);
        using var linkedDispatchCts = ct.CanBeCanceled
            ? CancellationTokenSource.CreateLinkedTokenSource(ct, keeper.LostToken)
            : null;
        var dispatchToken = linkedDispatchCts?.Token ?? keeper.LostToken;
        SemaphoreLease? permit = null;
        bool waitedForPermit = false;
        try
        {
            if (lane is not null)
            {
                var priority = decoded?.Command.Foreground == true ? TurnPriority.Foreground : TurnPriority.Background;
                (permit, waitedForPermit) = await AcquirePermitAsync(
                        lane, priority, lease.IdempotencyKey ?? lease.Id.ToString(), dispatchToken)
                    .ConfigureAwait(false);
            }

            using (permit)
            {
                bool leaseValid = await keeper.EnsureValidBeforeDispatchForWorkerAsync(freshlyDequeued, waitedForPermit, dispatchToken)
                    .ConfigureAwait(false);
                if (!leaseValid)
                    return lane?.Count(OutboxDispatchOutcome.LeaseLost) ?? OutboxDispatchOutcome.LeaseLost;

                lane?.Increment(ref lane.Dispatched);
                var cmdOutcome = lane is not null
                    ? await commandDispatcher.DispatchWithHeldPermitAsync(lease, decoded, dispatchToken).ConfigureAwait(false)
                    : await commandDispatcher.DispatchPredecodedAsync(lease, decoded, dispatchToken).ConfigureAwait(false);
                if (cmdOutcome == CommandDispatchOutcome.Suspended)
                {
                    // Released now, this process would only lease it again. Hold it until the workers stop.
                    if (ct.CanBeCanceled)
                        await Task.Delay(Timeout.InfiniteTimeSpan, _time, dispatchToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
                    return keeper.Lost
                        ? lane?.Count(OutboxDispatchOutcome.LeaseLost) ?? OutboxDispatchOutcome.LeaseLost
                        : await HandBackCommandAsync(lease, lane).ConfigureAwait(false);
                }
                var outcome = cmdOutcome switch
                {
                    CommandDispatchOutcome.Completed => OutboxDispatchOutcome.Acked,
                    CommandDispatchOutcome.Requeued => OutboxDispatchOutcome.Requeued,
                    CommandDispatchOutcome.DeadLettered => OutboxDispatchOutcome.DeadLettered,
                    _ => OutboxDispatchOutcome.LeaseLost,
                };
                return lane?.Count(outcome) ?? outcome;
            }
        }
        catch (OperationCanceledException) when (keeper.Lost)
        {
            return lane?.Count(OutboxDispatchOutcome.LeaseLost) ?? OutboxDispatchOutcome.LeaseLost;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return await HandBackCommandAsync(lease, lane).ConfigureAwait(false);
        }
    }

    private OutboxRetirementReason? FenceOf(OutboxEnvelope envelope)
    {
        if (envelope.ProcessIncarnation != Incarnation.Id)
            return OutboxRetirementReason.StaleIncarnation;
        if (_epochs.IsStale(envelope.ThreadId, envelope.OwnerEpoch))
            return OutboxRetirementReason.StaleEpoch;
        return null;
    }

    private async ValueTask<(SemaphoreLease Permit, bool Waited)> AcquirePermitAsync(
        LaneState lane, TurnPriority priority, string itemLabel, CancellationToken ct)
    {
        if (lane.Permits.TryAcquire(priority, out var immediate))
            return (immediate!, false);

        Interlocked.Increment(ref lane.Waiting);
        try
        {
            while (true)
            {
                var permit = await lane.Permits.TryAcquireAsync(priority, lane.Limits.SlotWait, ct).ConfigureAwait(false);
                if (permit is not null)
                    return (permit, true);

                // Saturated past slotWait: keep waiting (the lease keeper renews visibility) but make it observable.
                lane.Increment(ref lane.SlotWaitTimeouts);
                ExecutionEventsTelemetry.SlotWaitTimeouts.Add(1, ExecutionEventsTelemetry.Lane(lane.Name));
                _logger.LogDebug("Outbox lane {Lane} saturated: item {ItemLabel} waited longer than {SlotWait}.",
                    lane.Name, itemLabel, lane.Limits.SlotWait);
            }
        }
        finally
        {
            Interlocked.Decrement(ref lane.Waiting);
        }
    }

    private async ValueTask<OutboxDispatchOutcome> CompleteAsync(QueueLease lease, OutboxEnvelope envelope, LaneState lane, OutboxEffectResult result)
    {
        switch (result.Status)
        {
            case OutboxEffectStatus.Succeeded:
                Untrack(envelope, lease.IdempotencyKey);
                return lane.Count(await _queue.Value.AckAsync(lease, CancellationToken.None).ConfigureAwait(false)
                    ? OutboxDispatchOutcome.Acked
                    : OutboxDispatchOutcome.LeaseLost);

            case OutboxEffectStatus.Retry:
            {
                var failure = result.Failure ?? OutboxFailureClass.Transient;
                string code = OutboxFailureClassifier.Code(failure);
                var nack = await _queue.Value.NackAsync(lease, new QueueFailure(result.Reason ?? code, code, RetryAfter: result.RetryAfter), CancellationToken.None)
                    .ConfigureAwait(false);
                if (nack == NackOutcome.DeadLettered)
                    Untrack(envelope, lease.IdempotencyKey);
                return lane.Count(nack switch
                {
                    NackOutcome.Requeued => OutboxDispatchOutcome.Requeued,
                    NackOutcome.DeadLettered => OutboxDispatchOutcome.DeadLettered,
                    _ => OutboxDispatchOutcome.LeaseLost,
                });
            }

            default:
                return await DeadLetterAsync(lease, envelope, result.Failure ?? OutboxFailureClass.Permanent, null, result.Reason).ConfigureAwait(false);
        }
    }

    private async ValueTask<OutboxDispatchOutcome> DeadLetterAsync(
        QueueLease lease, OutboxEnvelope? envelope, OutboxFailureClass failure, string? code, string? reason = null)
    {
        code ??= OutboxFailureClassifier.Code(failure);
        var nack = await _queue.Value.NackAsync(lease, new QueueFailure(reason ?? code, code, Permanent: true), CancellationToken.None)
            .ConfigureAwait(false);
        if (envelope is not null && nack == NackOutcome.DeadLettered)
            Untrack(envelope, lease.IdempotencyKey);
        var outcome = nack == NackOutcome.LeaseLost ? OutboxDispatchOutcome.LeaseLost : OutboxDispatchOutcome.DeadLettered;
        return GetLaneOrNull(lease.Lane)?.Count(outcome) ?? outcome;
    }

    private async ValueTask<OutboxDispatchOutcome> RetireAsync(QueueLease lease, OutboxEnvelope envelope, OutboxRetirementReason reason, bool wasInFlight)
    {
        var failure = reason == OutboxRetirementReason.StaleIncarnation
            ? new QueueFailure("retired: produced by an earlier process incarnation", RetiredStaleIncarnationCode, Permanent: true)
            : new QueueFailure("retired: owner epoch superseded", RetiredStaleEpochCode, Permanent: true);
        var nack = await _queue.Value.NackAsync(lease, failure, CancellationToken.None).ConfigureAwait(false);
        if (nack != NackOutcome.DeadLettered)
        {
            var nonRetiredOutcome = nack == NackOutcome.Requeued ? OutboxDispatchOutcome.Requeued : OutboxDispatchOutcome.LeaseLost;
            return GetLaneOrNull(lease.Lane)?.Count(nonRetiredOutcome) ?? nonRetiredOutcome;
        }
        Untrack(envelope, lease.IdempotencyKey);
        await RecordRetirementAsync(envelope, reason, wasInFlight, lease.Id).ConfigureAwait(false);
        return GetLaneOrNull(lease.Lane)?.Count(OutboxDispatchOutcome.Retired) ?? OutboxDispatchOutcome.Retired;
    }

    private async ValueTask<OutboxDispatchOutcome> AbandonAsync(QueueLease lease, LaneState lane)
    {
        // Shutdown: hand the item back. The next process incarnation retires it instead of replaying it.
        try
        {
            await _queue.Value.NackAsync(lease, new QueueFailure("abandoned at shutdown", ShutdownCode, RetryAfter: TimeSpan.Zero), CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogDebug(ex, "Could not hand back effect lease {LeaseId} at shutdown; it will expire.", lease.Id);
        }
        return lane.Count(OutboxDispatchOutcome.Abandoned);
    }

    /// <summary>
    /// Shutdown: make an admitted command available to the next process at once. A planned restart is not a failed
    /// attempt, so any number of them can interrupt a long turn.
    /// </summary>
    private async ValueTask<OutboxDispatchOutcome> HandBackCommandAsync(QueueLease lease, LaneState? lane)
    {
        if (_writer.Value is not { } writer)
            return lane is not null ? await AbandonAsync(lease, lane).ConfigureAwait(false) : OutboxDispatchOutcome.Abandoned;
        try
        {
            await ReleaseLeaseAttemptNeutralAsync(writer, lease, TimeSpan.Zero, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogDebug(ex, "Could not hand back command lease {LeaseId} at shutdown; the next start reclaims it.", lease.Id);
        }
        return lane?.Count(OutboxDispatchOutcome.Abandoned) ?? OutboxDispatchOutcome.Abandoned;
    }

    private async ValueTask<bool> ReleaseLeaseAttemptNeutralAsync(
        ISqliteWriteExecutor writer, QueueLease lease, TimeSpan delay, CancellationToken ct)
    {
        var (released, visibleAtMs) = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            long nowMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
            long nextVisibleAtMs = checked(nowMs + (long)delay.TotalMilliseconds);
            using var update = unit.Connection.CreateCommand();
            update.Transaction = unit.Transaction;
            update.CommandText = """
                UPDATE queue_items
                SET status = 'ready',
                    lease_owner = NULL,
                    lease_token = NULL,
                    lease_expires_ms = NULL,
                    visible_at_ms = $visibleAt,
                    attempts = MAX(0, attempts - 1),
                    updated_at_ms = $now
                WHERE id = $id AND status = 'leased' AND lease_token = $token
                """;
            AddParameter(update, "$visibleAt", nextVisibleAtMs);
            AddParameter(update, "$now", nowMs);
            AddParameter(update, "$id", lease.Id);
            AddParameter(update, "$token", lease.LeaseToken);
            bool updated = update.ExecuteNonQuery() == 1;
            return ValueTask.FromResult((updated, nextVisibleAtMs));
        }, ct).ConfigureAwait(false);

        if (released && _queue.Value is IQueueMaintenance maintenance)
            maintenance.ScheduleWakeup(visibleAtMs);

        return released;
    }
}
