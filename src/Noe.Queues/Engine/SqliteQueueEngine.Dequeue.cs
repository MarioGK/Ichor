using System.Data.Common;
using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed partial class SqliteQueueEngine
{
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
            _deadlineScheduler.ScheduleCoalescedLeaseCheck(deadlineMs);
        }
        else if (leases.Count == 0)
        {
            // No row was leased with this token; reclaim it if it is still the tail token so
            // empty dequeues do not burn through the reserved lease-token block.
            ReclaimUnusedLeaseToken(leaseToken);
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

        return ExecuteCached(
            cache,
            cache.RentDequeue(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnDequeue(cmd),
            (Queue: queue, Lane: lane, LaneDb: laneDb, Max: max, LeaseOwner: leaseOwner, LeaseToken: leaseToken, NowMs: nowMs, ExpiresMs: expiresMs),
            static (cached, state) =>
            {
                cached.Bind(state.LeaseOwner, state.LeaseToken, state.ExpiresMs, state.NowMs, state.Queue.Value, state.LaneDb, state.Max);

                using var reader = cached.Command.ExecuteReader();
                if (!reader.Read())
                {
                    return ((IReadOnlyList<QueueLease>)Array.Empty<QueueLease>(), (long?)null);
                }

                var leaseExpiresAt = DateTimeOffset.FromUnixTimeMilliseconds(state.ExpiresMs);
                var first = ReadDequeuedRow(reader, state.Queue, state.Lane, state.LeaseOwner, state.LeaseToken, leaseExpiresAt);

                if (!reader.Read())
                {
                    return ((IReadOnlyList<QueueLease>)[first.Lease], (long?)state.ExpiresMs);
                }

                var rows = new List<(int Priority, QueueLease Lease)>(Math.Min(state.Max, 16))
                {
                    first,
                    ReadDequeuedRow(reader, state.Queue, state.Lane, state.LeaseOwner, state.LeaseToken, leaseExpiresAt)
                };

                while (reader.Read())
                {
                    rows.Add(ReadDequeuedRow(reader, state.Queue, state.Lane, state.LeaseOwner, state.LeaseToken, leaseExpiresAt));
                }

                return ((IReadOnlyList<QueueLease>)SortAndExtractLeases(rows), (long?)state.ExpiresMs);
            });
    }

    private ValueTask<(IReadOnlyList<QueueLease> Leases, long? LeaseExpiresMs)> DequeueAsyncFallback(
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

        return ExecuteCachedAsync(
            cache,
            cache.RentDequeue(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnDequeue(cmd),
            (Queue: queue, Lane: lane, LaneDb: laneDb, Max: max, LeaseOwner: leaseOwner, LeaseToken: leaseToken, NowMs: nowMs, ExpiresMs: expiresMs),
            static async (cached, state, token) =>
            {
                cached.Bind(state.LeaseOwner, state.LeaseToken, state.ExpiresMs, state.NowMs, state.Queue.Value, state.LaneDb, state.Max);

                await using var reader = await cached.Command.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return ((IReadOnlyList<QueueLease>)Array.Empty<QueueLease>(), (long?)null);
                }

                var leaseExpiresAt = DateTimeOffset.FromUnixTimeMilliseconds(state.ExpiresMs);
                var first = ReadDequeuedRow(reader, state.Queue, state.Lane, state.LeaseOwner, state.LeaseToken, leaseExpiresAt);

                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return ((IReadOnlyList<QueueLease>)[first.Lease], (long?)state.ExpiresMs);
                }

                var rows = new List<(int Priority, QueueLease Lease)>(Math.Min(state.Max, 16))
                {
                    first,
                    ReadDequeuedRow(reader, state.Queue, state.Lane, state.LeaseOwner, state.LeaseToken, leaseExpiresAt)
                };

                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    rows.Add(ReadDequeuedRow(reader, state.Queue, state.Lane, state.LeaseOwner, state.LeaseToken, leaseExpiresAt));
                }

                return ((IReadOnlyList<QueueLease>)SortAndExtractLeases(rows), (long?)state.ExpiresMs);
            },
            ct);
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
            PayloadDigest: ReadDigest(reader, DequeueOrdPayloadDigest),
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
}
