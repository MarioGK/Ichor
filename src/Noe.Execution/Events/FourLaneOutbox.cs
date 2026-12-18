using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Execution.Admission;
using Noe.Execution.Concurrency;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>Point-in-time counters of one outbox lane.</summary>
public sealed record OutboxLaneSnapshot(
    QueueLane Lane,
    OutboxLaneLimits Limits,
    int ActiveForeground,
    int ActiveBackground,
    int WaitingForPermit,
    long Enqueued,
    long Dispatched,
    long Acked,
    long Requeued,
    long DeadLettered,
    long Retired,
    long Released,
    long SlotWaitTimeouts,
    long LeaseLost);

/// <summary>
/// The owner-local, process-bound four-lane outbox on the <c>effects</c> queue (§4.1 class L, §5.7, §12.4).
/// <list type="bullet">
/// <item>Lanes <c>control</c> (steer, interrupt, takeover, lifecycle), <c>turns</c> (model turns and tools; the last hard
/// permit is reserved for foreground human turns), <c>titles</c> and <c>housekeeping</c> each have their own consumer and
/// concurrency limits, so a saturated low-priority lane never delays <c>control</c>.</item>
/// <item>Items are FIFO per thread inside a lane: <c>ordering_key = thread:{threadId}:{lane}</c> (see <see cref="OrderingKeyFor"/>).</item>
/// <item>Every item is stamped with the process incarnation and <c>(threadId, ownerEpoch)</c>. Items from an earlier
/// incarnation or a superseded epoch are retired (dead-lettered with a <c>retired_*</c> code and recorded), never
/// dispatched: process-bound effects are not replayed blindly across a crash or after ownership moved.</item>
/// </list>
/// </summary>
public sealed class FourLaneOutbox : IOutboxEffectEnqueuer
{
    public const string QueueNameValue = "effects";
    public const string RetiredStaleIncarnationCode = "retired_stale_incarnation";
    public const string RetiredStaleEpochCode = "retired_stale_epoch";
    public const string MalformedEnvelopeCode = "malformed_envelope";
    public const string SweepReleaseCode = "sweep_release";
    public const string UnroutedCommandCode = "unrouted_command";
    public const string ShutdownCode = "shutdown";

    public static QueueName QueueName { get; } = new(QueueNameValue);

    /// <summary>The four lanes in priority order.</summary>
    public static IReadOnlyList<QueueLane> Lanes { get; } = [QueueLane.Control, QueueLane.Turns, QueueLane.Titles, QueueLane.Housekeeping];

    private readonly INoeQueue _queue;
    private readonly OutboxEffectHandlerRegistry _handlers;
    private readonly IOwnerEpochTracker _epochs;
    private readonly IOutboxRetirementLog _retirements;
    private readonly IRunAttemptStore? _attempts;
    private readonly AdmittedCommandDispatcher? _commandDispatcher;
    private readonly ISqliteWriteExecutor? _writer;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly FrozenDictionary<QueueLane, LaneState> _lanes;
    private readonly ConcurrentDictionary<ThreadId, ThreadPending> _pending = new();
    private readonly ConcurrentDictionary<(long ItemId, long LeaseToken), InFlightEffect> _inFlight = new();

    public FourLaneOutbox(
        INoeQueue queue,
        OutboxEffectHandlerRegistry handlers,
        ProcessIncarnation incarnation,
        IOwnerEpochTracker epochs,
        FourLaneOutboxOptions? options = null,
        IOutboxRetirementLog? retirements = null,
        IRunAttemptStore? attempts = null,
        TimeProvider? timeProvider = null,
        ILogger<FourLaneOutbox>? logger = null,
        AdmittedCommandDispatcher? commandDispatcher = null,
        ISqliteWriteExecutor? writer = null)
    {
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _handlers = handlers ?? throw new ArgumentNullException(nameof(handlers));
        Incarnation = incarnation ?? throw new ArgumentNullException(nameof(incarnation));
        _epochs = epochs ?? throw new ArgumentNullException(nameof(epochs));
        Options = options ?? new FourLaneOutboxOptions();
        Options.Validate();
        _retirements = retirements ?? new InMemoryOutboxRetirementLog();
        _attempts = attempts;
        _commandDispatcher = commandDispatcher;
        _writer = writer;
        _time = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        _lanes = Lanes.ToFrozenDictionary(static lane => lane, lane => new LaneState(lane, Options.GetLimits(lane), _time));
    }

    public ProcessIncarnation Incarnation { get; }
    public FourLaneOutboxOptions Options { get; }
    public IOutboxRetirementLog Retirements => _retirements;
    internal INoeQueue Queue => _queue;
    internal TimeProvider Time => _time;
    internal ILogger Logger => _logger;

    /// <summary>
    /// Ordering key of a thread's effects in one lane: <c>thread:{threadId}:{lane}</c>. The queue engine computes the
    /// ordering-group head queue-wide (§5.5), so the key is lane-scoped: a bare <c>thread:{threadId}</c> would make a
    /// thread's <c>control</c> interrupt wait behind that same thread's in-flight <c>turns</c> item or a saturated
    /// <c>housekeeping</c> backlog. FIFO therefore holds per thread within a lane, and lanes stay independent.
    /// </summary>
    public static string OrderingKeyFor(ThreadId threadId, QueueLane lane) => $"thread:{threadId.Value}:{OutboxEnvelope.LaneName(lane)}";

    public static string DefaultIdempotencyKey(EffectId effectId) => $"effect:{effectId.Value}";

    public OutboxLaneSnapshot GetLaneSnapshot(QueueLane lane) => GetLane(lane).Snapshot();

    /// <summary>Creates the consumer of one lane; the hosted service runs one per lane.</summary>
    public OutboxLaneWorker CreateWorker(QueueLane lane) => new(this, GetLane(lane).Limits, lane);

    public async ValueTask<NoeResult<OutboxEnqueueReceipt>> EnqueueAsync(OutboxEffectRequest request, CancellationToken ct)
    {
        var prepared = Prepare(request);
        if (!prepared.IsSuccess)
            return NoeResult<OutboxEnqueueReceipt>.Failure(prepared.Error);

        var item = prepared.Value;
        var result = await _queue.EnqueueAsync(QueueName, item.Request, ct).ConfigureAwait(false);
        if (result.Status == EnqueueStatus.IdempotencyConflict)
        {
            return NoeResult<OutboxEnqueueReceipt>.Failure(NoeErrorCode.IdempotencyConflict,
                $"Idempotency key '{item.IdempotencyKey}' is already bound to a different effect payload.");
        }

        Track(item);
        return NoeResult<OutboxEnqueueReceipt>.Success(item.Receipt(result));
    }

    /// <summary>Enqueues inside the caller's <c>noe.db</c> transaction (planned in the same commit as its cause).</summary>
    public NoeResult<OutboxEnqueueReceipt> Enqueue(IWriteUnit unit, OutboxEffectRequest request)
    {
        ArgumentNullException.ThrowIfNull(unit);
        var prepared = Prepare(request);
        if (!prepared.IsSuccess)
            return NoeResult<OutboxEnqueueReceipt>.Failure(prepared.Error);

        var item = prepared.Value;
        _queue.Enqueue(unit, QueueName, item.Request);
        Track(item);
        return NoeResult<OutboxEnqueueReceipt>.Success(item.Receipt(null));
    }

    /// <summary>
    /// Startup sweep: drains every lane once and retires each item produced by an earlier process incarnation (or under a
    /// superseded epoch) without dispatching it. Items of the current incarnation are held until the lane is drained and
    /// then released back, so each is inspected exactly once. Run it before the lane workers start; the workers fence
    /// every lease the same way, so the sweep is about prompt, recorded cleanup rather than correctness.
    /// </summary>
    public async ValueTask<OutboxRetirementReport> RetireStaleIncarnationsAsync(CancellationToken ct)
    {
        if (_writer is not null)
            return await RetireStaleIncarnationsSqliteAsync(ct).ConfigureAwait(false);

        int retired = 0, released = 0, deadLettered = 0;
        foreach (var lane in Lanes)
        {
            var fresh = new List<QueueLease>();
            int inspected = 0;
            try
            {
                while (inspected < Options.MaxSweepItemsPerLane)
                {
                    var leases = await _queue.DequeueAsync(QueueName, lane, Options.SweepBatchSize, Options.VisibilityTimeout, ct)
                        .ConfigureAwait(false);
                    if (leases.Count == 0)
                        break;

                    foreach (var lease in leases)
                    {
                        inspected++;
                        switch (await TriageAsync(lease).ConfigureAwait(false))
                        {
                            case OutboxDispatchOutcome.Retired: retired++; break;
                            case OutboxDispatchOutcome.DeadLettered: deadLettered++; break;
                            default: fresh.Add(lease); break;
                        }
                    }
                }
            }
            finally
            {
                foreach (var lease in fresh)
                {
                    if (await ReleaseAsync(lease).ConfigureAwait(false))
                        released++;
                }
            }
        }

        if (retired + deadLettered > 0)
        {
            _logger.LogInformation("Outbox startup sweep retired {Retired} stale effects and dead-lettered {DeadLettered} malformed items (incarnation {Incarnation}).",
                retired, deadLettered, Incarnation.Id);
        }

        return new OutboxRetirementReport(retired, 0, released, deadLettered, 0);
    }

    private async ValueTask<OutboxRetirementReport> RetireStaleIncarnationsSqliteAsync(CancellationToken ct)
    {
        var writer = _writer!;
        int retired = 0, released = 0, deadLettered = 0;
        var pendingRetirements = new List<(OutboxEnvelope Envelope, OutboxRetirementReason Reason, long ItemId)>();

        foreach (var lane in Lanes)
        {
            string laneName = OutboxEnvelope.LaneName(lane);
            var (laneRetired, laneReleased, laneDeadLettered, laneRetirements) = await writer.ExecuteAsync(
                (unit, token) =>
                {
                    token.ThrowIfCancellationRequested();
                    long nowMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
                    int r = 0, rel = 0, dead = 0;
                    var ret = new List<(OutboxEnvelope, OutboxRetirementReason, long)>();

                    using var select = unit.Connection.CreateCommand();
                    select.Transaction = unit.Transaction;
                    select.CommandText = """
                        SELECT id, idempotency_key, correlation_id, ordering_key, payload_json
                        FROM queue_items
                        WHERE queue_name = $queue AND lane = $lane AND status = 'ready'
                        ORDER BY priority DESC, seq ASC
                        LIMIT $limit
                        """;
                    AddParameter(select, "$queue", QueueNameValue);
                    AddParameter(select, "$lane", laneName);
                    AddParameter(select, "$limit", Options.MaxSweepItemsPerLane);

                    var rows = new List<(long Id, string? IdempotencyKey, string? CorrelationId, string? OrderingKey, string PayloadJson)>();
                    using (var reader = select.ExecuteReader())
                    {
                        while (reader.Read())
                        {
                            rows.Add((
                                reader.GetInt64(0),
                                reader.IsDBNull(1) ? null : reader.GetString(1),
                                reader.IsDBNull(2) ? null : reader.GetString(2),
                                reader.IsDBNull(3) ? null : reader.GetString(3),
                                reader.GetString(4)));
                        }
                    }

                    bool notifyLane = false;
                    foreach (var row in rows)
                    {
                        token.ThrowIfCancellationRequested();
                        if (row.IdempotencyKey is not null && row.CorrelationId == $"command:{row.IdempotencyKey}")
                        {
                            rel++;
                            continue;
                        }

                        if (!OutboxEnvelope.TryParse(row.PayloadJson, out var envelope))
                        {
                            if (DeadLetterReadyRow(unit, row.Id, $"{MalformedEnvelopeCode}: {MalformedEnvelopeCode}", nowMs))
                            {
                                dead++;
                                notifyLane |= row.OrderingKey is not null;
                            }
                            continue;
                        }

                        if (FenceOf(envelope) is { } reason)
                        {
                            string error = reason == OutboxRetirementReason.StaleIncarnation
                                ? $"{RetiredStaleIncarnationCode}: retired: produced by an earlier process incarnation"
                                : $"{RetiredStaleEpochCode}: retired: owner epoch superseded";
                            if (DeadLetterReadyRow(unit, row.Id, error, nowMs))
                            {
                                Untrack(envelope, row.IdempotencyKey);
                                ret.Add((envelope, reason, row.Id));
                                r++;
                                notifyLane |= row.OrderingKey is not null;
                            }
                            continue;
                        }

                        rel++;
                    }

                    if (notifyLane)
                        unit.RegisterPostCommitTopic(new TopicKey($"queue:{QueueNameValue}:{laneName}"));

                    return ValueTask.FromResult((r, rel, dead, ret));
                }, ct).ConfigureAwait(false);

            retired += laneRetired;
            released += laneReleased;
            deadLettered += laneDeadLettered;
            pendingRetirements.AddRange(laneRetirements);

            var laneState = GetLaneOrNull(lane);
            for (int i = 0; i < laneDeadLettered; i++)
                laneState?.Count(OutboxDispatchOutcome.DeadLettered);
            for (int i = 0; i < laneReleased; i++)
                laneState?.Count(OutboxDispatchOutcome.Released);
        }

        foreach (var (envelope, reason, itemId) in pendingRetirements)
        {
            await RecordRetirementAsync(envelope, reason, wasInFlight: false, queueItemId: itemId).ConfigureAwait(false);
            GetLaneOrNull(envelope.Lane)?.Count(OutboxDispatchOutcome.Retired);
        }

        if (retired + deadLettered > 0)
        {
            _logger.LogInformation("Outbox startup sweep retired {Retired} stale effects and dead-lettered {DeadLettered} malformed items (incarnation {Incarnation}).",
                retired, deadLettered, Incarnation.Id);
        }

        return new OutboxRetirementReport(retired, 0, released, deadLettered, 0);
    }

    private static bool DeadLetterReadyRow(IWriteUnit unit, long id, string error, long nowMs)
    {
        using var update = unit.Connection.CreateCommand();
        update.Transaction = unit.Transaction;
        update.CommandText = """
            UPDATE queue_items
            SET status = 'dead', last_error = $error, updated_at_ms = $now
            WHERE id = $id AND status = 'ready'
            """;
        AddParameter(update, "$error", error);
        AddParameter(update, "$now", nowMs);
        AddParameter(update, "$id", id);
        return update.ExecuteNonQuery() == 1;
    }

    private static void AddParameter(System.Data.Common.DbCommand command, string name, object? value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        command.Parameters.Add(parameter);
    }

    /// <summary>
    /// Ownership moved: raises the thread's epoch to <paramref name="currentEpoch"/>, cancels in-flight effects of older
    /// epochs, cancels still-ready ones by idempotency key and records each retirement. Leased items that could not be
    /// cancelled are counted as deferred and are retired by the dispatch fence.
    /// </summary>
    public async ValueTask<OutboxRetirementReport> RetireStaleEpochAsync(ThreadId threadId, OwnerEpoch currentEpoch, CancellationToken ct)
    {
        var current = _epochs.Advance(threadId, currentEpoch);

        int inFlightCancelled = 0;
        foreach (var entry in _inFlight.Values)
        {
            if (entry.ThreadId == threadId && entry.OwnerEpoch < current && entry.TryRetireByEpoch())
                inFlightCancelled++;
        }

        int retired = 0, deferred = 0;
        if (_pending.TryGetValue(threadId, out var pending))
        {
            foreach (var (key, effect) in pending.TakeOlderThan(current))
            {
                if (await _queue.CancelByKeyAsync(QueueName, key, ct).ConfigureAwait(false))
                {
                    retired++;
                    await RecordRetirementAsync(effect.Envelope, OutboxRetirementReason.StaleEpoch, wasInFlight: false, queueItemId: null)
                        .ConfigureAwait(false);
                }
                else
                {
                    deferred++;
                }
            }
        }

        return new OutboxRetirementReport(retired, inFlightCancelled, 0, 0, deferred);
    }

    /// <summary>
    /// Processes one lease end to end: fence (incarnation, epoch), handler lookup, lane permit, dispatch and ack/nack.
    /// Lane workers call it; it is public so custom consumers and tests can drive it.
    /// </summary>
    public async ValueTask<OutboxDispatchOutcome> ProcessLeaseAsync(QueueLease lease, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(lease);
        if (AdmittedCommandDispatcher.CanDispatch(lease))
            return await ProcessAdmittedCommandAsync(lease, ct).ConfigureAwait(false);

        if (!OutboxEnvelope.TryParse(lease.PayloadJson, out var envelope) || !_lanes.TryGetValue(lease.Lane, out var lane))
            return await DeadLetterAsync(lease, null, OutboxFailureClass.InvalidPayload, MalformedEnvelopeCode).ConfigureAwait(false);

        if (FenceOf(envelope) is { } staleReason)
            return await RetireAsync(lease, envelope, staleReason, wasInFlight: false).ConfigureAwait(false);

        if (!_handlers.TryGet(envelope.EffectType, out var handler))
        {
            _logger.LogWarning("No outbox handler for effect type {EffectType}; dead-lettering effect {EffectId}.", envelope.EffectType, envelope.EffectId.Value);
            return await DeadLetterAsync(lease, envelope, OutboxFailureClass.UnknownEffectType, null).ConfigureAwait(false);
        }

        using var keeper = new LeaseKeeper(_queue, lease, Options.VisibilityTimeout, _time);
        using var dispatchCts = CancellationTokenSource.CreateLinkedTokenSource(ct, keeper.LostToken);

        SemaphoreLease permit;
        try
        {
            permit = await AcquirePermitAsync(lane, envelope, dispatchCts.Token).ConfigureAwait(false);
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
            var inFlight = new InFlightEffect(envelope.ThreadId, envelope.OwnerEpoch, dispatchCts.Token);
            var inFlightKey = (lease.Id, lease.LeaseToken);
            _inFlight[inFlightKey] = inFlight;
            try
            {
                // Re-check after registration: ownership may have moved while the lease waited for a permit.
                if (FenceOf(envelope) is { } lateReason)
                    return await RetireAsync(lease, envelope, lateReason, wasInFlight: false).ConfigureAwait(false);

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
                _inFlight.TryRemove(new KeyValuePair<(long ItemId, long LeaseToken), InFlightEffect>(inFlightKey, inFlight));
                inFlight.Dispose();
            }
        }
    }

    /// <summary>
    /// Routes an E02b admitted command on the shared <c>effects</c> queue without treating it as a malformed
    /// <see cref="OutboxEnvelope"/>. When no <see cref="AdmittedCommandDispatcher"/> is configured, the lease is
    /// released (never dead-lettered) so a dedicated command consumer can handle it.
    /// </summary>
    private async ValueTask<OutboxDispatchOutcome> ProcessAdmittedCommandAsync(QueueLease lease, CancellationToken ct)
    {
        var lane = GetLaneOrNull(lease.Lane);
        if (_commandDispatcher is null)
        {
            if (lease.Attempt >= lease.MaxAttempts)
            {
                // Avoid calling NackAsync on the final attempt, which would mark the item dead in the queue engine.
                _logger.LogDebug("Leaving unrouted admitted command lease {LeaseId} on final attempt to expire instead of dead-lettering.", lease.Id);
                return lane?.Count(OutboxDispatchOutcome.Abandoned) ?? OutboxDispatchOutcome.Abandoned;
            }

            var nack = await _queue.NackAsync(lease,
                    new QueueFailure("no admitted command dispatcher registered", UnroutedCommandCode, RetryAfter: TimeSpan.FromSeconds(1)),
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

        using var keeper = new LeaseKeeper(_queue, lease, Options.VisibilityTimeout, _time);
        using var dispatchCts = CancellationTokenSource.CreateLinkedTokenSource(ct, keeper.LostToken);
        try
        {
            lane?.Increment(ref lane.Dispatched);
            var cmdOutcome = await _commandDispatcher.DispatchAsync(lease, dispatchCts.Token).ConfigureAwait(false);
            var outcome = cmdOutcome switch
            {
                CommandDispatchOutcome.Completed => OutboxDispatchOutcome.Acked,
                CommandDispatchOutcome.Requeued => OutboxDispatchOutcome.Requeued,
                CommandDispatchOutcome.DeadLettered => OutboxDispatchOutcome.DeadLettered,
                _ => OutboxDispatchOutcome.LeaseLost,
            };
            return lane?.Count(outcome) ?? outcome;
        }
        catch (OperationCanceledException) when (keeper.Lost)
        {
            return lane?.Count(OutboxDispatchOutcome.LeaseLost) ?? OutboxDispatchOutcome.LeaseLost;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return lane is not null
                ? await AbandonAsync(lease, lane).ConfigureAwait(false)
                : OutboxDispatchOutcome.Abandoned;
        }
    }

    /// <summary>Retires or dead-letters a stale/malformed lease; returns <see cref="OutboxDispatchOutcome.Released"/> for a fresh one or an admitted command (still held).</summary>
    private async ValueTask<OutboxDispatchOutcome> TriageAsync(QueueLease lease)
    {
        if (AdmittedCommandDispatcher.CanDispatch(lease))
            return OutboxDispatchOutcome.Released;

        if (!OutboxEnvelope.TryParse(lease.PayloadJson, out var envelope))
            return await DeadLetterAsync(lease, null, OutboxFailureClass.InvalidPayload, MalformedEnvelopeCode).ConfigureAwait(false);

        if (FenceOf(envelope) is { } reason)
            return await RetireAsync(lease, envelope, reason, wasInFlight: false).ConfigureAwait(false);

        return OutboxDispatchOutcome.Released;
    }

    private async ValueTask<bool> ReleaseAsync(QueueLease lease)
    {
        if (lease.Attempt >= lease.MaxAttempts)
        {
            _logger.LogDebug("Leaving fresh lease {LeaseId} on final attempt to expire instead of dead-lettering during startup sweep.", lease.Id);
            return false;
        }

        var outcome = await _queue.NackAsync(lease,
                new QueueFailure("released by the startup retirement sweep", SweepReleaseCode, RetryAfter: TimeSpan.Zero), CancellationToken.None)
            .ConfigureAwait(false);
        var lane = GetLaneOrNull(lease.Lane);
        if (outcome == NackOutcome.DeadLettered)
        {
            if (OutboxEnvelope.TryParse(lease.PayloadJson, out var envelope))
                Untrack(envelope, lease.IdempotencyKey);
            lane?.Count(OutboxDispatchOutcome.DeadLettered);
            return false;
        }
        lane?.Count(OutboxDispatchOutcome.Released);
        return outcome == NackOutcome.Requeued;
    }

    private OutboxRetirementReason? FenceOf(OutboxEnvelope envelope)
    {
        if (envelope.ProcessIncarnation != Incarnation.Id)
            return OutboxRetirementReason.StaleIncarnation;
        if (_epochs.IsStale(envelope.ThreadId, envelope.OwnerEpoch))
            return OutboxRetirementReason.StaleEpoch;
        return null;
    }

    private async ValueTask<SemaphoreLease> AcquirePermitAsync(LaneState lane, OutboxEnvelope envelope, CancellationToken ct)
    {
        var priority = envelope.Foreground ? TurnPriority.Foreground : TurnPriority.Background;
        Interlocked.Increment(ref lane.Waiting);
        try
        {
            while (true)
            {
                var permit = await lane.Permits.TryAcquireAsync(priority, lane.Limits.SlotWait, ct).ConfigureAwait(false);
                if (permit is not null)
                    return permit;

                // Saturated past slotWait: keep waiting (the lease keeper renews visibility) but make it observable.
                lane.Increment(ref lane.SlotWaitTimeouts);
                ExecutionEventsTelemetry.SlotWaitTimeouts.Add(1, ExecutionEventsTelemetry.Lane(lane.Name));
                _logger.LogDebug("Outbox lane {Lane} saturated: effect {EffectId} waited longer than {SlotWait}.",
                    lane.Name, envelope.EffectId.Value, lane.Limits.SlotWait);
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
                return lane.Count(await _queue.AckAsync(lease, CancellationToken.None).ConfigureAwait(false)
                    ? OutboxDispatchOutcome.Acked
                    : OutboxDispatchOutcome.LeaseLost);

            case OutboxEffectStatus.Retry:
            {
                var failure = result.Failure ?? OutboxFailureClass.Transient;
                string code = OutboxFailureClassifier.Code(failure);
                var nack = await _queue.NackAsync(lease, new QueueFailure(result.Reason ?? code, code, RetryAfter: result.RetryAfter), CancellationToken.None)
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
        var nack = await _queue.NackAsync(lease, new QueueFailure(reason ?? code, code, Permanent: true), CancellationToken.None)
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
        var nack = await _queue.NackAsync(lease, failure, CancellationToken.None).ConfigureAwait(false);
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
            await _queue.NackAsync(lease, new QueueFailure("abandoned at shutdown", ShutdownCode, RetryAfter: TimeSpan.Zero), CancellationToken.None)
                .ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogDebug(ex, "Could not hand back effect lease {LeaseId} at shutdown; it will expire.", lease.Id);
        }
        return lane.Count(OutboxDispatchOutcome.Abandoned);
    }

    private async ValueTask RecordRetirementAsync(OutboxEnvelope envelope, OutboxRetirementReason reason, bool wasInFlight, long? queueItemId)
    {
        var now = _time.GetUtcNow();
        _retirements.Record(new OutboxRetirement(envelope.EffectId, envelope.EffectType, envelope.Lane, envelope.ThreadId, envelope.OwnerEpoch,
            envelope.ProcessIncarnation, envelope.RunId, reason, wasInFlight, queueItemId, now));
        var lane = GetLaneOrNull(envelope.Lane);
        if (lane is not null && queueItemId is null)
            lane.Increment(ref lane.Retired);
        ExecutionEventsTelemetry.EffectsRetired.Add(1, ExecutionEventsTelemetry.Lane(EnvelopeLaneName(envelope), "reason",
            reason == OutboxRetirementReason.StaleIncarnation ? "stale_incarnation" : "stale_epoch"));
        _logger.LogInformation("Retired {Reason} effect {EffectId} ({EffectType}) of thread {ThreadId} at epoch {Epoch}.",
            reason, envelope.EffectId.Value, envelope.EffectType, envelope.ThreadId.Value, envelope.OwnerEpoch.Value);

        if (_attempts is null || envelope.RunId is not { } runId || envelope.Lane != QueueLane.Turns)
            return;

        try
        {
            var attemptId = TryExtractAttemptId(envelope.PayloadJson);
            var target = attemptId is { } boundAttemptId
                ? await _attempts.GetAsync(boundAttemptId, CancellationToken.None).ConfigureAwait(false)
                : await _attempts.GetLatestAsync(runId, CancellationToken.None).ConfigureAwait(false);
            if (target is null || target.IsTerminal || target.Attempt.RunId != runId ||
                target.Attempt.ThreadId != envelope.ThreadId || target.Attempt.OwnerEpoch > envelope.OwnerEpoch)
                return;

            // A turn retired on restart becomes Interrupted (eligible for one gated continue); one fenced by a newer owner
            // is Cancelled and left to the new owner.
            var (status, endReason) = reason == OutboxRetirementReason.StaleIncarnation
                ? (RunStatus.Interrupted, RunAttemptEndReason.RetiredOnRestart)
                : (RunStatus.Cancelled, RunAttemptEndReason.StaleEpoch);
            await _attempts.UpsertAsync(target with
            {
                Attempt = target.Attempt with { Status = status, EndedAt = now, EndReason = endReason },
            }, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            _logger.LogWarning(ex, "Could not mark run {RunId} after retiring effect {EffectId}.", runId.Value, envelope.EffectId.Value);
        }
    }

    private static RunAttemptId? TryExtractAttemptId(string payloadJson)
    {
        try
        {
            using var document = JsonDocument.Parse(payloadJson);
            if (document.RootElement.ValueKind == JsonValueKind.Object &&
                document.RootElement.TryGetProperty("attemptId", out var property) &&
                property.ValueKind == JsonValueKind.String &&
                RunAttemptId.TryParse(property.GetString(), out var attemptId))
            {
                return attemptId;
            }
        }
        catch (JsonException)
        {
            // Payload is not a JSON object with attemptId; fall back to latest attempt for the run.
        }
        return null;
    }

    private NoeResult<PreparedEffect> Prepare(OutboxEffectRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (!_lanes.ContainsKey(request.Lane))
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, $"Lane {request.Lane} is not an effects outbox lane.");
        if (string.IsNullOrWhiteSpace(request.EffectType))
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, "EffectType is required.");
        if (string.IsNullOrEmpty(request.ThreadId.Value))
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, "ThreadId is required.");
        if (!_handlers.Contains(request.EffectType))
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, $"No outbox handler is registered for effect type '{request.EffectType}'.");
        if (request.IdempotencyKey is { } explicitKey && string.IsNullOrWhiteSpace(explicitKey))
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, "IdempotencyKey cannot be blank.");
        if (request.MaxAttempts is < 1)
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, "MaxAttempts must be at least 1.");
        if (_epochs.IsStale(request.ThreadId, request.OwnerEpoch))
        {
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.StaleEpoch,
                $"Thread {request.ThreadId.Value} is owned at epoch {_epochs.GetCurrent(request.ThreadId)}; epoch {request.OwnerEpoch} is stale.");
        }

        var effectId = request.EffectId ?? EffectId.New();
        var envelope = new OutboxEnvelope(effectId, request.EffectType, request.Lane, request.ThreadId, request.OwnerEpoch, Incarnation.Id,
            request.Foreground, request.RunId, _time.GetUtcNow(), request.PayloadJson);
        string payload;
        try
        {
            payload = envelope.Serialize();
        }
        catch (Exception ex) when (ex is JsonException or ArgumentException or InvalidOperationException)
        {
            return NoeResult<PreparedEffect>.Failure(NoeErrorCode.ValidationFailed, "PayloadJson must be a single valid JSON value.");
        }

        _epochs.Advance(request.ThreadId, request.OwnerEpoch);
        string key = request.IdempotencyKey ?? DefaultIdempotencyKey(effectId);
        string ordering = OrderingKeyFor(request.ThreadId, request.Lane);
        var queueRequest = new EnqueueRequest
        {
            PayloadJson = payload,
            IdempotencyKey = key,
            OrderingKey = ordering,
            Lane = request.Lane,
            Priority = request.Foreground ? 10 : 0,
            NotBefore = request.NotBefore,
            MaxAttempts = request.MaxAttempts ?? Options.DefaultMaxAttempts,
            AuthorityTerm = request.AuthorityTerm,
            CorrelationId = request.CorrelationId,
        };
        return NoeResult<PreparedEffect>.Success(new PreparedEffect(envelope, queueRequest, key, ordering));
    }

    private void Track(PreparedEffect item)
    {
        var lane = GetLane(item.Envelope.Lane);
        lane.Increment(ref lane.Enqueued);
        ExecutionEventsTelemetry.EffectsEnqueued.Add(1, ExecutionEventsTelemetry.Lane(lane.Name));
        _pending.GetOrAdd(item.Envelope.ThreadId, static _ => new ThreadPending()).Add(item.IdempotencyKey, new PendingEffect(item.Envelope));
    }

    private void Untrack(OutboxEnvelope envelope, string? idempotencyKey)
    {
        if (idempotencyKey is not null && _pending.TryGetValue(envelope.ThreadId, out var pending))
            pending.Remove(idempotencyKey);
    }

    private LaneState GetLane(QueueLane lane) =>
        _lanes.TryGetValue(lane, out var state) ? state : throw new ArgumentOutOfRangeException(nameof(lane), lane, "The effects outbox has no such lane.");

    private LaneState? GetLaneOrNull(QueueLane lane) => _lanes.GetValueOrDefault(lane);

    private static string EnvelopeLaneName(OutboxEnvelope envelope) => OutboxEnvelope.LaneName(envelope.Lane);

    private sealed record PreparedEffect(OutboxEnvelope Envelope, EnqueueRequest Request, string IdempotencyKey, string OrderingKey)
    {
        public OutboxEnqueueReceipt Receipt(EnqueueResult? result) => new(Envelope.EffectId, IdempotencyKey, Envelope.Lane, OrderingKey, result);
    }

    private sealed record PendingEffect(OutboxEnvelope Envelope);

    /// <summary>Effects this process enqueued for one thread and has not yet seen finish (owner-local index).</summary>
    private sealed class ThreadPending
    {
        private readonly Lock _gate = new();
        private readonly Dictionary<string, PendingEffect> _items = new(StringComparer.Ordinal);

        public void Add(string key, PendingEffect effect)
        {
            lock (_gate)
                _items[key] = effect;
        }

        public void Remove(string key)
        {
            lock (_gate)
                _items.Remove(key);
        }

        public List<KeyValuePair<string, PendingEffect>> TakeOlderThan(OwnerEpoch epoch)
        {
            lock (_gate)
            {
                var stale = _items.Where(kv => kv.Value.Envelope.OwnerEpoch < epoch).ToList();
                foreach (var kv in stale)
                    _items.Remove(kv.Key);
                return stale;
            }
        }
    }

    private sealed class InFlightEffect : IDisposable
    {
        private readonly CancellationTokenSource _cts;
        private int _retired;

        public InFlightEffect(ThreadId threadId, OwnerEpoch ownerEpoch, CancellationToken dispatchToken)
        {
            ThreadId = threadId;
            OwnerEpoch = ownerEpoch;
            _cts = CancellationTokenSource.CreateLinkedTokenSource(dispatchToken);
        }

        public ThreadId ThreadId { get; }
        public OwnerEpoch OwnerEpoch { get; }
        public CancellationToken Token => _cts.Token;
        public bool RetiredByEpoch => Volatile.Read(ref _retired) != 0;

        public bool TryRetireByEpoch()
        {
            if (Interlocked.Exchange(ref _retired, 1) != 0)
                return false;
            try
            {
                _cts.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // Finished concurrently; the flag still fences completion.
            }
            return true;
        }

        public void Dispose() => _cts.Dispose();
    }

    /// <summary>Renews a lease's visibility every half period while it is held; signals when the lease is lost.</summary>
    private sealed class LeaseKeeper : IDisposable
    {
        private readonly INoeQueue _queue;
        private readonly QueueLease _lease;
        private readonly TimeSpan _visibility;
        private readonly CancellationTokenSource _lost = new();
        private readonly ITimer _timer;
        private int _extending;
        private int _disposed;

        public LeaseKeeper(INoeQueue queue, QueueLease lease, TimeSpan visibility, TimeProvider time)
        {
            _queue = queue;
            _lease = lease;
            _visibility = visibility;
            var period = visibility / 2;
            _timer = time.CreateTimer(static state => ((LeaseKeeper)state!).Tick(), this, period, period);
        }

        public CancellationToken LostToken => _lost.Token;
        public bool Lost => _lost.IsCancellationRequested;

        private void Tick()
        {
            if (Volatile.Read(ref _disposed) != 0 || Interlocked.Exchange(ref _extending, 1) != 0)
                return;
            _ = ExtendAsync();
        }

        private async Task ExtendAsync()
        {
            try
            {
                bool extended = await _queue.ExtendAsync(_lease, _visibility, CancellationToken.None).ConfigureAwait(false);
                if (!extended && Volatile.Read(ref _disposed) == 0)
                    await _lost.CancelAsync().ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                // Transient renewal failure: the next tick retries before the lease can expire.
            }
            finally
            {
                Volatile.Write(ref _extending, 0);
            }
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) != 0)
                return;
            _timer.Dispose();
            _lost.Dispose();
        }
    }

    private sealed class LaneState
    {
        public LaneState(QueueLane lane, OutboxLaneLimits limits, TimeProvider time)
        {
            Lane = lane;
            Name = OutboxEnvelope.LaneName(lane);
            Limits = limits;
            Permits = new ForegroundReservedSemaphore(limits.HardCap, limits.ReservedForeground, time);
        }

        public QueueLane Lane { get; }
        public string Name { get; }
        public OutboxLaneLimits Limits { get; }
        public ForegroundReservedSemaphore Permits { get; }

        public int Waiting;
        public long Enqueued;
        public long Dispatched;
        public long Acked;
        public long Requeued;
        public long DeadLettered;
        public long Retired;
        public long Released;
        public long SlotWaitTimeouts;
        public long LeaseLost;

        public void Increment(ref long counter) => Interlocked.Increment(ref counter);

        public OutboxDispatchOutcome Count(OutboxDispatchOutcome outcome)
        {
            switch (outcome)
            {
                case OutboxDispatchOutcome.Acked: Interlocked.Increment(ref Acked); break;
                case OutboxDispatchOutcome.Requeued: Interlocked.Increment(ref Requeued); break;
                case OutboxDispatchOutcome.DeadLettered: Interlocked.Increment(ref DeadLettered); break;
                case OutboxDispatchOutcome.Retired: Interlocked.Increment(ref Retired); break;
                case OutboxDispatchOutcome.Released: Interlocked.Increment(ref Released); break;
                case OutboxDispatchOutcome.LeaseLost: Interlocked.Increment(ref LeaseLost); break;
            }
            ExecutionEventsTelemetry.EffectsOutcome.Add(1, ExecutionEventsTelemetry.Lane(Name, "outcome", outcome.ToString()));
            return outcome;
        }

        public OutboxLaneSnapshot Snapshot() => new(
            Lane, Limits, Permits.ActiveForeground, Permits.ActiveBackground, Volatile.Read(ref Waiting),
            Interlocked.Read(ref Enqueued), Interlocked.Read(ref Dispatched), Interlocked.Read(ref Acked), Interlocked.Read(ref Requeued),
            Interlocked.Read(ref DeadLettered), Interlocked.Read(ref Retired), Interlocked.Read(ref Released),
            Interlocked.Read(ref SlotWaitTimeouts), Interlocked.Read(ref LeaseLost));
    }
}
