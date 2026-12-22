using System.Collections.Concurrent;
using System.Collections.Frozen;
using System.Data.Common;
using System.Text.Json;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Abstractions.Queues;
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
public sealed partial class FourLaneOutbox : IOutboxEffectEnqueuer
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
    private readonly OutboxInFlightRegistry _inFlight = new();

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

        var threadId = item.Envelope.ThreadId;
        var pendingEffect = new PendingEffect(item.Envelope);
        while (true)
        {
            var bucket = _pending.GetOrAdd(threadId, static _ => new ThreadPending());
            if (bucket.TryAdd(item.IdempotencyKey, pendingEffect))
                return;

            // Bucket was tombstoned while empty; remove it and retry with a fresh bucket.
            _pending.TryRemove(new KeyValuePair<ThreadId, ThreadPending>(threadId, bucket));
        }
    }

    private void Untrack(OutboxEnvelope envelope, string? idempotencyKey)
    {
        if (idempotencyKey is not null && _pending.TryGetValue(envelope.ThreadId, out var pending))
        {
            if (pending.RemoveAndCheckEmpty(idempotencyKey))
                _pending.TryRemove(new KeyValuePair<ThreadId, ThreadPending>(envelope.ThreadId, pending));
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

    private LaneState GetLane(QueueLane lane) =>
        _lanes.TryGetValue(lane, out var state) ? state : throw new ArgumentOutOfRangeException(nameof(lane), lane, "The effects outbox has no such lane.");

    private LaneState? GetLaneOrNull(QueueLane lane) => _lanes.GetValueOrDefault(lane);

    private static string EnvelopeLaneName(OutboxEnvelope envelope) => OutboxEnvelope.LaneName(envelope.Lane);

    private sealed record PreparedEffect(OutboxEnvelope Envelope, EnqueueRequest Request, string IdempotencyKey, string OrderingKey)
    {
        public OutboxEnqueueReceipt Receipt(EnqueueResult? result) => new(Envelope.EffectId, IdempotencyKey, Envelope.Lane, OrderingKey, result);
    }

    private sealed record PendingEffect(OutboxEnvelope Envelope);

    /// <summary>
    /// Effects this process enqueued for one thread and has not yet seen finish (owner-local index).
    /// Supports race-free empty-bucket eviction via a <c>_removed</c> tombstone flag.
    /// </summary>
    private sealed class ThreadPending
    {
        private readonly Lock _gate = new();
        private readonly Dictionary<string, PendingEffect> _items = new(StringComparer.Ordinal);
        private bool _removed;

        public bool TryAdd(string key, PendingEffect effect)
        {
            lock (_gate)
            {
                if (_removed)
                    return false;
                _items[key] = effect;
                return true;
            }
        }

        public bool RemoveAndCheckEmpty(string key)
        {
            lock (_gate)
            {
                _items.Remove(key);
                if (_items.Count == 0 && !_removed)
                {
                    _removed = true;
                    return true;
                }
                return false;
            }
        }

        public (List<KeyValuePair<string, PendingEffect>> Stale, bool ShouldEvict) TakeOlderThan(OwnerEpoch epoch)
        {
            lock (_gate)
            {
                List<KeyValuePair<string, PendingEffect>>? stale = null;
                foreach (var kv in _items)
                {
                    if (kv.Value.Envelope.OwnerEpoch < epoch)
                    {
                        stale ??= [];
                        stale.Add(kv);
                    }
                }

                if (stale is not null)
                {
                    for (int i = 0; i < stale.Count; i++)
                        _items.Remove(stale[i].Key);
                }

                bool shouldEvict = false;
                if (_items.Count == 0 && !_removed)
                {
                    _removed = true;
                    shouldEvict = true;
                }

                return (stale ?? [], shouldEvict);
            }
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
