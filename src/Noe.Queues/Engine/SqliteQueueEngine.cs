using System.Buffers;
using System.Collections.Concurrent;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.Queues.Engine;

public static class QueueSqlStatements
{
    public const string Enqueue = """
        INSERT INTO queue_items (
          seq, queue_name, lane, priority, ordering_key, idempotency_key,
          payload_json, payload_digest, visible_at_ms, max_attempts,
          authority_term, actor_user_id, run_as, correlation_id,
          created_at_ms, updated_at_ms
        )
        VALUES (
          @seq, @q, @lane, @prio, @okey, @idem,
          @payload, @digest, @visible, @max,
          @term, @actor, @runAs, @corr,
          @now, @now
        )
        ON CONFLICT (queue_name, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        RETURNING id, seq, lane, payload_digest;
        """;

    public const string LookupByIdempotencyKey = """
        SELECT id, seq, lane, payload_digest
        FROM queue_items
        WHERE queue_name = @q AND idempotency_key = @idem;
        """;

    public const string LookupActiveDedupeReceipt = """
        SELECT payload_digest, outcome, result_ref, created_at_ms, expires_at_ms
        FROM dedupe_receipts
        WHERE scope = @scope AND key = @key AND expires_at_ms > @now;
        """;

    public const string Dequeue = """
        UPDATE queue_items
        SET status = 'leased',
            lease_owner = @owner,
            lease_token = @token,
            lease_expires_ms = @lease_expires_ms,
            attempts = attempts + 1,
            updated_at_ms = @now
        WHERE id IN (
          SELECT q.id FROM queue_items AS q
          WHERE q.queue_name = @q
            AND q.status = 'ready'
            AND q.lane = @lane
            AND q.visible_at_ms <= @now
            AND (q.ordering_key IS NULL OR (
              NOT EXISTS (
                SELECT 1 FROM queue_items AS l
                WHERE l.queue_name = q.queue_name
                  AND l.ordering_key = q.ordering_key
                  AND l.status = 'leased'
              )
              AND q.seq = (
                SELECT MIN(h.seq) FROM queue_items AS h
                WHERE h.queue_name = q.queue_name
                  AND h.ordering_key = q.ordering_key
                  AND h.status IN ('ready','leased')
              )
            ))
          ORDER BY q.priority DESC, q.seq ASC
          LIMIT @batch
        )
        RETURNING id, seq, priority, ordering_key, idempotency_key,
                  payload_json, payload_digest, attempts, max_attempts,
                  authority_term, actor_user_id, run_as, correlation_id;
        """;

    public const string Ack = """
        UPDATE queue_items
        SET status = 'done',
            lease_owner = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE id = @id AND status = 'leased' AND lease_token = @token AND lease_expires_ms > @now
        RETURNING id, queue_name, ordering_key;
        """;

    public const string Nack = """
        UPDATE queue_items
        SET status = CASE WHEN @permanent = 1 OR attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
            visible_at_ms = @visible_at_ms,
            last_error = @error,
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE id = @id AND status = 'leased' AND lease_token = @token AND lease_expires_ms > @now
        RETURNING id, status, queue_name, lane, ordering_key;
        """;

    public const string Extend = """
        UPDATE queue_items
        SET lease_expires_ms = @lease_expires_ms,
            updated_at_ms = @now
        WHERE id = @id AND status = 'leased' AND lease_token = @token AND lease_expires_ms > @now
        RETURNING id;
        """;

    public const string CancelByKey = """
        UPDATE queue_items
        SET status = 'cancelled',
            updated_at_ms = @now
        WHERE queue_name = @q AND idempotency_key = @idem AND status = 'ready'
        RETURNING id, seq, lane, ordering_key;
        """;

    public const string RecoverExpiredLeases = """
        UPDATE queue_items
        SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
            visible_at_ms = @now,
            last_error = 'lease_expired',
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE status = 'leased' AND lease_expires_ms <= @now
        RETURNING id, queue_name, lane, status, ordering_key;
        """;

    public const string SelectEligibleGroupHead = """
        SELECT h.id, h.seq, h.lane, h.status, h.visible_at_ms
        FROM queue_items AS h
        WHERE h.queue_name = @q
          AND h.ordering_key = @okey
          AND h.ordering_key IS NOT NULL
          AND h.status IN ('ready','leased')
          AND NOT EXISTS (
            SELECT 1 FROM queue_items AS l
            WHERE l.queue_name = @q
              AND l.ordering_key = @okey
              AND l.ordering_key IS NOT NULL
              AND l.status = 'leased'
          )
        ORDER BY h.seq ASC
        LIMIT 1;
        """;

    public const string PurgeCompleted = """
        DELETE FROM queue_items
        WHERE id IN (
          SELECT id FROM queue_items
          WHERE status IN ('done','cancelled') AND updated_at_ms < @cutoff
          LIMIT @limit
        )
        RETURNING id, queue_name, idempotency_key, payload_digest, status, created_at_ms;
        """;

    public const string UpsertDedupeReceipt = """
        INSERT INTO dedupe_receipts (scope, key, payload_digest, outcome, result_ref, created_at_ms, expires_at_ms)
        VALUES (@scope, @key, @digest, @outcome, @result_ref, @created_at_ms, @expires_at_ms)
        ON CONFLICT (scope, key) DO UPDATE
        SET payload_digest = excluded.payload_digest,
            outcome = excluded.outcome,
            result_ref = excluded.result_ref,
            created_at_ms = excluded.created_at_ms,
            expires_at_ms = excluded.expires_at_ms
        WHERE dedupe_receipts.expires_at_ms <= @now;
        """;

    public const string PurgeExpiredDedupeReceipts = """
        DELETE FROM dedupe_receipts
        WHERE expires_at_ms <= @now;
        """;

    public const string ReplayDeadLetter = """
        UPDATE queue_items
        SET status = 'ready',
            attempts = 0,
            visible_at_ms = @visible_at_ms,
            last_error = NULL,
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE id = @id AND status = 'dead'
        RETURNING queue_name, lane, ordering_key;
        """;

    public const string ListDeadLetters = """
        SELECT id, seq, queue_name, lane, payload_json, payload_digest,
               attempts, max_attempts, last_error, ordering_key, idempotency_key,
               created_at_ms, updated_at_ms
        FROM queue_items
        WHERE queue_name = @q AND status = 'dead'
        ORDER BY updated_at_ms DESC, id DESC
        LIMIT @limit;
        """;

    public const string GetDeadLetterById = """
        SELECT id, seq, queue_name, lane, payload_json, payload_digest,
               attempts, max_attempts, last_error, ordering_key, idempotency_key,
               created_at_ms, updated_at_ms
        FROM queue_items
        WHERE id = @id AND status = 'dead';
        """;

    public const string QueryEarliestDeadlines = """
        SELECT
          (SELECT MIN(visible_at_ms) FROM queue_items WHERE status = 'ready' AND visible_at_ms > @now),
          (SELECT MIN(lease_expires_ms) FROM queue_items WHERE status = 'leased');
        """;

    public const string CheckQueueTableExists = """
        SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_items' LIMIT 1;
        """;

    public const string SelectLeaseTokenHighWater = """
        SELECT result_ref FROM dedupe_receipts WHERE scope = @scope AND key = @key;
        """;

    public const string UpsertLeaseTokenHighWater = """
        INSERT INTO dedupe_receipts (scope, key, payload_digest, outcome, result_ref, created_at_ms, expires_at_ms)
        VALUES (@scope, @key, @digest, 'meta', @hwm, @now, @max_expires)
        ON CONFLICT (scope, key) DO UPDATE
        SET result_ref = excluded.result_ref,
            created_at_ms = excluded.created_at_ms,
            expires_at_ms = excluded.expires_at_ms;
        """;
}

public sealed class SqliteQueueEngine : INoeQueue, IQueueMaintenance, IQueueDeadLetterMaintenance, IDisposable
{
    private const string LeaseTokenMetaScope = "__noe_queue_meta__";
    private const string LeaseTokenMetaKey = "lease_token_hwm";
    private const int LeaseTokenTimeShift = 20;
    private const long LeaseTokenBlockSize = 65_536L;
    private const long MaxShiftableTimeMs = (long.MaxValue - LeaseTokenBlockSize) >> LeaseTokenTimeShift;
    private const int PayloadUtf8StackAllocThreshold = 512;
    private const int PayloadUtf8SinglePassMaxChars = 169; // UTF8Encoding.GetMaxByteCount(169) == 510 <= 512
    private const int MaxCachedQueueTopics = 256;

    // Compile-time ordinals matching QueueSqlStatements.Dequeue RETURNING projection.
    private const int DequeueOrdId = 0;
    private const int DequeueOrdSeq = 1;
    private const int DequeueOrdPriority = 2;
    private const int DequeueOrdOrderingKey = 3;
    private const int DequeueOrdIdempotencyKey = 4;
    private const int DequeueOrdPayloadJson = 5;
    private const int DequeueOrdPayloadDigest = 6;
    private const int DequeueOrdAttempts = 7;
    private const int DequeueOrdMaxAttempts = 8;
    private const int DequeueOrdAuthorityTerm = 9;
    private const int DequeueOrdActorUserId = 10;
    private const int DequeueOrdRunAs = 11;
    private const int DequeueOrdCorrelationId = 12;

    private static readonly byte[] LeaseTokenMetaDigest = new byte[32];
    private static readonly Encoding Utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly ConcurrentDictionary<(string Queue, QueueLane Lane), TopicKey> QueueTopicCache = new();

    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly ICommitNotifier _commitNotifier;
    private readonly DeadlineScheduler _deadlineScheduler;
    private readonly QueueEngineOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly Random _random;
    private readonly Lock _randomLock = new();
    private readonly Lock _leaseTokenLock = new();
    private readonly SemaphoreSlim _leaseTokenReserveGate = new(1, 1);
    private readonly IDisposable _deadlineRegistration;
    private readonly ConditionalWeakTable<DbConnection, SqliteQueueCommandCache> _commandCaches = new();

    private long _seq;
    private bool _seqInitialized;
    private long _leaseToken;
    private long _leaseTokenBlockEnd;
    private int _disposed;

    public SqliteQueueEngine(
        ISqliteWriteExecutor writeExecutor,
        ICommitNotifier commitNotifier,
        DeadlineScheduler deadlineScheduler,
        QueueEngineOptions? options = null,
        TimeProvider? timeProvider = null,
        Random? random = null)
    {
        ArgumentNullException.ThrowIfNull(writeExecutor);
        ArgumentNullException.ThrowIfNull(commitNotifier);
        ArgumentNullException.ThrowIfNull(deadlineScheduler);

        _options = options ?? new QueueEngineOptions();
        _options.Validate();

        _writeExecutor = writeExecutor;
        _commitNotifier = commitNotifier;
        _deadlineScheduler = deadlineScheduler;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _random = random ?? Random.Shared;

        _deadlineRegistration = _deadlineScheduler.RegisterCallback(OnDeadlineDueAsync);
    }

    public static TopicKey QueueTopic(QueueName queue, QueueLane lane)
    {
        ValidateQueueName(queue);
        var key = (queue.Value, lane);
        if (QueueTopicCache.TryGetValue(key, out var cached))
        {
            return cached;
        }

        var topic = new TopicKey($"queue:{queue.Value}:{LaneToDb(lane)}");
        if (QueueTopicCache.Count < MaxCachedQueueTopics)
        {
            QueueTopicCache.TryAdd(key, topic);
        }

        return topic;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _deadlineRegistration.Dispose();
            foreach (var (_, cache) in _commandCaches)
            {
                cache.Dispose();
            }

            _commandCaches.Clear();
        }
    }

    private SqliteQueueCommandCache GetCommandCache(DbConnection connection) =>
        _commandCaches.GetOrCreateValue(connection);

    public async ValueTask SeedDeadlinesAsync(CancellationToken ct = default)
    {
        var (nextVisibleMs, nextLeaseMs) = await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                if (!await QueueTableExistsAsync(unit.Connection, unit.Transaction, token).ConfigureAwait(false))
                {
                    return ((long?)null, (long?)null);
                }

                return await QueryEarliestDeadlinesAsync(unit.Connection, unit.Transaction, NowMs(), token).ConfigureAwait(false);
            },
            ct).ConfigureAwait(false);

        if (nextVisibleMs is { } visibleMs)
        {
            _deadlineScheduler.Schedule(visibleMs);
        }

        if (nextLeaseMs is { } leaseMs)
        {
            _deadlineScheduler.Schedule(leaseMs);
        }
    }

    public async ValueTask<IReadOnlyList<RecoveredLease>> RecoverAndSeedDeadlinesAsync(CancellationToken ct = default)
    {
        var (recovery, nextVisibleMs, nextLeaseMs) = await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                if (!await QueueTableExistsAsync(unit.Connection, unit.Transaction, token).ConfigureAwait(false))
                {
                    return (LeaseRecoveryResult.Empty, (long?)null, (long?)null);
                }

                long nowMs = NowMs();
                var recoveredLeases = await RecoverExpiredLeasesCoreAsync(unit, nowMs, token).ConfigureAwait(false);
                var (visibleMs, leaseMs) = await QueryEarliestDeadlinesAsync(unit.Connection, unit.Transaction, nowMs, token)
                    .ConfigureAwait(false);
                return (recoveredLeases, visibleMs, leaseMs);
            },
            ct).ConfigureAwait(false);

        ScheduleFutureDeadlines(recovery.FutureDeadlines);

        if (nextVisibleMs is { } visibleMs)
        {
            _deadlineScheduler.Schedule(visibleMs);
        }

        if (nextLeaseMs is { } leaseMs)
        {
            _deadlineScheduler.Schedule(leaseMs);
        }

        return recovery.Recovered;
    }

    public async ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct)
    {
        ValidateQueueName(queue);
        ValidateEnqueueRequest(request);

        var (result, futureDeadline) = await _writeExecutor.ExecuteAsync(
            (unit, token) =>
            {
                var outcome = EnqueueCore(unit, queue, request, throwOnConflict: false);
                return ValueTask.FromResult(outcome);
            },
            ct).ConfigureAwait(false);

        if (futureDeadline is { } deadline)
        {
            _deadlineScheduler.Schedule(deadline.DeadlineMs, deadline.Topic);
        }

        return result;
    }

    public async ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(
        QueueName queue,
        IReadOnlyList<EnqueueRequest> batch,
        CancellationToken ct)
    {
        ValidateQueueName(queue);
        ArgumentNullException.ThrowIfNull(batch);

        if (batch.Count == 0)
        {
            return Array.Empty<EnqueueResult>();
        }

        for (int i = 0; i < batch.Count; i++)
        {
            ValidateEnqueueRequest(batch[i]);
        }

        var (results, futureDeadlines) = await _writeExecutor.ExecuteAsync(
            (unit, token) =>
            {
                var list = new EnqueueResult[batch.Count];
                List<(long DeadlineMs, TopicKey Topic)>? deadlines = null;

                for (int i = 0; i < batch.Count; i++)
                {
                    var (result, deadline) = EnqueueCore(unit, queue, batch[i], throwOnConflict: false);
                    list[i] = result;
                    if (deadline is { } d)
                    {
                        deadlines ??= [];
                        deadlines.Add(d);
                    }
                }

                return ValueTask.FromResult<(IReadOnlyList<EnqueueResult>, List<(long DeadlineMs, TopicKey Topic)>?)>((list, deadlines));
            },
            ct).ConfigureAwait(false);

        if (futureDeadlines is not null)
        {
            foreach (var (deadlineMs, topic) in futureDeadlines)
            {
                _deadlineScheduler.Schedule(deadlineMs, topic);
            }
        }

        return results;
    }

    public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request)
    {
        ArgumentNullException.ThrowIfNull(unit);
        ValidateQueueName(queue);
        ValidateEnqueueRequest(request);

        var (_, futureDeadline) = EnqueueCore(unit, queue, request, throwOnConflict: true);
        if (futureDeadline is { } deadline)
        {
            _deadlineScheduler.Schedule(deadline.DeadlineMs, deadline.Topic);
        }
    }

    public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(
        QueueName queue,
        QueueLane lane,
        int max,
        TimeSpan visibility,
        CancellationToken ct) =>
        DequeueCoreAsync(queue, lane, max, visibility, _options.LeaseOwner, ct);

    public async IAsyncEnumerable<QueueLease> ConsumeAsync(
        QueueName queue,
        QueueLane lane,
        ConsumeOptions options,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ValidateQueueName(queue);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(options.MaxBatch);
        if (options.VisibilityTimeout <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(options), "VisibilityTimeout must be positive.");
        }

        string owner = string.IsNullOrWhiteSpace(options.OwnerId) ? _options.LeaseOwner : options.OwnerId;
        var topicSet = TopicSet.From(QueueTopic(queue, lane));
        long commitSeq = 0;

        while (!ct.IsCancellationRequested)
        {
            long epochBeforeDequeue = _deadlineScheduler.CurrentEpoch;
            var batch = await DequeueCoreAsync(queue, lane, options.MaxBatch, options.VisibilityTimeout, owner, ct)
                .ConfigureAwait(false);

            if (batch.Count > 0)
            {
                for (int i = 0; i < batch.Count; i++)
                {
                    yield return batch[i];
                }

                continue;
            }

            commitSeq = await WaitForWorkAsync(topicSet, commitSeq, epochBeforeDequeue, ct).ConfigureAwait(false);
        }
    }

    public async ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(lease);

        var (acked, futureDeadline) = await _writeExecutor.ExecuteAsync(
            (unit, token) => unit.Connection is SqliteConnection
                ? ValueTask.FromResult(AckCoreSync(unit, lease, token))
                : AckCoreAsync(unit, lease, token),
            ct).ConfigureAwait(false);

        if (futureDeadline is { } scheduled)
        {
            _deadlineScheduler.Schedule(scheduled.DeadlineMs, scheduled.Topic);
        }

        return acked;
    }

    private (bool Acked, (long DeadlineMs, TopicKey Topic)? FutureDeadline) AckCoreSync(
        IWriteUnit unit,
        QueueLease lease,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        long nowMs = NowMs();
        QueueName queue;
        string? orderingKey;

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentAck(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(nowMs, lease.Id, lease.LeaseToken);

            using var reader = cached.Command.ExecuteReader();
            if (!reader.Read())
            {
                return (false, null);
            }

            queue = new QueueName(reader.GetString(1));
            orderingKey = reader.IsDBNull(2) ? null : reader.GetString(2);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnAck(cached);
            }
            else
            {
                cached.Dispose();
            }
        }

        (long DeadlineMs, TopicKey Topic)? deadline = null;
        if (orderingKey is not null)
        {
            var head = QueryEligibleGroupHeadSync(cache, unit.Connection, unit.Transaction, queue, orderingKey);
            deadline = HandleEligibleGroupHead(unit, queue, head, nowMs);
        }

        return (true, deadline);
    }

    private async ValueTask<(bool Acked, (long DeadlineMs, TopicKey Topic)? FutureDeadline)> AckCoreAsync(
        IWriteUnit unit,
        QueueLease lease,
        CancellationToken ct)
    {
        long nowMs = NowMs();
        QueueName queue;
        string? orderingKey;

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentAck(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(nowMs, lease.Id, lease.LeaseToken);

            await using var reader = await cached.Command.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                return (false, null);
            }

            queue = new QueueName(reader.GetString(1));
            orderingKey = reader.IsDBNull(2) ? null : reader.GetString(2);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnAck(cached);
            }
            else
            {
                cached.Dispose();
            }
        }

        (long DeadlineMs, TopicKey Topic)? deadline = null;
        if (orderingKey is not null)
        {
            var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, queue, orderingKey, ct)
                .ConfigureAwait(false);
            deadline = HandleEligibleGroupHead(unit, queue, head, nowMs);
        }

        return (true, deadline);
    }

    public async ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(lease);
        ArgumentNullException.ThrowIfNull(failure);

        long backoffMs = ComputeBackoffMs(lease.Attempt, failure.RetryAfter);
        string formattedError = FormatFailure(failure);

        var (outcome, futureDeadline) = await _writeExecutor.ExecuteAsync(
            (unit, token) => unit.Connection is SqliteConnection
                ? ValueTask.FromResult(NackCoreSync(unit, lease, failure.Permanent, backoffMs, formattedError, token))
                : NackCoreAsync(unit, lease, failure.Permanent, backoffMs, formattedError, token),
            ct).ConfigureAwait(false);

        if (futureDeadline is { } deadline)
        {
            _deadlineScheduler.Schedule(deadline.DeadlineMs, deadline.Topic);
        }

        return outcome;
    }

    private (NackOutcome Outcome, (long DeadlineMs, TopicKey Topic)? FutureDeadline) NackCoreSync(
        IWriteUnit unit,
        QueueLease lease,
        bool permanent,
        long backoffMs,
        string formattedError,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        long nowMs = NowMs();
        long visibleAtMs = checked(nowMs + backoffMs);
        string newStatus;
        QueueName queue;
        QueueLane lane;
        string? orderingKey;

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentNack(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(permanent, visibleAtMs, formattedError, nowMs, lease.Id, lease.LeaseToken);

            using var reader = cached.Command.ExecuteReader();
            if (!reader.Read())
            {
                return (NackOutcome.LeaseLost, null);
            }

            newStatus = reader.GetString(1);
            queue = new QueueName(reader.GetString(2));
            lane = LaneFromDb(reader.GetString(3));
            orderingKey = reader.IsDBNull(4) ? null : reader.GetString(4);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnNack(cached);
            }
            else
            {
                cached.Dispose();
            }
        }

        bool deadLettered = string.Equals(newStatus, "dead", StringComparison.Ordinal);
        NackOutcome nackOutcome = deadLettered ? NackOutcome.DeadLettered : NackOutcome.Requeued;

        if (orderingKey is not null)
        {
            var head = QueryEligibleGroupHeadSync(cache, unit.Connection, unit.Transaction, queue, orderingKey);
            var headDeadline = HandleEligibleGroupHead(unit, queue, head, nowMs);
            return (nackOutcome, headDeadline);
        }

        if (deadLettered)
        {
            return (NackOutcome.DeadLettered, null);
        }

        var topic = QueueTopic(queue, lane);
        if (visibleAtMs <= nowMs)
        {
            RegisterTopic(unit, topic);
            return (NackOutcome.Requeued, null);
        }

        return (NackOutcome.Requeued, (visibleAtMs, topic));
    }

    private async ValueTask<(NackOutcome Outcome, (long DeadlineMs, TopicKey Topic)? FutureDeadline)> NackCoreAsync(
        IWriteUnit unit,
        QueueLease lease,
        bool permanent,
        long backoffMs,
        string formattedError,
        CancellationToken ct)
    {
        long nowMs = NowMs();
        long visibleAtMs = checked(nowMs + backoffMs);
        string newStatus;
        QueueName queue;
        QueueLane lane;
        string? orderingKey;

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentNack(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(permanent, visibleAtMs, formattedError, nowMs, lease.Id, lease.LeaseToken);

            await using var reader = await cached.Command.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                return (NackOutcome.LeaseLost, null);
            }

            newStatus = reader.GetString(1);
            queue = new QueueName(reader.GetString(2));
            lane = LaneFromDb(reader.GetString(3));
            orderingKey = reader.IsDBNull(4) ? null : reader.GetString(4);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnNack(cached);
            }
            else
            {
                cached.Dispose();
            }
        }

        bool deadLettered = string.Equals(newStatus, "dead", StringComparison.Ordinal);
        NackOutcome nackOutcome = deadLettered ? NackOutcome.DeadLettered : NackOutcome.Requeued;

        if (orderingKey is not null)
        {
            var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, queue, orderingKey, ct)
                .ConfigureAwait(false);
            var headDeadline = HandleEligibleGroupHead(unit, queue, head, nowMs);
            return (nackOutcome, headDeadline);
        }

        if (deadLettered)
        {
            return (NackOutcome.DeadLettered, null);
        }

        var topic = QueueTopic(queue, lane);
        if (visibleAtMs <= nowMs)
        {
            RegisterTopic(unit, topic);
            return (NackOutcome.Requeued, null);
        }

        return (NackOutcome.Requeued, (visibleAtMs, topic));
    }

    public async ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(lease);
        if (visibility <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(visibility), visibility, "Visibility timeout must be positive.");
        }

        long visibilityMs = ToPositiveMilliseconds(visibility);

        var (extended, leaseExpiresMs) = await _writeExecutor.ExecuteAsync(
            (unit, token) => unit.Connection is SqliteConnection
                ? ValueTask.FromResult(ExtendCoreSync(unit, lease, visibilityMs, token))
                : ExtendCoreAsync(unit, lease, visibilityMs, token),
            ct).ConfigureAwait(false);

        if (extended)
        {
            _deadlineScheduler.Schedule(leaseExpiresMs);
        }

        return extended;
    }

    private (bool Extended, long LeaseExpiresMs) ExtendCoreSync(
        IWriteUnit unit,
        QueueLease lease,
        long visibilityMs,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        long nowMs = NowMs();
        long expiresMs = checked(nowMs + visibilityMs);

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentExtend(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(expiresMs, nowMs, lease.Id, lease.LeaseToken);

            using var reader = cached.Command.ExecuteReader();
            bool ok = reader.Read() && !reader.IsDBNull(0);
            return (ok, expiresMs);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnExtend(cached);
            }
            else
            {
                cached.Dispose();
            }
        }
    }

    private async ValueTask<(bool Extended, long LeaseExpiresMs)> ExtendCoreAsync(
        IWriteUnit unit,
        QueueLease lease,
        long visibilityMs,
        CancellationToken ct)
    {
        long nowMs = NowMs();
        long expiresMs = checked(nowMs + visibilityMs);

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentExtend(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(expiresMs, nowMs, lease.Id, lease.LeaseToken);

            await using var reader = await cached.Command.ExecuteReaderAsync(ct).ConfigureAwait(false);
            bool ok = await reader.ReadAsync(ct).ConfigureAwait(false) && !reader.IsDBNull(0);
            return (ok, expiresMs);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnExtend(cached);
            }
            else
            {
                cached.Dispose();
            }
        }
    }

    public async ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct)
    {
        ValidateQueueName(queue);
        ArgumentException.ThrowIfNullOrEmpty(idempotencyKey);

        var (cancelled, futureDeadline) = await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = NowMs();
                long cancelledSeq;
                string? orderingKey;

                await using (var cmd = unit.Connection.CreateCommand())
                {
                    cmd.Transaction = unit.Transaction;
                    cmd.CommandText = QueueSqlStatements.CancelByKey;
                    AddParam(cmd, "@now", nowMs);
                    AddParam(cmd, "@q", queue.Value);
                    AddParam(cmd, "@idem", idempotencyKey);

                    await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                    if (!await reader.ReadAsync(token).ConfigureAwait(false))
                    {
                        return (false, ((long DeadlineMs, TopicKey Topic)?)null);
                    }

                    cancelledSeq = reader.GetInt64(1);
                    orderingKey = reader.IsDBNull(3) ? null : reader.GetString(3);
                }

                (long DeadlineMs, TopicKey Topic)? deadline = null;
                if (orderingKey is not null)
                {
                    var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, queue, orderingKey, token)
                        .ConfigureAwait(false);
                    deadline = HandleEligibleGroupHead(
                        unit,
                        queue,
                        head,
                        nowMs,
                        minHeadSeqExclusive: cancelledSeq);
                }

                return (true, deadline);
            },
            ct).ConfigureAwait(false);

        if (futureDeadline is { } scheduled)
        {
            _deadlineScheduler.Schedule(scheduled.DeadlineMs, scheduled.Topic);
        }

        return cancelled;
    }

    public async ValueTask<IReadOnlyList<RecoveredLease>> RecoverExpiredLeasesAsync(CancellationToken ct = default)
    {
        var recovery = await _writeExecutor.ExecuteAsync(
            (unit, token) => RecoverExpiredLeasesCoreAsync(unit, NowMs(), token),
            ct).ConfigureAwait(false);

        ScheduleFutureDeadlines(recovery.FutureDeadlines);
        return recovery.Recovered;
    }

    public ValueTask<int> PurgeCompletedAsync(DateTimeOffset olderThan, int? maxRows = null, CancellationToken ct = default)
    {
        int limit = maxRows ?? _options.PurgeBatchSize;
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(limit);

        long cutoffMs = olderThan.ToUnixTimeMilliseconds();
        long retentionMs = ToPositiveMilliseconds(_options.DedupeReceiptRetention);

        return _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = NowMs();
                long expiresAtMs = checked(nowMs + retentionMs);
                var receipts = new List<(string Scope, string Key, byte[] Digest, string Outcome, string ResultRef, long CreatedAtMs)>();
                int purged = 0;

                await using (var deleteCmd = unit.Connection.CreateCommand())
                {
                    deleteCmd.Transaction = unit.Transaction;
                    deleteCmd.CommandText = QueueSqlStatements.PurgeCompleted;
                    AddParam(deleteCmd, "@cutoff", cutoffMs);
                    AddParam(deleteCmd, "@limit", limit);

                    await using var reader = await deleteCmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                    while (await reader.ReadAsync(token).ConfigureAwait(false))
                    {
                        purged++;
                        if (!reader.IsDBNull(2))
                        {
                            long id = reader.GetInt64(0);
                            string queueName = reader.GetString(1);
                            string idemKey = reader.GetString(2);
                            byte[] digest = ReadBlob(reader, 3);
                            string status = reader.GetString(4);
                            long createdAtMs = reader.GetInt64(5);
                            receipts.Add((queueName, idemKey, digest, status, id.ToString(CultureInfo.InvariantCulture), createdAtMs));
                        }
                    }
                }

                if (receipts.Count > 0)
                {
                    await using var receiptCmd = unit.Connection.CreateCommand();
                    receiptCmd.Transaction = unit.Transaction;
                    receiptCmd.CommandText = QueueSqlStatements.UpsertDedupeReceipt;

                    var pScope = AddParam(receiptCmd, "@scope", string.Empty);
                    var pKey = AddParam(receiptCmd, "@key", string.Empty);
                    var pDigest = AddParam(receiptCmd, "@digest", Array.Empty<byte>());
                    var pOutcome = AddParam(receiptCmd, "@outcome", string.Empty);
                    var pResultRef = AddParam(receiptCmd, "@result_ref", DBNull.Value);
                    var pCreated = AddParam(receiptCmd, "@created_at_ms", 0L);
                    var pExpires = AddParam(receiptCmd, "@expires_at_ms", expiresAtMs);
                    AddParam(receiptCmd, "@now", nowMs);

                    for (int i = 0; i < receipts.Count; i++)
                    {
                        var r = receipts[i];
                        pScope.Value = r.Scope;
                        pKey.Value = r.Key;
                        pDigest.Value = r.Digest;
                        pOutcome.Value = r.Outcome;
                        pResultRef.Value = r.ResultRef;
                        pCreated.Value = r.CreatedAtMs;
                        pExpires.Value = expiresAtMs;
                        await receiptCmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                    }
                }

                return purged;
            },
            ct);
    }

    public async ValueTask<bool> ReplayDeadLetterAsync(long itemId, DateTimeOffset? notBefore = null, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(itemId);

        var (replayed, futureDeadline) = await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = NowMs();
                long visibleAtMs = notBefore?.ToUnixTimeMilliseconds() ?? nowMs;
                QueueName queue;
                QueueLane lane;
                string? orderingKey;

                await using (var cmd = unit.Connection.CreateCommand())
                {
                    cmd.Transaction = unit.Transaction;
                    cmd.CommandText = QueueSqlStatements.ReplayDeadLetter;
                    AddParam(cmd, "@visible_at_ms", visibleAtMs);
                    AddParam(cmd, "@now", nowMs);
                    AddParam(cmd, "@id", itemId);

                    await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                    if (!await reader.ReadAsync(token).ConfigureAwait(false))
                    {
                        return (false, ((long DeadlineMs, TopicKey Topic)?)null);
                    }

                    queue = new QueueName(reader.GetString(0));
                    lane = LaneFromDb(reader.GetString(1));
                    orderingKey = reader.IsDBNull(2) ? null : reader.GetString(2);
                }

                if (orderingKey is not null)
                {
                    var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, queue, orderingKey, token)
                        .ConfigureAwait(false);
                    var headDeadline = HandleEligibleGroupHead(
                        unit,
                        queue,
                        head,
                        nowMs,
                        requiredHeadId: itemId);
                    return (true, headDeadline);
                }

                var topic = QueueTopic(queue, lane);
                if (visibleAtMs <= nowMs)
                {
                    RegisterTopic(unit, topic);
                    return (true, ((long DeadlineMs, TopicKey Topic)?)null);
                }

                return (true, ((long DeadlineMs, TopicKey Topic)?)(visibleAtMs, topic));
            },
            ct).ConfigureAwait(false);

        if (futureDeadline is { } deadline)
        {
            _deadlineScheduler.Schedule(deadline.DeadlineMs, deadline.Topic);
        }

        return replayed;
    }

    public ValueTask<IReadOnlyList<DeadLetterItem>> ListDeadLettersAsync(QueueName queue, int limit = 100, CancellationToken ct = default)
    {
        ValidateQueueName(queue);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(limit);

        return _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                var items = new List<DeadLetterItem>();
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = QueueSqlStatements.ListDeadLetters;
                AddParam(cmd, "@q", queue.Value);
                AddParam(cmd, "@limit", limit);

                await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    items.Add(ReadDeadLetterItem(reader));
                }

                return (IReadOnlyList<DeadLetterItem>)items;
            },
            ct);
    }

    public ValueTask<DeadLetterItem?> TryGetDeadLetterAsync(long itemId, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(itemId);

        return _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = QueueSqlStatements.GetDeadLetterById;
                AddParam(cmd, "@id", itemId);

                await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false)
                    ? ReadDeadLetterItem(reader)
                    : null;
            },
            ct);
    }

    async ValueTask<int> IQueueDeadLetterMaintenance.RecoverExpiredLeasesAsync(CancellationToken ct)
    {
        var recovered = await RecoverExpiredLeasesAsync(ct).ConfigureAwait(false);
        return recovered.Count;
    }

    async ValueTask<IReadOnlyList<DeadLetterQueueItem>> IQueueDeadLetterMaintenance.ListDeadLettersAsync(
        QueueName queue,
        int limit,
        CancellationToken ct)
    {
        var items = await ListDeadLettersAsync(queue, limit, ct).ConfigureAwait(false);
        if (items.Count == 0)
        {
            return Array.Empty<DeadLetterQueueItem>();
        }

        var result = new DeadLetterQueueItem[items.Count];
        for (int i = 0; i < items.Count; i++)
        {
            result[i] = ToDeadLetterQueueItem(items[i]);
        }

        return result;
    }

    async ValueTask<DeadLetterQueueItem?> IQueueDeadLetterMaintenance.TryGetDeadLetterAsync(
        long itemId,
        CancellationToken ct)
    {
        var item = await TryGetDeadLetterAsync(itemId, ct).ConfigureAwait(false);
        return item is null ? null : ToDeadLetterQueueItem(item);
    }

    private static DeadLetterItem ReadDeadLetterItem(DbDataReader reader) => new(
        Id: reader.GetInt64(0),
        Seq: reader.GetInt64(1),
        Queue: new QueueName(reader.GetString(2)),
        Lane: LaneFromDb(reader.GetString(3)),
        PayloadJson: reader.GetString(4),
        PayloadDigest: DigestFromBytes(ReadBlob(reader, 5)),
        Attempts: reader.GetInt32(6),
        MaxAttempts: reader.GetInt32(7),
        LastError: reader.IsDBNull(8) ? null : reader.GetString(8),
        OrderingKey: reader.IsDBNull(9) ? null : reader.GetString(9),
        IdempotencyKey: reader.IsDBNull(10) ? null : reader.GetString(10),
        CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(11)),
        UpdatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(12)));

    private static DeadLetterQueueItem ToDeadLetterQueueItem(DeadLetterItem item) => new(
        Id: item.Id,
        IdempotencyKey: item.IdempotencyKey,
        PayloadJson: item.PayloadJson,
        UpdatedAtMs: item.UpdatedAt.ToUnixTimeMilliseconds(),
        Attempts: item.Attempts);

    public ValueTask RecordDedupeReceiptAsync(
        string scope,
        string key,
        Sha256Digest payloadDigest,
        string outcome,
        string? resultRef = null,
        TimeSpan? retention = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(scope);
        ArgumentException.ThrowIfNullOrEmpty(key);
        ArgumentException.ThrowIfNullOrEmpty(payloadDigest.Value);
        ArgumentException.ThrowIfNullOrWhiteSpace(outcome);

        TimeSpan ttl = retention ?? _options.DedupeReceiptRetention;
        if (ttl <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(retention), retention, "Retention must be positive.");
        }

        byte[] digestBytes = Convert.FromHexString(payloadDigest.Value);
        long retentionMs = ToPositiveMilliseconds(ttl);

        return _writeExecutor.ExecuteAsync<int>(
            async (unit, token) =>
            {
                long nowMs = NowMs();
                long expiresAtMs = checked(nowMs + retentionMs);

                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = QueueSqlStatements.UpsertDedupeReceipt;
                AddParam(cmd, "@scope", scope);
                AddParam(cmd, "@key", key);
                AddParam(cmd, "@digest", digestBytes);
                AddParam(cmd, "@outcome", outcome);
                AddParam(cmd, "@result_ref", (object?)resultRef ?? DBNull.Value);
                AddParam(cmd, "@created_at_ms", nowMs);
                AddParam(cmd, "@expires_at_ms", expiresAtMs);
                AddParam(cmd, "@now", nowMs);

                return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            },
            ct).AsValueTaskVoid();
    }

    public ValueTask<DedupeReceipt?> TryGetDedupeReceiptAsync(string scope, string key, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(scope);
        ArgumentException.ThrowIfNullOrEmpty(key);

        return _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = NowMs();
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = QueueSqlStatements.LookupActiveDedupeReceipt;
                AddParam(cmd, "@scope", scope);
                AddParam(cmd, "@key", key);
                AddParam(cmd, "@now", nowMs);

                await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return (DedupeReceipt?)null;
                }

                return new DedupeReceipt(
                    Scope: scope,
                    Key: key,
                    PayloadDigest: DigestFromBytes(ReadBlob(reader, 0)),
                    Outcome: reader.GetString(1),
                    ResultRef: reader.IsDBNull(2) ? null : reader.GetString(2),
                    CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(3)),
                    ExpiresAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(4)));
            },
            ct);
    }

    public ValueTask<int> PurgeExpiredDedupeReceiptsAsync(CancellationToken ct = default)
    {
        return _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = QueueSqlStatements.PurgeExpiredDedupeReceipts;
                AddParam(cmd, "@now", NowMs());
                return await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
            },
            ct);
    }

    public async ValueTask<long?> GetEarliestDeadlineMsAsync(CancellationToken ct = default)
    {
        var (visibleMs, leaseMs) = await _writeExecutor.ExecuteAsync(
            (unit, token) => QueryEarliestDeadlinesAsync(unit.Connection, unit.Transaction, NowMs(), token),
            ct).ConfigureAwait(false);

        return (visibleMs, leaseMs) switch
        {
            (long v, long l) => Math.Min(v, l),
            (long v, null) => v,
            (null, long l) => l,
            _ => null
        };
    }

    public void ScheduleWakeup(long visibleAtMs) => _deadlineScheduler.Schedule(visibleAtMs);

    private (EnqueueResult Result, (long DeadlineMs, TopicKey Topic)? FutureDeadline) EnqueueCore(
        IWriteUnit unit,
        QueueName queue,
        EnqueueRequest request,
        bool throwOnConflict)
    {
        long nowMs = NowMs();
        long visibleAtMs = request.NotBefore?.ToUnixTimeMilliseconds() ?? nowMs;
        Span<byte> digestBytes = stackalloc byte[SHA256.HashSizeInBytes];
        ComputePayloadDigest(request.PayloadJson, digestBytes);
        var digest = DigestFromBytes(digestBytes);

        var cache = GetCommandCache(unit.Connection);

        // If an idempotency key is provided, first check active dedupe_receipts
        // (covers completed/cancelled rows that were already purged from queue_items).
        if (request.IdempotencyKey is not null)
        {
            var receiptResult = CheckActiveDedupeReceipt(cache, unit, queue, request, digestBytes, digest, nowMs, throwOnConflict);
            if (receiptResult is not null)
            {
                return (receiptResult, null);
            }
        }

        long seq = NextSeq(unit.Connection, unit.Transaction);
        string laneDb = LaneToDb(request.Lane);

        var cachedEnqueue = cache.RentEnqueue(unit.Connection, unit.Transaction);
        bool returnEnqueueToCache = true;
        try
        {
            cachedEnqueue.Bind(
                seq: seq,
                queueName: queue.Value,
                laneDb: laneDb,
                priority: request.Priority,
                orderingKey: request.OrderingKey,
                idempotencyKey: request.IdempotencyKey,
                payloadJson: request.PayloadJson,
                digestBytes: digestBytes,
                visibleAtMs: visibleAtMs,
                maxAttempts: request.MaxAttempts,
                authorityTerm: request.AuthorityTerm.Value,
                actorUserId: request.ActorUserId is { } actor ? actor.Value : null,
                runAs: request.RunAs,
                correlationId: request.CorrelationId,
                nowMs: nowMs);

            using var reader = cachedEnqueue.Command.ExecuteReader();
            if (reader.Read())
            {
                long insertedId = reader.GetInt64(0);
                long insertedSeq = reader.GetInt64(1);
                var queueTopic = QueueTopic(queue, request.Lane);

                if (request.NotifyTopic is { } notifyTopic && !string.IsNullOrEmpty(notifyTopic.Value))
                {
                    RegisterTopic(unit, notifyTopic);
                }

                (long DeadlineMs, TopicKey Topic)? futureDeadline = null;
                if (visibleAtMs <= nowMs)
                {
                    RegisterTopic(unit, queueTopic);
                }
                else
                {
                    futureDeadline = (visibleAtMs, queueTopic);
                }

                var enqueued = new EnqueueResult(
                    ItemId: insertedId,
                    Seq: insertedSeq,
                    Queue: queue,
                    Lane: request.Lane,
                    PayloadDigest: digest,
                    Status: EnqueueStatus.Enqueued);

                return (enqueued, futureDeadline);
            }
        }
        catch
        {
            returnEnqueueToCache = false;
            throw;
        }
        finally
        {
            if (returnEnqueueToCache)
            {
                cache.ReturnEnqueue(cachedEnqueue);
            }
            else
            {
                cachedEnqueue.Dispose();
            }
        }

        // Conflict on (queue_name, idempotency_key): read existing row via ux_queue_idem.
        if (request.IdempotencyKey is null)
        {
            throw new InvalidOperationException("Queue insert returned no row without an idempotency key.");
        }

        var cachedLookup = cache.RentLookupByIdempotencyKey(unit.Connection, unit.Transaction);
        bool returnLookupToCache = true;
        long existingId;
        long existingSeq;
        QueueLane existingLane;
        byte[] existingDigestBytes;
        try
        {
            cachedLookup.Bind(queue.Value, request.IdempotencyKey);

            using var lookupReader = cachedLookup.Command.ExecuteReader();
            if (!lookupReader.Read())
            {
                throw new InvalidOperationException(
                    $"Idempotency conflict detected on queue '{queue.Value}' for key '{request.IdempotencyKey}', but existing row was not found.");
            }

            existingId = lookupReader.GetInt64(0);
            existingSeq = lookupReader.GetInt64(1);
            existingLane = LaneFromDb(lookupReader.GetString(2));
            existingDigestBytes = ReadBlob(lookupReader, 3);
        }
        catch
        {
            returnLookupToCache = false;
            throw;
        }
        finally
        {
            if (returnLookupToCache)
            {
                cache.ReturnLookupByIdempotencyKey(cachedLookup);
            }
            else
            {
                cachedLookup.Dispose();
            }
        }

        var existingDigest = DigestFromBytes(existingDigestBytes);

        if (existingDigestBytes.AsSpan().SequenceEqual(digestBytes))
        {
            return (new EnqueueResult(
                ItemId: existingId,
                Seq: existingSeq,
                Queue: queue,
                Lane: existingLane,
                PayloadDigest: existingDigest,
                Status: EnqueueStatus.Deduplicated), null);
        }

        if (throwOnConflict)
        {
            throw new QueueIdempotencyConflictException(queue, request.IdempotencyKey, existingDigest, digest);
        }

        return (new EnqueueResult(
            ItemId: existingId,
            Seq: existingSeq,
            Queue: queue,
            Lane: existingLane,
            PayloadDigest: existingDigest,
            Status: EnqueueStatus.IdempotencyConflict,
            ErrorMessage: $"Idempotency key '{request.IdempotencyKey}' already exists on queue '{queue.Value}' with a different payload digest."), null);
    }

    private static EnqueueResult? CheckActiveDedupeReceipt(
        SqliteQueueCommandCache cache,
        IWriteUnit unit,
        QueueName queue,
        EnqueueRequest request,
        ReadOnlySpan<byte> digestBytes,
        Sha256Digest digest,
        long nowMs,
        bool throwOnConflict)
    {
        var cached = cache.RentLookupActiveDedupeReceipt(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        byte[] receiptDigestBytes;
        long itemId = 0;
        try
        {
            cached.Bind(queue.Value, request.IdempotencyKey!, nowMs);

            using var reader = cached.Command.ExecuteReader();
            if (!reader.Read())
            {
                return null;
            }

            receiptDigestBytes = ReadBlob(reader, 0);
            if (!reader.IsDBNull(2))
            {
                _ = long.TryParse(reader.GetString(2), NumberStyles.Integer, CultureInfo.InvariantCulture, out itemId);
            }
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnLookupActiveDedupeReceipt(cached);
            }
            else
            {
                cached.Dispose();
            }
        }

        var receiptDigest = DigestFromBytes(receiptDigestBytes);

        if (receiptDigestBytes.AsSpan().SequenceEqual(digestBytes))
        {
            return new EnqueueResult(
                ItemId: itemId,
                Seq: 0,
                Queue: queue,
                Lane: request.Lane,
                PayloadDigest: receiptDigest,
                Status: EnqueueStatus.Deduplicated);
        }

        if (throwOnConflict)
        {
            throw new QueueIdempotencyConflictException(queue, request.IdempotencyKey!, receiptDigest, digest);
        }

        return new EnqueueResult(
            ItemId: itemId,
            Seq: 0,
            Queue: queue,
            Lane: request.Lane,
            PayloadDigest: receiptDigest,
            Status: EnqueueStatus.IdempotencyConflict,
            ErrorMessage: $"Idempotency key '{request.IdempotencyKey}' already recorded in dedupe receipts for queue '{queue.Value}' with a different payload digest.");
    }

    private async ValueTask<IReadOnlyList<QueueLease>> DequeueCoreAsync(
        QueueName queue,
        QueueLane lane,
        int max,
        TimeSpan visibility,
        string leaseOwner,
        CancellationToken ct)
    {
        ValidateQueueName(queue);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(max);
        if (visibility <= TimeSpan.Zero)
        {
            throw new ArgumentOutOfRangeException(nameof(visibility), visibility, "Visibility timeout must be positive.");
        }

        long visibilityMs = ToPositiveMilliseconds(visibility);
        string laneDb = LaneToDb(lane);
        long leaseToken = await AllocateLeaseTokenAsync(NowMs(), ct).ConfigureAwait(false);

        var (leases, leaseExpiresMs) = await _writeExecutor.ExecuteAsync(
            (unit, token) => unit.Connection is SqliteConnection
                ? ValueTask.FromResult(DequeueSync(unit, queue, lane, laneDb, max, visibilityMs, leaseOwner, leaseToken, token))
                : DequeueAsyncFallback(unit, queue, lane, laneDb, max, visibilityMs, leaseOwner, leaseToken, token),
            ct).ConfigureAwait(false);

        if (leaseExpiresMs is { } deadlineMs)
        {
            _deadlineScheduler.Schedule(deadlineMs);
        }

        return leases;
    }

    private (IReadOnlyList<QueueLease> Leases, long? LeaseExpiresMs) DequeueSync(
        IWriteUnit unit,
        QueueName queue,
        QueueLane lane,
        string laneDb,
        int max,
        long visibilityMs,
        string leaseOwner,
        long leaseToken,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        long nowMs = NowMs();
        long expiresMs = checked(nowMs + visibilityMs);

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentDequeue(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(leaseOwner, leaseToken, expiresMs, nowMs, queue.Value, laneDb, max);

            using var reader = cached.Command.ExecuteReader();
            if (!reader.Read())
            {
                return (Array.Empty<QueueLease>(), null);
            }

            var leaseExpiresAt = DateTimeOffset.FromUnixTimeMilliseconds(expiresMs);
            var first = ReadDequeuedRow(reader, queue, lane, leaseOwner, leaseToken, leaseExpiresAt);

            if (!reader.Read())
            {
                return ([first.Lease], expiresMs);
            }

            var rows = new List<(int Priority, QueueLease Lease)>(Math.Min(max, 16))
            {
                first,
                ReadDequeuedRow(reader, queue, lane, leaseOwner, leaseToken, leaseExpiresAt)
            };

            while (reader.Read())
            {
                rows.Add(ReadDequeuedRow(reader, queue, lane, leaseOwner, leaseToken, leaseExpiresAt));
            }

            return (SortAndExtractLeases(rows), expiresMs);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnDequeue(cached);
            }
            else
            {
                cached.Dispose();
            }
        }
    }

    private async ValueTask<(IReadOnlyList<QueueLease> Leases, long? LeaseExpiresMs)> DequeueAsyncFallback(
        IWriteUnit unit,
        QueueName queue,
        QueueLane lane,
        string laneDb,
        int max,
        long visibilityMs,
        string leaseOwner,
        long leaseToken,
        CancellationToken ct)
    {
        long nowMs = NowMs();
        long expiresMs = checked(nowMs + visibilityMs);

        var cache = GetCommandCache(unit.Connection);
        var cached = cache.RentDequeue(unit.Connection, unit.Transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(leaseOwner, leaseToken, expiresMs, nowMs, queue.Value, laneDb, max);

            await using var reader = await cached.Command.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                return (Array.Empty<QueueLease>(), null);
            }

            var leaseExpiresAt = DateTimeOffset.FromUnixTimeMilliseconds(expiresMs);
            var first = ReadDequeuedRow(reader, queue, lane, leaseOwner, leaseToken, leaseExpiresAt);

            if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                return ([first.Lease], expiresMs);
            }

            var rows = new List<(int Priority, QueueLease Lease)>(Math.Min(max, 16))
            {
                first,
                ReadDequeuedRow(reader, queue, lane, leaseOwner, leaseToken, leaseExpiresAt)
            };

            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                rows.Add(ReadDequeuedRow(reader, queue, lane, leaseOwner, leaseToken, leaseExpiresAt));
            }

            return (SortAndExtractLeases(rows), expiresMs);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnDequeue(cached);
            }
            else
            {
                cached.Dispose();
            }
        }
    }

    private static (int Priority, QueueLease Lease) ReadDequeuedRow(
        DbDataReader reader,
        QueueName queue,
        QueueLane lane,
        string leaseOwner,
        long leaseToken,
        DateTimeOffset leaseExpiresAt)
    {
        var lease = new QueueLease(
            Id: reader.GetInt64(DequeueOrdId),
            Seq: reader.GetInt64(DequeueOrdSeq),
            Queue: queue,
            Lane: lane,
            PayloadJson: reader.GetString(DequeueOrdPayloadJson),
            PayloadDigest: DigestFromBytes(ReadBlob(reader, DequeueOrdPayloadDigest)),
            Attempt: reader.GetInt32(DequeueOrdAttempts),
            MaxAttempts: reader.GetInt32(DequeueOrdMaxAttempts),
            LeaseToken: leaseToken,
            LeaseOwner: leaseOwner,
            LeaseExpiresAt: leaseExpiresAt,
            OrderingKey: reader.IsDBNull(DequeueOrdOrderingKey) ? null : reader.GetString(DequeueOrdOrderingKey),
            IdempotencyKey: reader.IsDBNull(DequeueOrdIdempotencyKey) ? null : reader.GetString(DequeueOrdIdempotencyKey),
            AuthorityTerm: new AuthorityTerm(reader.GetInt64(DequeueOrdAuthorityTerm)),
            ActorUserId: reader.IsDBNull(DequeueOrdActorUserId) ? null : new UserId(reader.GetString(DequeueOrdActorUserId)),
            RunAs: reader.IsDBNull(DequeueOrdRunAs) ? null : reader.GetString(DequeueOrdRunAs),
            CorrelationId: reader.IsDBNull(DequeueOrdCorrelationId) ? null : reader.GetString(DequeueOrdCorrelationId));

        return (reader.GetInt32(DequeueOrdPriority), lease);
    }

    private static QueueLease[] SortAndExtractLeases(List<(int Priority, QueueLease Lease)> rows)
    {
        // RETURNING order is unspecified in SQLite: re-sort by (priority DESC, seq ASC).
        rows.Sort(static (left, right) =>
        {
            int prioCompare = right.Priority.CompareTo(left.Priority);
            return prioCompare != 0 ? prioCompare : left.Lease.Seq.CompareTo(right.Lease.Seq);
        });

        var result = new QueueLease[rows.Count];
        for (int i = 0; i < rows.Count; i++)
        {
            result[i] = rows[i].Lease;
        }

        return result;
    }

    private async ValueTask<long> WaitForWorkAsync(
        TopicSet topicSet,
        long commitSeq,
        long deadlineEpoch,
        CancellationToken ct)
    {
        using var waitCts = CancellationTokenSource.CreateLinkedTokenSource(ct);

        Task<long> commitTask = _commitNotifier.WaitAsync(topicSet, commitSeq, waitCts.Token).AsTask();
        Task<long> deadlineTask = _deadlineScheduler.WaitForWakeupAsync(deadlineEpoch, waitCts.Token).AsTask();

        try
        {
            Task winner = await Task.WhenAny(commitTask, deadlineTask).ConfigureAwait(false);
            await waitCts.CancelAsync().ConfigureAwait(false);

            if (ReferenceEquals(winner, commitTask))
            {
                return await commitTask.ConfigureAwait(false);
            }

            _ = await deadlineTask.ConfigureAwait(false);
            return commitTask.IsCompletedSuccessfully ? commitTask.Result : commitSeq;
        }
        finally
        {
            if (!waitCts.IsCancellationRequested)
            {
                await waitCts.CancelAsync().ConfigureAwait(false);
            }

            await ObserveTaskAsync(commitTask).ConfigureAwait(false);
            await ObserveTaskAsync(deadlineTask).ConfigureAwait(false);
        }
    }

    private async ValueTask OnDeadlineDueAsync(IReadOnlyCollection<TopicKey> dueTopics, CancellationToken ct)
    {
        var (recovery, nextVisibleMs, nextLeaseMs) = await _writeExecutor.ExecuteAsync(
            async (unit, token) =>
            {
                long nowMs = NowMs();
                var recovered = await RecoverExpiredLeasesCoreAsync(unit, nowMs, token).ConfigureAwait(false);
                var (visibleMs, leaseMs) = await QueryEarliestDeadlinesAsync(unit.Connection, unit.Transaction, nowMs, token)
                    .ConfigureAwait(false);
                return (recovered, visibleMs, leaseMs);
            },
            ct).ConfigureAwait(false);

        ScheduleFutureDeadlines(recovery.FutureDeadlines);

        if (nextVisibleMs is { } futureVisibleMs)
        {
            _deadlineScheduler.Schedule(futureVisibleMs);
        }

        if (nextLeaseMs is { } futureLeaseMs)
        {
            _deadlineScheduler.Schedule(futureLeaseMs);
        }

        if (dueTopics.Count > 0)
        {
            if (recovery.RegisteredTopics is { Count: > 0 } alreadyPublished)
            {
                List<TopicKey>? remaining = null;
                foreach (var topic in dueTopics)
                {
                    if (!alreadyPublished.Contains(topic))
                    {
                        remaining ??= [];
                        remaining.Add(topic);
                    }
                }

                if (remaining is { Count: > 0 })
                {
                    PublishTopics(remaining.ToArray());
                }
            }
            else
            {
                var topicsArray = dueTopics as TopicKey[] ?? [.. dueTopics];
                PublishTopics(topicsArray);
            }
        }
    }

    private async ValueTask<LeaseRecoveryResult> RecoverExpiredLeasesCoreAsync(
        IWriteUnit unit,
        long nowMs,
        CancellationToken ct)
    {
        var recovered = new List<RecoveredLease>();
        HashSet<TopicKey>? registeredTopics = null;
        HashSet<(string Queue, string OrderingKey)>? affectedGroups = null;

        await using (var cmd = unit.Connection.CreateCommand())
        {
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = QueueSqlStatements.RecoverExpiredLeases;
            AddParam(cmd, "@now", nowMs);

            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                long id = reader.GetInt64(0);
                var queue = new QueueName(reader.GetString(1));
                var lane = LaneFromDb(reader.GetString(2));
                var status = StatusFromDb(reader.GetString(3));
                string? orderingKey = reader.IsDBNull(4) ? null : reader.GetString(4);

                recovered.Add(new RecoveredLease(id, queue, lane, status));

                if (orderingKey is not null)
                {
                    affectedGroups ??= [];
                    affectedGroups.Add((queue.Value, orderingKey));
                }
                else if (status == QueueStatus.Ready)
                {
                    registeredTopics ??= [];
                    var topic = QueueTopic(queue, lane);
                    if (registeredTopics.Add(topic))
                    {
                        RegisterTopic(unit, topic);
                    }
                }
            }
        }

        List<(long DeadlineMs, TopicKey Topic)>? futureDeadlines = null;
        if (affectedGroups is not null)
        {
            registeredTopics ??= [];
            foreach (var (queueName, orderingKey) in affectedGroups)
            {
                var queue = new QueueName(queueName);
                var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, queue, orderingKey, ct)
                    .ConfigureAwait(false);
                var deadline = HandleEligibleGroupHead(unit, queue, head, nowMs, registeredTopics);
                if (deadline is { } future)
                {
                    futureDeadlines ??= [];
                    futureDeadlines.Add(future);
                }
            }
        }

        return new LeaseRecoveryResult(recovered, registeredTopics, futureDeadlines);
    }

    private static EligibleGroupHead? QueryEligibleGroupHeadSync(
        SqliteQueueCommandCache cache,
        DbConnection connection,
        DbTransaction transaction,
        QueueName queue,
        string orderingKey)
    {
        var cached = cache.RentSelectEligibleGroupHead(connection, transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(queue.Value, orderingKey);

            using var reader = cached.Command.ExecuteReader();
            if (!reader.Read())
            {
                return null;
            }

            return new EligibleGroupHead(
                Id: reader.GetInt64(0),
                Seq: reader.GetInt64(1),
                Lane: LaneFromDb(reader.GetString(2)),
                Status: reader.GetString(3),
                VisibleAtMs: reader.GetInt64(4));
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnSelectEligibleGroupHead(cached);
            }
            else
            {
                cached.Dispose();
            }
        }
    }

    private async ValueTask<EligibleGroupHead?> QueryEligibleGroupHeadAsync(
        DbConnection connection,
        DbTransaction transaction,
        QueueName queue,
        string orderingKey,
        CancellationToken ct)
    {
        var cache = GetCommandCache(connection);
        var cached = cache.RentSelectEligibleGroupHead(connection, transaction);
        bool returnToCache = true;
        try
        {
            cached.Bind(queue.Value, orderingKey);

            await using var reader = await cached.Command.ExecuteReaderAsync(ct).ConfigureAwait(false);
            if (!await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                return null;
            }

            return new EligibleGroupHead(
                Id: reader.GetInt64(0),
                Seq: reader.GetInt64(1),
                Lane: LaneFromDb(reader.GetString(2)),
                Status: reader.GetString(3),
                VisibleAtMs: reader.GetInt64(4));
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnSelectEligibleGroupHead(cached);
            }
            else
            {
                cached.Dispose();
            }
        }
    }

    private (long DeadlineMs, TopicKey Topic)? HandleEligibleGroupHead(
        IWriteUnit unit,
        QueueName queue,
        EligibleGroupHead? head,
        long nowMs,
        HashSet<TopicKey>? registeredTopics = null,
        long? minHeadSeqExclusive = null,
        long? requiredHeadId = null)
    {
        if (head is not { } successor)
        {
            return null;
        }

        if (!string.Equals(successor.Status, "ready", StringComparison.Ordinal))
        {
            return null;
        }

        if (minHeadSeqExclusive is { } minSeq && successor.Seq <= minSeq)
        {
            return null;
        }

        if (requiredHeadId is { } expectedId && successor.Id != expectedId)
        {
            return null;
        }

        var topic = QueueTopic(queue, successor.Lane);
        if (successor.VisibleAtMs <= nowMs)
        {
            if (registeredTopics is null || registeredTopics.Add(topic))
            {
                RegisterTopic(unit, topic);
            }

            return null;
        }

        return (successor.VisibleAtMs, topic);
    }

    private void ScheduleFutureDeadlines(List<(long DeadlineMs, TopicKey Topic)>? futureDeadlines)
    {
        if (futureDeadlines is null)
        {
            return;
        }

        foreach (var (deadlineMs, topic) in futureDeadlines)
        {
            _deadlineScheduler.Schedule(deadlineMs, topic);
        }
    }

    private readonly record struct EligibleGroupHead(
        long Id,
        long Seq,
        QueueLane Lane,
        string Status,
        long VisibleAtMs);

    private readonly record struct LeaseRecoveryResult(
        List<RecoveredLease> Recovered,
        HashSet<TopicKey>? RegisteredTopics,
        List<(long DeadlineMs, TopicKey Topic)>? FutureDeadlines)
    {
        public static LeaseRecoveryResult Empty => new([], null, null);
    }

    private static async ValueTask<bool> QueueTableExistsAsync(
        DbConnection connection,
        DbTransaction transaction,
        CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = QueueSqlStatements.CheckQueueTableExists;
        object? result = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return result is not null && result is not DBNull;
    }

    private static async ValueTask<(long? MinFutureVisibleMs, long? MinLeaseExpiresMs)> QueryEarliestDeadlinesAsync(
        DbConnection connection,
        DbTransaction transaction,
        long nowMs,
        CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = QueueSqlStatements.QueryEarliestDeadlines;
        AddParam(cmd, "@now", nowMs);

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (!await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            return (null, null);
        }

        long? visibleMs = reader.IsDBNull(0) ? null : Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture);
        long? leaseMs = reader.IsDBNull(1) ? null : Convert.ToInt64(reader.GetValue(1), CultureInfo.InvariantCulture);
        return (visibleMs, leaseMs);
    }

    internal long ComputeBackoffMs(int attempt, TimeSpan? retryAfter)
    {
        if (retryAfter is { } explicitDelay)
        {
            if (explicitDelay <= TimeSpan.Zero)
            {
                return 0;
            }

            return (long)Math.Ceiling(explicitDelay.TotalMilliseconds);
        }

        if (_options.BackoffBase <= TimeSpan.Zero)
        {
            return 0;
        }

        int exponent = Math.Clamp(attempt - 1, 0, 30);
        double baseMs = _options.BackoffBase.TotalMilliseconds;
        double capMs = _options.BackoffCap.TotalMilliseconds;
        double bounded = Math.Min(baseMs * Math.Pow(2.0, exponent), capMs);

        double rand;
        lock (_randomLock)
        {
            rand = _random.NextDouble();
        }

        double jittered = bounded * (0.5 + (0.5 * rand));
        return Math.Max(0L, (long)Math.Round(jittered, MidpointRounding.AwayFromZero));
    }

    private long NextSeq(DbConnection connection, DbTransaction transaction)
    {
        if (!_seqInitialized)
        {
            using var cmd = connection.CreateCommand();
            cmd.Transaction = transaction;
            cmd.CommandText = "SELECT COALESCE(MAX(seq), 0) FROM queue_items;";
            long maxSeq = Convert.ToInt64(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
            Volatile.Write(ref _seq, maxSeq);
            _seqInitialized = true;
        }

        return Interlocked.Increment(ref _seq);
    }

    private async ValueTask<long> AllocateLeaseTokenAsync(long nowMs, CancellationToken ct)
    {
        lock (_leaseTokenLock)
        {
            if (_leaseToken < _leaseTokenBlockEnd)
            {
                return ++_leaseToken;
            }
        }

        await _leaseTokenReserveGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            long currentLeaseToken;
            lock (_leaseTokenLock)
            {
                if (_leaseToken < _leaseTokenBlockEnd)
                {
                    return ++_leaseToken;
                }

                currentLeaseToken = _leaseToken;
            }

            // Reserve the next block in its own committed write transaction BEFORE any dequeue
            // savepoint runs, and do NOT publish the block in memory until commit succeeds.
            var (reservedFirstToken, newBlockEnd) = await _writeExecutor.ExecuteAsync(
                (unit, _) =>
                {
                    long maxFromItems;
                    using (var maxCmd = unit.Connection.CreateCommand())
                    {
                        maxCmd.Transaction = unit.Transaction;
                        maxCmd.CommandText = "SELECT COALESCE(MAX(lease_token), 0) FROM queue_items;";
                        maxFromItems = Convert.ToInt64(maxCmd.ExecuteScalar(), CultureInfo.InvariantCulture);
                    }

                    long persistedHwm = 0;
                    using (var hwmCmd = unit.Connection.CreateCommand())
                    {
                        hwmCmd.Transaction = unit.Transaction;
                        hwmCmd.CommandText = QueueSqlStatements.SelectLeaseTokenHighWater;
                        AddParam(hwmCmd, "@scope", LeaseTokenMetaScope);
                        AddParam(hwmCmd, "@key", LeaseTokenMetaKey);
                        object? raw = hwmCmd.ExecuteScalar();
                        if (raw is string text && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out long parsed))
                        {
                            persistedHwm = parsed;
                        }
                    }

                    long timeFloor = ComputeTimeFloor(nowMs);
                    long baseToken = Math.Max(Math.Max(maxFromItems, persistedHwm), Math.Max(currentLeaseToken, timeFloor));
                    long blockEnd = checked(baseToken + LeaseTokenBlockSize);

                    using (var upsertCmd = unit.Connection.CreateCommand())
                    {
                        upsertCmd.Transaction = unit.Transaction;
                        upsertCmd.CommandText = QueueSqlStatements.UpsertLeaseTokenHighWater;
                        AddParam(upsertCmd, "@scope", LeaseTokenMetaScope);
                        AddParam(upsertCmd, "@key", LeaseTokenMetaKey);
                        AddParam(upsertCmd, "@digest", LeaseTokenMetaDigest);
                        AddParam(upsertCmd, "@hwm", blockEnd.ToString(CultureInfo.InvariantCulture));
                        AddParam(upsertCmd, "@now", nowMs);
                        AddParam(upsertCmd, "@max_expires", long.MaxValue);
                        upsertCmd.ExecuteNonQuery();
                    }

                    return ValueTask.FromResult((baseToken + 1, blockEnd));
                },
                ct).ConfigureAwait(false);

            lock (_leaseTokenLock)
            {
                _leaseToken = reservedFirstToken;
                _leaseTokenBlockEnd = newBlockEnd;
            }

            return reservedFirstToken;
        }
        finally
        {
            _leaseTokenReserveGate.Release();
        }
    }

    private static long ComputeTimeFloor(long nowMs) =>
        nowMs > 0 && nowMs <= MaxShiftableTimeMs ? nowMs << LeaseTokenTimeShift : 0L;

    private void RegisterTopic(IWriteUnit unit, TopicKey topic)
    {
        unit.RegisterPostCommitTopic(topic);
        if (_writeExecutor is SqliteWriterActor)
            return;

        if (unit.PostCommitCommitSeq == 0)
            unit.PostCommitCommitSeq = SqliteCommitSequence.Allocate(_commitNotifier);
        else
            SqliteCommitSequence.Observe(_commitNotifier, unit.PostCommitCommitSeq);
    }

    private void PublishTopics(ReadOnlySpan<TopicKey> topics) =>
        _commitNotifier.Publish(topics, SqliteCommitSequence.Allocate(_commitNotifier));

    private long NowMs() => _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

    private static long ToPositiveMilliseconds(TimeSpan span) =>
        Math.Max(1L, (long)Math.Ceiling(span.TotalMilliseconds));

    private static void ValidateQueueName(QueueName queue)
    {
        if (string.IsNullOrEmpty(queue.Value))
        {
            throw new ArgumentException("QueueName cannot be empty.", nameof(queue));
        }
    }

    private static void ValidateEnqueueRequest(EnqueueRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.PayloadJson);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(request.MaxAttempts);
    }

    private static string FormatFailure(QueueFailure failure)
    {
        string reason = string.IsNullOrWhiteSpace(failure.Reason) ? "unknown_failure" : failure.Reason;
        if (!string.IsNullOrWhiteSpace(failure.Code) && !string.IsNullOrWhiteSpace(failure.Detail))
        {
            return $"{failure.Code}: {reason} ({failure.Detail})";
        }

        if (!string.IsNullOrWhiteSpace(failure.Code))
        {
            return $"{failure.Code}: {reason}";
        }

        if (!string.IsNullOrWhiteSpace(failure.Detail))
        {
            return $"{reason} ({failure.Detail})";
        }

        return reason;
    }

    private static DbParameter AddParam(DbCommand cmd, string name, object value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value;
        cmd.Parameters.Add(param);
        return param;
    }

    private static byte[] ReadBlob(DbDataReader reader, int ordinal)
    {
        if (reader.GetValue(ordinal) is byte[] bytes)
        {
            return bytes;
        }

        long length = reader.GetBytes(ordinal, 0, null, 0, 0);
        byte[] buffer = new byte[length];
        reader.GetBytes(ordinal, 0, buffer, 0, buffer.Length);
        return buffer;
    }

    private static void ComputePayloadDigest(string payloadJson, Span<byte> destination)
    {
        ReadOnlySpan<char> chars = payloadJson.AsSpan();

        if (chars.Length <= PayloadUtf8SinglePassMaxChars)
        {
            Span<byte> utf8Buffer = stackalloc byte[PayloadUtf8StackAllocThreshold];
            int bytesWritten = Utf8.GetBytes(chars, utf8Buffer);
            bool hashed = SHA256.TryHashData(utf8Buffer[..bytesWritten], destination, out _);
            Debug.Assert(hashed);
            return;
        }

        int byteCount = Utf8.GetByteCount(chars);
        if (byteCount <= PayloadUtf8StackAllocThreshold)
        {
            Span<byte> utf8Buffer = stackalloc byte[PayloadUtf8StackAllocThreshold];
            int bytesWritten = Utf8.GetBytes(chars, utf8Buffer);
            bool hashed = SHA256.TryHashData(utf8Buffer[..bytesWritten], destination, out _);
            Debug.Assert(hashed);
            return;
        }

        byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
        try
        {
            int bytesWritten = Utf8.GetBytes(chars, rented);
            bool hashed = SHA256.TryHashData(rented.AsSpan(0, bytesWritten), destination, out _);
            Debug.Assert(hashed);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    private static Sha256Digest DigestFromBytes(ReadOnlySpan<byte> bytes) =>
        new(Convert.ToHexStringLower(bytes));

    internal static string LaneToDb(QueueLane lane) => lane switch
    {
        QueueLane.Control => "control",
        QueueLane.Turns => "turns",
        QueueLane.Titles => "titles",
        QueueLane.Housekeeping => "housekeeping",
        QueueLane.Default => "default",
        _ => throw new ArgumentOutOfRangeException(nameof(lane), lane, "Unknown QueueLane value.")
    };

    internal static QueueLane LaneFromDb(string value) => value switch
    {
        "control" => QueueLane.Control,
        "turns" => QueueLane.Turns,
        "titles" => QueueLane.Titles,
        "housekeeping" => QueueLane.Housekeeping,
        "default" => QueueLane.Default,
        _ => throw new InvalidOperationException($"Unknown queue lane value '{value}'.")
    };

    internal static QueueStatus StatusFromDb(string value) => value switch
    {
        "ready" => QueueStatus.Ready,
        "leased" => QueueStatus.Leased,
        "done" => QueueStatus.Completed,
        "dead" => QueueStatus.Dead,
        "cancelled" => QueueStatus.Cancelled,
        _ => throw new InvalidOperationException($"Unknown queue status value '{value}'.")
    };

    private static async ValueTask ObserveTaskAsync(Task task)
    {
        try
        {
            await task.ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Expected for losing waiter.
        }
        catch
        {
            // Swallow secondary faults on losing waiter to avoid UnobservedTaskException.
        }
    }
}

internal static class QueueValueTaskExtensions
{
    public static async ValueTask AsValueTaskVoid<T>(this ValueTask<T> task)
    {
        _ = await task.ConfigureAwait(false);
    }
}
