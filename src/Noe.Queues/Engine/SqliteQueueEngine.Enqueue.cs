using System.Globalization;
using System.Security.Cryptography;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed partial class SqliteQueueEngine
{
    public async ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct)
    {
        ValidateQueueName(queue);
        ValidateEnqueueRequest(request);

        var (result, futureDeadline) = await _writeExecutor.ExecuteAsync(
            (unit, _) => ValueTask.FromResult(EnqueueCore(unit, queue, request, throwOnConflict: false)),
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
            (unit, _) =>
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

        var insertedRow = ExecuteCachedSpan(
            cache,
            cache.RentEnqueue(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnEnqueue(cmd),
            (Seq: seq, Queue: queue, LaneDb: laneDb, Request: request, VisibleAtMs: visibleAtMs, NowMs: nowMs),
            digestBytes,
            static (cachedEnqueue, state, digestSpan) =>
            {
                cachedEnqueue.Bind(
                    seq: state.Seq,
                    queueName: state.Queue.Value,
                    laneDb: state.LaneDb,
                    priority: state.Request.Priority,
                    orderingKey: state.Request.OrderingKey,
                    idempotencyKey: state.Request.IdempotencyKey,
                    payloadJson: state.Request.PayloadJson,
                    digestBytes: digestSpan,
                    visibleAtMs: state.VisibleAtMs,
                    maxAttempts: state.Request.MaxAttempts,
                    authorityTerm: state.Request.AuthorityTerm.Value,
                    actorUserId: state.Request.ActorUserId is { } actor ? actor.Value : null,
                    runAs: state.Request.RunAs,
                    correlationId: state.Request.CorrelationId,
                    nowMs: state.NowMs);

                using var reader = cachedEnqueue.Command.ExecuteReader();
                return reader.Read()
                    ? ((long Id, long Seq)?)(reader.GetInt64(0), reader.GetInt64(1))
                    : null;
            });

        if (insertedRow is { } inserted)
        {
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
                ItemId: inserted.Id,
                Seq: inserted.Seq,
                Queue: queue,
                Lane: request.Lane,
                PayloadDigest: digest,
                Status: EnqueueStatus.Enqueued);

            return (enqueued, futureDeadline);
        }

        // Conflict on (queue_name, idempotency_key): read existing row via ux_queue_idem.
        if (request.IdempotencyKey is null)
        {
            throw new InvalidOperationException("Queue insert returned no row without an idempotency key.");
        }

        var conflict = ExecuteCachedSpan(
            cache,
            cache.RentLookupByIdempotencyKey(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnLookupByIdempotencyKey(cmd),
            (Queue: queue, IdempotencyKey: request.IdempotencyKey),
            digestBytes,
            static (cachedLookup, state, expectedDigestSpan) =>
            {
                cachedLookup.Bind(state.Queue.Value, state.IdempotencyKey);

                using var lookupReader = cachedLookup.Command.ExecuteReader();
                if (!lookupReader.Read())
                {
                    throw new InvalidOperationException(
                        $"Idempotency conflict detected on queue '{state.Queue.Value}' for key '{state.IdempotencyKey}', but existing row was not found.");
                }

                long existingId = lookupReader.GetInt64(0);
                long existingSeq = lookupReader.GetInt64(1);
                QueueLane existingLane = LaneFromDb(lookupReader.GetString(2));

                Span<byte> existingDigestBuf = stackalloc byte[SHA256.HashSizeInBytes];
                if (TryReadDigest32(lookupReader, 3, existingDigestBuf))
                {
                    return (
                        Id: existingId,
                        Seq: existingSeq,
                        Lane: existingLane,
                        Digest: DigestFromBytes(existingDigestBuf),
                        Matches: existingDigestBuf.SequenceEqual(expectedDigestSpan));
                }

                byte[] fallbackBytes = ReadBlob(lookupReader, 3);
                return (
                    Id: existingId,
                    Seq: existingSeq,
                    Lane: existingLane,
                    Digest: DigestFromBytes(fallbackBytes),
                    Matches: fallbackBytes.AsSpan().SequenceEqual(expectedDigestSpan));
            });

        if (conflict.Matches)
        {
            return (new EnqueueResult(
                ItemId: conflict.Id,
                Seq: conflict.Seq,
                Queue: queue,
                Lane: conflict.Lane,
                PayloadDigest: conflict.Digest,
                Status: EnqueueStatus.Deduplicated), null);
        }

        if (throwOnConflict)
        {
            throw new QueueIdempotencyConflictException(queue, request.IdempotencyKey, conflict.Digest, digest);
        }

        return (new EnqueueResult(
            ItemId: conflict.Id,
            Seq: conflict.Seq,
            Queue: queue,
            Lane: conflict.Lane,
            PayloadDigest: conflict.Digest,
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
        var found = ExecuteCachedSpan(
            cache,
            cache.RentLookupActiveDedupeReceipt(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnLookupActiveDedupeReceipt(cmd),
            (Queue: queue, IdempotencyKey: request.IdempotencyKey!, NowMs: nowMs),
            digestBytes,
            static (cached, state, expectedDigestSpan) =>
            {
                cached.Bind(state.Queue.Value, state.IdempotencyKey, state.NowMs);

                using var reader = cached.Command.ExecuteReader();
                if (!reader.Read())
                {
                    return ((long ItemId, Sha256Digest Digest, bool Matches)?)null;
                }

                long itemId = 0;
                if (!reader.IsDBNull(2))
                {
                    _ = long.TryParse(reader.GetString(2), NumberStyles.Integer, CultureInfo.InvariantCulture, out itemId);
                }

                Span<byte> receiptDigestBuf = stackalloc byte[SHA256.HashSizeInBytes];
                if (TryReadDigest32(reader, 0, receiptDigestBuf))
                {
                    return (itemId, DigestFromBytes(receiptDigestBuf), receiptDigestBuf.SequenceEqual(expectedDigestSpan));
                }

                byte[] fallbackBytes = ReadBlob(reader, 0);
                return (itemId, DigestFromBytes(fallbackBytes), fallbackBytes.AsSpan().SequenceEqual(expectedDigestSpan));
            });

        if (found is not { } receipt)
        {
            return null;
        }

        if (receipt.Matches)
        {
            return new EnqueueResult(
                ItemId: receipt.ItemId,
                Seq: 0,
                Queue: queue,
                Lane: request.Lane,
                PayloadDigest: receipt.Digest,
                Status: EnqueueStatus.Deduplicated);
        }

        if (throwOnConflict)
        {
            throw new QueueIdempotencyConflictException(queue, request.IdempotencyKey!, receipt.Digest, digest);
        }

        return new EnqueueResult(
            ItemId: receipt.ItemId,
            Seq: 0,
            Queue: queue,
            Lane: request.Lane,
            PayloadDigest: receipt.Digest,
            Status: EnqueueStatus.IdempotencyConflict,
            ErrorMessage: $"Idempotency key '{request.IdempotencyKey}' already recorded in dedupe receipts for queue '{queue.Value}' with a different payload digest.");
    }
}
