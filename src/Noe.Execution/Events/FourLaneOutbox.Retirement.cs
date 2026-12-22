using System.Data.Common;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Execution.Admission;
using Noe.Primitives;

namespace Noe.Execution.Events;

public sealed partial class FourLaneOutbox
{
    /// <summary>
    /// Startup: a lease on the <c>effects</c> queue can only belong to a process that is gone, because one process owns
    /// the data directory. Take the items back now instead of waiting for the leases to expire. Unlike a planned
    /// restart this counts as an attempt, so a turn that keeps crashing the process ends as a dead letter. Call it
    /// before any consumer starts.
    /// </summary>
    public async ValueTask<int> ReclaimAbandonedLeasesAsync(CancellationToken ct)
    {
        if (_writer.Value is not { } writer)
            return 0;
        int reclaimed = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var update = unit.Connection.CreateCommand();
            update.Transaction = unit.Transaction;
            update.CommandText = """
                UPDATE queue_items
                SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
                    visible_at_ms = $now,
                    last_error = 'owner_restarted',
                    lease_owner = NULL,
                    lease_token = NULL,
                    lease_expires_ms = NULL,
                    updated_at_ms = $now
                WHERE queue_name = $queue AND status = 'leased'
                """;
            AddParameter(update, "$now", _time.GetUtcNow().ToUnixTimeMilliseconds());
            AddParameter(update, "$queue", QueueNameValue);
            return ValueTask.FromResult(update.ExecuteNonQuery());
        }, ct).ConfigureAwait(false);
        if (reclaimed > 0)
            _logger.LogInformation("Reclaimed {Count} effects that the previous process was working on.", reclaimed);
        return reclaimed;
    }

    /// <summary>
    /// Startup sweep: drains every lane once and retires each item produced by an earlier process incarnation (or under a
    /// superseded epoch) without dispatching it. Items of the current incarnation are held until the lane is drained and
    /// then released back, so each is inspected exactly once. Run it before the lane workers start; the workers fence
    /// every lease the same way, so the sweep is about prompt, recorded cleanup rather than correctness.
    /// </summary>
    public async ValueTask<OutboxRetirementReport> RetireStaleIncarnationsAsync(CancellationToken ct)
    {
        if (_writer.Value is { } writer)
            return await RetireStaleIncarnationsSqliteAsync(writer, ct).ConfigureAwait(false);

        int retired = 0, released = 0, deadLettered = 0;
        foreach (var lane in Lanes)
        {
            var fresh = new List<QueueLease>();
            int inspected = 0;
            try
            {
                while (inspected < Options.MaxSweepItemsPerLane)
                {
                    var leases = await _queue.Value.DequeueAsync(QueueName, lane, Options.SweepBatchSize, Options.VisibilityTimeout, ct)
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

    /// <summary>
    /// Ownership moved: raises the thread's epoch to <paramref name="currentEpoch"/>, cancels in-flight effects of older
    /// epochs, cancels still-ready ones by idempotency key and records each retirement. Leased items that could not be
    /// cancelled are counted as deferred and are retired by the dispatch fence.
    /// </summary>
    public async ValueTask<OutboxRetirementReport> RetireStaleEpochAsync(ThreadId threadId, OwnerEpoch currentEpoch, CancellationToken ct)
    {
        var current = _epochs.Advance(threadId, currentEpoch);
        int inFlightCancelled = _inFlight.RetireOlderThan(threadId, current);

        int retired = 0, deferred = 0;
        if (_pending.TryGetValue(threadId, out var pending))
        {
            var (stale, shouldEvict) = pending.TakeOlderThan(current);
            if (shouldEvict)
                _pending.TryRemove(new KeyValuePair<ThreadId, ThreadPending>(threadId, pending));

            foreach (var (key, effect) in stale)
            {
                if (await _queue.Value.CancelByKeyAsync(QueueName, key, ct).ConfigureAwait(false))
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

    private async ValueTask<OutboxRetirementReport> RetireStaleIncarnationsSqliteAsync(ISqliteWriteExecutor writer, CancellationToken ct)
    {
        int retired = 0, released = 0, deadLettered = 0;

        // First replay any persisted retirements left behind by an earlier crashed sweep.
        retired += await DrainPersistedRetirementsAsync(writer, laneFilter: null, ct).ConfigureAwait(false);

        foreach (var lane in Lanes)
        {
            string laneName = OutboxEnvelope.LaneName(lane);
            var (laneRetired, laneReleased, laneDeadLettered, toUntrack, laneRetirements) = await writer.ExecuteAsync(
                (unit, token) =>
                {
                    token.ThrowIfCancellationRequested();
                    EnsurePendingRetirementsTable(unit);
                    long nowMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
                    int r = 0, rel = 0, dead = 0;
                    var untrack = new List<(OutboxEnvelope Envelope, string? IdempotencyKey)>();
                    var persisted = new List<PersistedRetirement>();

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
                    DeadLetterStatement? deadLetterStmt = null;
                    PersistRetirementStatement? persistRetirementStmt = null;
                    try
                    {
                        foreach (var row in rows)
                        {
                            token.ThrowIfCancellationRequested();
                            if (IsAdmittedCommandRow(row.IdempotencyKey, row.CorrelationId))
                            {
                                rel++;
                                continue;
                            }

                            if (!OutboxEnvelope.TryParse(row.PayloadJson, out var envelope))
                            {
                                deadLetterStmt ??= DeadLetterStatement.Create(unit, nowMs);
                                if (deadLetterStmt.Execute(row.Id, MalformedEnvelopeError))
                                {
                                    dead++;
                                    notifyLane |= row.OrderingKey is not null;
                                }
                                continue;
                            }

                            if (FenceOf(envelope) is { } reason)
                            {
                                string error = reason == OutboxRetirementReason.StaleIncarnation
                                    ? RetiredStaleIncarnationError
                                    : RetiredStaleEpochError;
                                deadLetterStmt ??= DeadLetterStatement.Create(unit, nowMs);
                                if (deadLetterStmt.Execute(row.Id, error))
                                {
                                    // Defer in-memory untracking until after commit and persist the retirement record
                                    // atomically in the same write unit so a rollback retains tracking and a later lane
                                    // failure never loses retirement records for already-dead rows.
                                    var retirement = new PersistedRetirement(
                                        row.Id, envelope, reason, WasInFlight: false, DateTimeOffset.FromUnixTimeMilliseconds(nowMs));
                                    persistRetirementStmt ??= PersistRetirementStatement.Create(unit);
                                    persistRetirementStmt.Execute(retirement, row.PayloadJson);
                                    untrack.Add((envelope, row.IdempotencyKey));
                                    persisted.Add(retirement);
                                    r++;
                                    notifyLane |= row.OrderingKey is not null;
                                }
                                continue;
                            }

                            rel++;
                        }
                    }
                    finally
                    {
                        deadLetterStmt?.Dispose();
                        persistRetirementStmt?.Dispose();
                    }

                    if (notifyLane)
                        unit.RegisterPostCommitTopic(new TopicKey($"queue:{QueueNameValue}:{laneName}"));

                    return ValueTask.FromResult((r, rel, dead, untrack, persisted));
                }, ct).ConfigureAwait(false);

            // Post-commit: the write unit succeeded, so it is now safe to untrack in-memory pending entries.
            foreach (var (envelope, idempotencyKey) in toUntrack)
                Untrack(envelope, idempotencyKey);

            retired += laneRetired;
            released += laneReleased;
            deadLettered += laneDeadLettered;

            var laneState = GetLaneOrNull(lane);
            for (int i = 0; i < laneDeadLettered; i++)
                laneState?.Count(OutboxDispatchOutcome.DeadLettered);
            for (int i = 0; i < laneReleased; i++)
                laneState?.Count(OutboxDispatchOutcome.Released);

            // Process and batch-delete this lane's persisted retirements in a single write transaction
            // before touching the next lane.
            if (laneRetirements.Count > 0)
            {
                await RecordAndDeletePersistedRetirementsAsync(writer, laneRetirements, ct).ConfigureAwait(false);
            }
        }

        if (retired + deadLettered > 0)
        {
            _logger.LogInformation("Outbox startup sweep retired {Retired} stale effects and dead-lettered {DeadLettered} malformed items (incarnation {Incarnation}).",
                retired, deadLettered, Incarnation.Id);
        }

        return new OutboxRetirementReport(retired, 0, released, deadLettered, 0);
    }

    private async ValueTask<int> DrainPersistedRetirementsAsync(ISqliteWriteExecutor writer, QueueLane? laneFilter, CancellationToken ct)
    {
        var items = await writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            EnsurePendingRetirementsTable(unit);
            using var select = unit.Connection.CreateCommand();
            select.Transaction = unit.Transaction;
            select.CommandText = laneFilter is { } filter
                ? """
                  SELECT queue_item_id, reason, was_in_flight, envelope_json, retired_at_ms
                  FROM execution_pending_retirements
                  WHERE lane = $lane
                  ORDER BY queue_item_id ASC
                  """
                : """
                  SELECT queue_item_id, reason, was_in_flight, envelope_json, retired_at_ms
                  FROM execution_pending_retirements
                  ORDER BY queue_item_id ASC
                  """;
            if (laneFilter is { } f)
                AddParameter(select, "$lane", OutboxEnvelope.LaneName(f));

            var list = new List<PersistedRetirement>();
            using var reader = select.ExecuteReader();
            while (reader.Read())
            {
                long itemId = reader.GetInt64(0);
                var reason = reader.GetString(1) == RetiredStaleEpochCode
                    ? OutboxRetirementReason.StaleEpoch
                    : OutboxRetirementReason.StaleIncarnation;
                bool wasInFlight = reader.GetInt64(2) != 0;
                string envelopeJson = reader.GetString(3);
                var retiredAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(4));
                if (OutboxEnvelope.TryParse(envelopeJson, out var envelope))
                    list.Add(new PersistedRetirement(itemId, envelope, reason, wasInFlight, retiredAt));
            }
            return ValueTask.FromResult(list);
        }, ct).ConfigureAwait(false);

        if (items.Count == 0)
            return 0;

        await RecordAndDeletePersistedRetirementsAsync(writer, items, ct).ConfigureAwait(false);
        return items.Count;
    }

    private async ValueTask RecordAndDeletePersistedRetirementsAsync(
        ISqliteWriteExecutor writer,
        List<PersistedRetirement> items,
        CancellationToken ct)
    {
        var recordedIds = new List<long>(items.Count);
        try
        {
            for (int i = 0; i < items.Count; i++)
            {
                ct.ThrowIfCancellationRequested();
                var item = items[i];
                await RecordRetirementAsync(item.Envelope, item.Reason, item.WasInFlight, item.QueueItemId, item.RetiredAt)
                    .ConfigureAwait(false);
                GetLaneOrNull(item.Envelope.Lane)?.Count(OutboxDispatchOutcome.Retired);
                recordedIds.Add(item.QueueItemId);
            }
        }
        finally
        {
            if (recordedIds.Count > 0)
            {
                await DeletePersistedRetirementsBatchAsync(writer, recordedIds, CancellationToken.None)
                    .ConfigureAwait(false);
            }
        }
    }

    private static ValueTask<int> DeletePersistedRetirementsBatchAsync(
        ISqliteWriteExecutor writer,
        List<long> queueItemIds,
        CancellationToken ct) =>
        writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            using var delete = unit.Connection.CreateCommand();
            delete.Transaction = unit.Transaction;
            delete.CommandText = "DELETE FROM execution_pending_retirements WHERE queue_item_id = $itemId";
            var idParam = CreateParameter(delete, "$itemId", 0L);
            delete.Prepare();

            int deleted = 0;
            for (int i = 0; i < queueItemIds.Count; i++)
            {
                idParam.Value = queueItemIds[i];
                deleted += delete.ExecuteNonQuery();
            }
            return ValueTask.FromResult(deleted);
        }, ct);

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

        var outcome = await _queue.Value.NackAsync(lease,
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

    private async ValueTask RecordRetirementAsync(
        OutboxEnvelope envelope, OutboxRetirementReason reason, bool wasInFlight, long? queueItemId, DateTimeOffset? retiredAt = null)
    {
        var now = retiredAt ?? _time.GetUtcNow();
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
            var attemptId = envelope.AttemptId ?? TryExtractAttemptId(envelope.PayloadJson);
            if (attemptId is not { } boundAttemptId)
            {
                // Do not guess or interrupt the latest attempt when attemptId is missing or invalid:
                // doing so could kill a newer attempt running under the same epoch.
                _logger.LogWarning(
                    "Retired legacy turn effect {EffectId} for run {RunId} has no valid attemptId; skipping attempt interruption.",
                    envelope.EffectId.Value, runId.Value);
                return;
            }

            var target = await _attempts.GetAsync(boundAttemptId, CancellationToken.None).ConfigureAwait(false);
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

    private static void EnsurePendingRetirementsTable(IWriteUnit unit)
    {
        using var setup = unit.Connection.CreateCommand();
        setup.Transaction = unit.Transaction;
        setup.CommandText = PendingRetirementsSchemaSql;
        setup.ExecuteNonQuery();
    }

    private static bool IsAdmittedCommandRow(string? idempotencyKey, string? correlationId) =>
        idempotencyKey is not null
        && correlationId is not null
        && correlationId.Length == 8 + idempotencyKey.Length
        && correlationId.StartsWith("command:", StringComparison.Ordinal)
        && correlationId.AsSpan(8).SequenceEqual(idempotencyKey.AsSpan());

    private sealed record PersistedRetirement(
        long QueueItemId,
        OutboxEnvelope Envelope,
        OutboxRetirementReason Reason,
        bool WasInFlight,
        DateTimeOffset RetiredAt);

    private sealed class DeadLetterStatement : IDisposable
    {
        private readonly DbCommand _command;
        private readonly DbParameter _errorParam;
        private readonly DbParameter _idParam;

        private DeadLetterStatement(DbCommand command, DbParameter errorParam, DbParameter idParam)
        {
            _command = command;
            _errorParam = errorParam;
            _idParam = idParam;
        }

        public static DeadLetterStatement Create(IWriteUnit unit, long nowMs)
        {
            var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = """
                UPDATE queue_items
                SET status = 'dead', last_error = $error, updated_at_ms = $now
                WHERE id = $id AND status = 'ready'
                """;
            var errorParam = CreateParameter(command, "$error", DBNull.Value);
            CreateParameter(command, "$now", nowMs);
            var idParam = CreateParameter(command, "$id", 0L);
            command.Prepare();
            return new DeadLetterStatement(command, errorParam, idParam);
        }

        public bool Execute(long id, string error)
        {
            _errorParam.Value = error;
            _idParam.Value = id;
            return _command.ExecuteNonQuery() == 1;
        }

        public void Dispose() => _command.Dispose();
    }

    private sealed class PersistRetirementStatement : IDisposable
    {
        private readonly DbCommand _command;
        private readonly DbParameter _itemIdParam;
        private readonly DbParameter _effectIdParam;
        private readonly DbParameter _effectTypeParam;
        private readonly DbParameter _laneParam;
        private readonly DbParameter _threadIdParam;
        private readonly DbParameter _ownerEpochParam;
        private readonly DbParameter _incarnationParam;
        private readonly DbParameter _runIdParam;
        private readonly DbParameter _attemptIdParam;
        private readonly DbParameter _reasonParam;
        private readonly DbParameter _wasInFlightParam;
        private readonly DbParameter _envelopeJsonParam;
        private readonly DbParameter _retiredAtMsParam;

        private PersistRetirementStatement(
            DbCommand command,
            DbParameter itemIdParam,
            DbParameter effectIdParam,
            DbParameter effectTypeParam,
            DbParameter laneParam,
            DbParameter threadIdParam,
            DbParameter ownerEpochParam,
            DbParameter incarnationParam,
            DbParameter runIdParam,
            DbParameter attemptIdParam,
            DbParameter reasonParam,
            DbParameter wasInFlightParam,
            DbParameter envelopeJsonParam,
            DbParameter retiredAtMsParam)
        {
            _command = command;
            _itemIdParam = itemIdParam;
            _effectIdParam = effectIdParam;
            _effectTypeParam = effectTypeParam;
            _laneParam = laneParam;
            _threadIdParam = threadIdParam;
            _ownerEpochParam = ownerEpochParam;
            _incarnationParam = incarnationParam;
            _runIdParam = runIdParam;
            _attemptIdParam = attemptIdParam;
            _reasonParam = reasonParam;
            _wasInFlightParam = wasInFlightParam;
            _envelopeJsonParam = envelopeJsonParam;
            _retiredAtMsParam = retiredAtMsParam;
        }

        public static PersistRetirementStatement Create(IWriteUnit unit)
        {
            var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = """
                INSERT OR IGNORE INTO execution_pending_retirements (
                    queue_item_id, effect_id, effect_type, lane, thread_id, owner_epoch,
                    process_incarnation, run_id, attempt_id, reason, was_in_flight, envelope_json, retired_at_ms
                )
                VALUES (
                    $itemId, $effectId, $effectType, $lane, $threadId, $ownerEpoch,
                    $incarnation, $runId, $attemptId, $reason, $wasInFlight, $envelopeJson, $retiredAtMs
                )
                """;
            var itemIdParam = CreateParameter(command, "$itemId", 0L);
            var effectIdParam = CreateParameter(command, "$effectId", string.Empty);
            var effectTypeParam = CreateParameter(command, "$effectType", string.Empty);
            var laneParam = CreateParameter(command, "$lane", string.Empty);
            var threadIdParam = CreateParameter(command, "$threadId", string.Empty);
            var ownerEpochParam = CreateParameter(command, "$ownerEpoch", 0L);
            var incarnationParam = CreateParameter(command, "$incarnation", string.Empty);
            var runIdParam = CreateParameter(command, "$runId", DBNull.Value);
            var attemptIdParam = CreateParameter(command, "$attemptId", DBNull.Value);
            var reasonParam = CreateParameter(command, "$reason", string.Empty);
            var wasInFlightParam = CreateParameter(command, "$wasInFlight", 0);
            var envelopeJsonParam = CreateParameter(command, "$envelopeJson", string.Empty);
            var retiredAtMsParam = CreateParameter(command, "$retiredAtMs", 0L);
            command.Prepare();
            return new PersistRetirementStatement(
                command,
                itemIdParam,
                effectIdParam,
                effectTypeParam,
                laneParam,
                threadIdParam,
                ownerEpochParam,
                incarnationParam,
                runIdParam,
                attemptIdParam,
                reasonParam,
                wasInFlightParam,
                envelopeJsonParam,
                retiredAtMsParam);
        }

        public void Execute(PersistedRetirement item, string envelopeJson)
        {
            _itemIdParam.Value = item.QueueItemId;
            _effectIdParam.Value = item.Envelope.EffectId.Value;
            _effectTypeParam.Value = item.Envelope.EffectType;
            _laneParam.Value = OutboxEnvelope.LaneName(item.Envelope.Lane);
            _threadIdParam.Value = item.Envelope.ThreadId.Value;
            _ownerEpochParam.Value = item.Envelope.OwnerEpoch.Value;
            _incarnationParam.Value = item.Envelope.ProcessIncarnation.ToString("D");
            _runIdParam.Value = (object?)item.Envelope.RunId?.Value ?? DBNull.Value;
            _attemptIdParam.Value = (object?)item.Envelope.AttemptId?.Value ?? DBNull.Value;
            _reasonParam.Value = item.Reason == OutboxRetirementReason.StaleEpoch ? RetiredStaleEpochCode : RetiredStaleIncarnationCode;
            _wasInFlightParam.Value = item.WasInFlight ? 1 : 0;
            _envelopeJsonParam.Value = envelopeJson;
            _retiredAtMsParam.Value = item.RetiredAt.ToUnixTimeMilliseconds();
            _command.ExecuteNonQuery();
        }

        public void Dispose() => _command.Dispose();
    }
}
