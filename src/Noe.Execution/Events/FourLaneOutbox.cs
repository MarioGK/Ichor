using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Data.Common;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
using Noe.Contracts.Providers;
using Noe.Contracts.Queues;
using Noe.Execution.Admission;
using Noe.Execution.Concurrency;
using Noe.Primitives;
using Noe.Queues.Engine;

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
    private const string MalformedEnvelopeError = $"{MalformedEnvelopeCode}: {MalformedEnvelopeCode}";
    private const string RetiredStaleIncarnationError = $"{RetiredStaleIncarnationCode}: retired: produced by an earlier process incarnation";
    private const string RetiredStaleEpochError = $"{RetiredStaleEpochCode}: retired: owner epoch superseded";

    public static readonly TimeSpan UnroutedCommandRetryDelay = TimeSpan.FromSeconds(1);

    public static QueueName QueueName { get; } = new(QueueNameValue);

    /// <summary>The four lanes in priority order.</summary>
    public static IReadOnlyList<QueueLane> Lanes { get; } = [QueueLane.Control, QueueLane.Turns, QueueLane.Titles, QueueLane.Housekeeping];

    private readonly Lazy<INoeQueue> _queue;
    private readonly OutboxEffectHandlerRegistry _handlers;
    private readonly IOwnerEpochTracker _epochs;
    private readonly IOutboxRetirementLog _retirements;
    private readonly IRunAttemptStore? _attempts;
    private readonly Lazy<AdmittedCommandDispatcher?> _commandDispatcher;
    private readonly Lazy<ISqliteWriteExecutor?> _writer;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly FrozenDictionary<QueueLane, LaneState> _lanes;
    private readonly ConcurrentDictionary<ThreadId, ThreadPending> _pending = new();
    private readonly ConcurrentDictionary<(long ItemId, long LeaseToken), InFlightEffect> _inFlight = new();
    private readonly ConcurrentDictionary<ThreadId, object> _inFlightByThread = new();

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
        : this(
            WrapRequired(queue, nameof(queue)),
            handlers,
            incarnation,
            epochs,
            options,
            retirements,
            attempts,
            timeProvider,
            logger,
            commandDispatcher is null ? null : () => commandDispatcher,
            writer is null ? null : () => writer,
            turnsSemaphore: null)
    {
    }

    public FourLaneOutbox(
        Func<INoeQueue> queueResolver,
        OutboxEffectHandlerRegistry handlers,
        ProcessIncarnation incarnation,
        IOwnerEpochTracker epochs,
        FourLaneOutboxOptions? options = null,
        IOutboxRetirementLog? retirements = null,
        IRunAttemptStore? attempts = null,
        TimeProvider? timeProvider = null,
        ILogger<FourLaneOutbox>? logger = null,
        Func<AdmittedCommandDispatcher?>? commandDispatcherResolver = null,
        Func<ISqliteWriteExecutor?>? writerResolver = null,
        ForegroundReservedSemaphore? turnsSemaphore = null)
    {
        ArgumentNullException.ThrowIfNull(queueResolver);
        _queue = new Lazy<INoeQueue>(
            () => queueResolver() ?? throw new InvalidOperationException("INoeQueue resolver returned null."),
            LazyThreadSafetyMode.PublicationOnly);
        _handlers = handlers ?? throw new ArgumentNullException(nameof(handlers));
        Incarnation = incarnation ?? throw new ArgumentNullException(nameof(incarnation));
        _epochs = epochs ?? throw new ArgumentNullException(nameof(epochs));
        Options = options ?? new FourLaneOutboxOptions();
        Options.Validate();
        _retirements = retirements ?? new InMemoryOutboxRetirementLog();
        _attempts = attempts;
        _commandDispatcher = new Lazy<AdmittedCommandDispatcher?>(
            commandDispatcherResolver is null ? static () => null : commandDispatcherResolver,
            LazyThreadSafetyMode.PublicationOnly);
        _writer = new Lazy<ISqliteWriteExecutor?>(
            writerResolver is null ? static () => null : writerResolver,
            LazyThreadSafetyMode.PublicationOnly);
        _time = timeProvider ?? TimeProvider.System;
        _logger = (ILogger?)logger ?? NullLogger.Instance;
        _lanes = Lanes.ToFrozenDictionary(
            static lane => lane,
            lane => new LaneState(lane, Options.GetLimits(lane), _time, lane == QueueLane.Turns ? turnsSemaphore : null));
    }

    private static Func<T> WrapRequired<T>(T value, string paramName) where T : class
    {
        ArgumentNullException.ThrowIfNull(value, paramName);
        return () => value;
    }

    public ProcessIncarnation Incarnation { get; }
    public FourLaneOutboxOptions Options { get; }
    public IOutboxRetirementLog Retirements => _retirements;
    internal INoeQueue Queue => _queue.Value;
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
        var result = await _queue.Value.EnqueueAsync(QueueName, item.Request, ct).ConfigureAwait(false);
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
        _queue.Value.Enqueue(unit, QueueName, item.Request);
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

    public const string PendingRetirementsSchemaSql = """
        CREATE TABLE IF NOT EXISTS execution_pending_retirements (
            queue_item_id INTEGER NOT NULL PRIMARY KEY,
            effect_id TEXT NOT NULL,
            effect_type TEXT NOT NULL,
            lane TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL,
            process_incarnation TEXT NOT NULL,
            run_id TEXT,
            attempt_id TEXT,
            reason TEXT NOT NULL,
            was_in_flight INTEGER NOT NULL,
            envelope_json TEXT NOT NULL,
            retired_at_ms INTEGER NOT NULL
        ) STRICT;
        """;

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

            // Immediately process and acknowledge this lane's persisted retirements before touching the next lane.
            foreach (var item in laneRetirements)
            {
                await RecordRetirementAsync(item.Envelope, item.Reason, item.WasInFlight, item.QueueItemId, item.RetiredAt)
                    .ConfigureAwait(false);
                GetLaneOrNull(item.Envelope.Lane)?.Count(OutboxDispatchOutcome.Retired);
                await DeletePersistedRetirementAsync(writer, item.QueueItemId, ct).ConfigureAwait(false);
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

        int count = 0;
        foreach (var item in items)
        {
            await RecordRetirementAsync(item.Envelope, item.Reason, item.WasInFlight, item.QueueItemId, item.RetiredAt)
                .ConfigureAwait(false);
            GetLaneOrNull(item.Envelope.Lane)?.Count(OutboxDispatchOutcome.Retired);
            await DeletePersistedRetirementAsync(writer, item.QueueItemId, ct).ConfigureAwait(false);
            count++;
        }
        return count;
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

    private static DbParameter CreateParameter(DbCommand command, string name, object? value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        command.Parameters.Add(parameter);
        return parameter;
    }

    private static void AddParameter(DbCommand command, string name, object? value) =>
        _ = CreateParameter(command, name, value);

    private static ValueTask<bool> DeletePersistedRetirementAsync(ISqliteWriteExecutor writer, long queueItemId, CancellationToken ct) =>
        writer.ExecuteAsync((unit, _) =>
        {
            using var delete = unit.Connection.CreateCommand();
            delete.Transaction = unit.Transaction;
            delete.CommandText = "DELETE FROM execution_pending_retirements WHERE queue_item_id = $itemId";
            AddParameter(delete, "$itemId", queueItemId);
            return ValueTask.FromResult(delete.ExecuteNonQuery() > 0);
        }, ct);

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

    private sealed record PersistedRetirement(
        long QueueItemId,
        OutboxEnvelope Envelope,
        OutboxRetirementReason Reason,
        bool WasInFlight,
        DateTimeOffset RetiredAt);

    /// <summary>
    /// Ownership moved: raises the thread's epoch to <paramref name="currentEpoch"/>, cancels in-flight effects of older
    /// epochs, cancels still-ready ones by idempotency key and records each retirement. Leased items that could not be
    /// cancelled are counted as deferred and are retired by the dispatch fence.
    /// </summary>
    public async ValueTask<OutboxRetirementReport> RetireStaleEpochAsync(ThreadId threadId, OwnerEpoch currentEpoch, CancellationToken ct)
    {
        var current = _epochs.Advance(threadId, currentEpoch);

        int inFlightCancelled = 0;
        if (_inFlightByThread.TryGetValue(threadId, out var active))
        {
            if (active is InFlightEffect single)
            {
                if (single.OwnerEpoch < current && single.TryRetireByEpoch())
                    inFlightCancelled++;
            }
            else if (active is ThreadInFlight threadBucket)
            {
                InFlightEffect? singleToRetire = null;
                List<InFlightEffect>? toRetire = null;
                lock (threadBucket.Gate)
                {
                    foreach (var entry in threadBucket.Entries.Values)
                    {
                        if (entry.OwnerEpoch < current)
                        {
                            if (singleToRetire is null)
                            {
                                singleToRetire = entry;
                            }
                            else
                            {
                                toRetire ??= [singleToRetire];
                                toRetire.Add(entry);
                            }
                        }
                    }
                }

                if (toRetire is not null)
                {
                    for (int i = 0; i < toRetire.Count; i++)
                    {
                        if (toRetire[i].TryRetireByEpoch())
                            inFlightCancelled++;
                    }
                }
                else if (singleToRetire is not null && singleToRetire.TryRetireByEpoch())
                {
                    inFlightCancelled++;
                }
            }
        }

        int retired = 0, deferred = 0;
        if (_pending.TryGetValue(threadId, out var pending))
        {
            foreach (var (key, effect) in pending.TakeOlderThan(current))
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

        if (lease.LeaseExpiresAt <= _time.GetUtcNow())
            return lane.Count(OutboxDispatchOutcome.LeaseLost);

        using var keeper = new LeaseKeeper(_queue.Value, lease, Options.VisibilityTimeout, _time);
        using var linkedDispatchCts = ct.CanBeCanceled
            ? CancellationTokenSource.CreateLinkedTokenSource(ct, keeper.LostToken)
            : null;
        var dispatchToken = linkedDispatchCts?.Token ?? keeper.LostToken;

        SemaphoreLease permit;
        try
        {
            var priority = envelope.Foreground ? TurnPriority.Foreground : TurnPriority.Background;
            permit = await AcquirePermitAsync(lane, priority, envelope.EffectId.Value, dispatchToken).ConfigureAwait(false);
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
            var inFlight = new InFlightEffect(inFlightKey, envelope.ThreadId, envelope.OwnerEpoch, dispatchToken);
            RegisterInFlight(inFlightKey, inFlight);
            try
            {
                // Re-check after registration: ownership may have moved while the lease waited for a permit.
                if (FenceOf(envelope) is { } lateReason)
                    return await RetireAsync(lease, envelope, lateReason, wasInFlight: false).ConfigureAwait(false);

                // Revalidate/renew the lease right before invoking the handler so an expired or stolen lease
                // can never execute after another consumer owns the replacement lease.
                bool leaseValid;
                try
                {
                    leaseValid = await keeper.EnsureValidBeforeDispatchAsync(dispatchToken).ConfigureAwait(false);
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
                UnregisterInFlight(inFlightKey, inFlight);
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

        using var keeper = new LeaseKeeper(_queue.Value, lease, Options.VisibilityTimeout, _time);
        using var linkedDispatchCts = ct.CanBeCanceled
            ? CancellationTokenSource.CreateLinkedTokenSource(ct, keeper.LostToken)
            : null;
        var dispatchToken = linkedDispatchCts?.Token ?? keeper.LostToken;
        SemaphoreLease? permit = null;
        try
        {
            if (lane is not null)
            {
                var priority = AdmittedCommandDispatcher.PriorityOf(lease);
                permit = await AcquirePermitAsync(
                        lane, priority, lease.IdempotencyKey ?? lease.Id.ToString(), dispatchToken)
                    .ConfigureAwait(false);
            }

            using (permit)
            {
                bool leaseValid = await keeper.EnsureValidBeforeDispatchAsync(dispatchToken)
                    .ConfigureAwait(false);
                if (!leaseValid)
                    return lane?.Count(OutboxDispatchOutcome.LeaseLost) ?? OutboxDispatchOutcome.LeaseLost;

                lane?.Increment(ref lane.Dispatched);
                var cmdOutcome = lane is not null
                    ? await commandDispatcher.DispatchWithHeldPermitAsync(lease, dispatchToken).ConfigureAwait(false)
                    : await commandDispatcher.DispatchAsync(lease, dispatchToken).ConfigureAwait(false);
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

    private OutboxRetirementReason? FenceOf(OutboxEnvelope envelope)
    {
        if (envelope.ProcessIncarnation != Incarnation.Id)
            return OutboxRetirementReason.StaleIncarnation;
        if (_epochs.IsStale(envelope.ThreadId, envelope.OwnerEpoch))
            return OutboxRetirementReason.StaleEpoch;
        return null;
    }

    private async ValueTask<SemaphoreLease> AcquirePermitAsync(
        LaneState lane, TurnPriority priority, string itemLabel, CancellationToken ct)
    {
        if (lane.Permits.TryAcquire(priority, out var immediate))
            return immediate!;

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
        var attemptId = request.AttemptId ?? TryExtractAttemptId(request.PayloadJson);
        var envelope = new OutboxEnvelope(effectId, request.EffectType, request.Lane, request.ThreadId, request.OwnerEpoch, Incarnation.Id,
            request.Foreground, request.RunId, _time.GetUtcNow(), request.PayloadJson, attemptId);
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

    private void RegisterInFlight((long ItemId, long LeaseToken) key, InFlightEffect entry)
    {
        _inFlight[key] = entry;
        while (true)
        {
            if (_inFlightByThread.TryAdd(entry.ThreadId, entry))
                return;

            if (!_inFlightByThread.TryGetValue(entry.ThreadId, out var existing))
                continue;

            if (existing is InFlightEffect single)
            {
                var bucket = new ThreadInFlight();
                bucket.Entries[single.Key] = single;
                bucket.Entries[key] = entry;
                if (_inFlightByThread.TryUpdate(entry.ThreadId, bucket, single))
                    return;
                continue;
            }

            if (existing is ThreadInFlight existingBucket)
            {
                bool removed;
                lock (existingBucket.Gate)
                {
                    removed = existingBucket.Removed;
                    if (!removed)
                    {
                        existingBucket.Entries[key] = entry;
                        return;
                    }
                }

                if (removed)
                    _inFlightByThread.TryRemove(new KeyValuePair<ThreadId, object>(entry.ThreadId, existingBucket));
            }
        }
    }

    private void UnregisterInFlight((long ItemId, long LeaseToken) key, InFlightEffect entry)
    {
        _inFlight.TryRemove(new KeyValuePair<(long ItemId, long LeaseToken), InFlightEffect>(key, entry));

        while (true)
        {
            if (_inFlightByThread.TryRemove(new KeyValuePair<ThreadId, object>(entry.ThreadId, entry)))
                return;

            if (!_inFlightByThread.TryGetValue(entry.ThreadId, out var existing))
                return;

            if (existing is ThreadInFlight bucket)
            {
                bool removeBucket = false;
                lock (bucket.Gate)
                {
                    if (bucket.Entries.TryGetValue(key, out var stored) && ReferenceEquals(stored, entry))
                        bucket.Entries.Remove(key);

                    if (bucket.Entries.Count == 0 && !bucket.Removed)
                    {
                        bucket.Removed = true;
                        removeBucket = true;
                    }
                }

                if (removeBucket)
                    _inFlightByThread.TryRemove(new KeyValuePair<ThreadId, object>(entry.ThreadId, bucket));
                return;
            }

            // Another single InFlightEffect replaced our entry (or we raced with promotion).
            if (!ReferenceEquals(existing, entry))
                return;
        }
    }

    private sealed class ThreadInFlight
    {
        public readonly Lock Gate = new();
        public readonly Dictionary<(long ItemId, long LeaseToken), InFlightEffect> Entries = new(2);
        public bool Removed;
    }

    private sealed class InFlightEffect : IDisposable
    {
        private readonly CancellationTokenSource _cts;
        private int _retired;

        public InFlightEffect((long ItemId, long LeaseToken) key, ThreadId threadId, OwnerEpoch ownerEpoch, CancellationToken dispatchToken)
        {
            Key = key;
            ThreadId = threadId;
            OwnerEpoch = ownerEpoch;
            _cts = CancellationTokenSource.CreateLinkedTokenSource(dispatchToken);
        }

        public (long ItemId, long LeaseToken) Key { get; }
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
        private enum ExtendStatus { Extended, Lost, TransientFailure }

        private readonly INoeQueue _queue;
        private readonly QueueLease _lease;
        private readonly TimeSpan _visibility;
        private readonly TimeProvider _time;
        private readonly CancellationTokenSource _lost = new();
        private readonly ITimer _timer;
        private readonly Lock _extendLock = new();
        private Task<ExtendStatus>? _inFlightExtend;
        private long _expiresAtMs;
        private int _disposed;

        public LeaseKeeper(INoeQueue queue, QueueLease lease, TimeSpan visibility, TimeProvider time)
        {
            _queue = queue;
            _lease = lease;
            _visibility = visibility;
            _time = time;
            _expiresAtMs = lease.LeaseExpiresAt.ToUnixTimeMilliseconds();
            var period = visibility / 2;
            _timer = time.CreateTimer(static state => ((LeaseKeeper)state!).Tick(), this, period, period);
        }

        public CancellationToken LostToken => _lost.Token;
        public bool Lost => _lost.IsCancellationRequested;
        public DateTimeOffset ExpiresAt => DateTimeOffset.FromUnixTimeMilliseconds(Interlocked.Read(ref _expiresAtMs));

        public async ValueTask<bool> EnsureValidBeforeDispatchAsync(CancellationToken ct)
        {
            if (Volatile.Read(ref _disposed) != 0 || Lost)
                return false;

            var now = _time.GetUtcNow();
            var expiresAt = ExpiresAt;
            if (expiresAt <= now)
            {
                await CancelLostAsync().ConfigureAwait(false);
                return false;
            }

            Task<ExtendStatus> inFlight;
            TaskCompletionSource<ExtendStatus>? startedTcs = null;
            lock (_extendLock)
            {
                if (_disposed != 0 || Lost)
                    return false;

                if (_inFlightExtend is { } current)
                {
                    inFlight = current;
                }
                else
                {
                    startedTcs = new TaskCompletionSource<ExtendStatus>(TaskCreationOptions.RunContinuationsAsynchronously);
                    inFlight = _inFlightExtend = startedTcs.Task;
                }
            }

            ExtendStatus status = startedTcs is not null
                ? await ExtendCoreAsync(ct, startedTcs).ConfigureAwait(false)
                : await inFlight.WaitAsync(ct).ConfigureAwait(false);

            if (status == ExtendStatus.Extended)
            {
                if (Volatile.Read(ref _disposed) != 0 || Lost)
                    return false;
                if (ExpiresAt <= _time.GetUtcNow())
                {
                    await CancelLostAsync().ConfigureAwait(false);
                    return false;
                }
                return true;
            }

            if (status == ExtendStatus.TransientFailure)
                await CancelLostAsync().ConfigureAwait(false);

            return false;
        }

        private void Tick()
        {
            TaskCompletionSource<ExtendStatus> tcs;
            lock (_extendLock)
            {
                if (_disposed != 0 || _inFlightExtend is not null)
                    return;
                tcs = new TaskCompletionSource<ExtendStatus>(TaskCreationOptions.RunContinuationsAsynchronously);
                _inFlightExtend = tcs.Task;
            }

            _ = ExtendCoreAsync(CancellationToken.None, tcs);
        }

        private async Task<ExtendStatus> ExtendCoreAsync(CancellationToken ct, TaskCompletionSource<ExtendStatus> tcs)
        {
            ExtendStatus status = ExtendStatus.TransientFailure;
            CancellationToken? canceledBy = null;
            try
            {
                var attemptStartMs = _time.GetUtcNow().ToUnixTimeMilliseconds();
                bool extended = await _queue.ExtendAsync(_lease, _visibility, ct).ConfigureAwait(false);
                if (extended)
                {
                    long nextExpiryMs = attemptStartMs + (long)_visibility.TotalMilliseconds;
                    UpdateExpiresAtMonotonic(nextExpiryMs);
                    status = ExtendStatus.Extended;
                    return status;
                }

                await CancelLostAsync().ConfigureAwait(false);
                status = ExtendStatus.Lost;
                return status;
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                canceledBy = ct;
                throw;
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                // Transient renewal failure: Tick retries on the next interval; EnsureValidBeforeDispatchAsync fails closed.
                status = ExtendStatus.TransientFailure;
                return status;
            }
            finally
            {
                lock (_extendLock)
                {
                    _inFlightExtend = null;
                }

                if (canceledBy is { } token)
                    tcs.TrySetCanceled(token);
                else
                    tcs.TrySetResult(status);
            }
        }

        private void UpdateExpiresAtMonotonic(long candidateMs)
        {
            long current = Interlocked.Read(ref _expiresAtMs);
            while (candidateMs > current)
            {
                long observed = Interlocked.CompareExchange(ref _expiresAtMs, candidateMs, current);
                if (observed == current)
                    return;
                current = observed;
            }
        }

        private async ValueTask CancelLostAsync()
        {
            if (Volatile.Read(ref _disposed) != 0)
                return;
            try
            {
                await _lost.CancelAsync().ConfigureAwait(false);
            }
            catch (ObjectDisposedException)
            {
                // Disposed concurrently.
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
        public LaneState(QueueLane lane, OutboxLaneLimits limits, TimeProvider time, ForegroundReservedSemaphore? sharedPermits = null)
        {
            Lane = lane;
            Name = OutboxEnvelope.LaneName(lane);
            Limits = limits;
            Permits = sharedPermits ?? new ForegroundReservedSemaphore(limits.HardCap, limits.ReservedForeground, time);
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
            string outcomeName;
            switch (outcome)
            {
                case OutboxDispatchOutcome.Acked:
                    Interlocked.Increment(ref Acked);
                    outcomeName = nameof(OutboxDispatchOutcome.Acked);
                    break;
                case OutboxDispatchOutcome.Requeued:
                    Interlocked.Increment(ref Requeued);
                    outcomeName = nameof(OutboxDispatchOutcome.Requeued);
                    break;
                case OutboxDispatchOutcome.DeadLettered:
                    Interlocked.Increment(ref DeadLettered);
                    outcomeName = nameof(OutboxDispatchOutcome.DeadLettered);
                    break;
                case OutboxDispatchOutcome.Retired:
                    Interlocked.Increment(ref Retired);
                    outcomeName = nameof(OutboxDispatchOutcome.Retired);
                    break;
                case OutboxDispatchOutcome.Released:
                    Interlocked.Increment(ref Released);
                    outcomeName = nameof(OutboxDispatchOutcome.Released);
                    break;
                case OutboxDispatchOutcome.LeaseLost:
                    Interlocked.Increment(ref LeaseLost);
                    outcomeName = nameof(OutboxDispatchOutcome.LeaseLost);
                    break;
                default:
                    outcomeName = outcome == OutboxDispatchOutcome.Abandoned
                        ? nameof(OutboxDispatchOutcome.Abandoned)
                        : outcome.ToString();
                    break;
            }
            ExecutionEventsTelemetry.EffectsOutcome.Add(1, ExecutionEventsTelemetry.Lane(Name, "outcome", outcomeName));
            return outcome;
        }

        public OutboxLaneSnapshot Snapshot() => new(
            Lane, Limits, Permits.ActiveForeground, Permits.ActiveBackground, Volatile.Read(ref Waiting),
            Interlocked.Read(ref Enqueued), Interlocked.Read(ref Dispatched), Interlocked.Read(ref Acked), Interlocked.Read(ref Requeued),
            Interlocked.Read(ref DeadLettered), Interlocked.Read(ref Retired), Interlocked.Read(ref Released),
            Interlocked.Read(ref SlotWaitTimeouts), Interlocked.Read(ref LeaseLost));
    }
}
