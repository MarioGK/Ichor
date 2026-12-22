using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed partial class SqliteQueueEngine
{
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
        var cache = GetCommandCache(unit.Connection);
        var ackedRow = ExecuteCached(
            cache,
            cache.RentAck(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnAck(cmd),
            (NowMs: nowMs, Id: lease.Id, LeaseToken: lease.LeaseToken),
            static (cached, state) =>
            {
                cached.Bind(state.NowMs, state.Id, state.LeaseToken);

                using var reader = cached.Command.ExecuteReader();
                if (!reader.Read())
                {
                    return ((QueueName Queue, string? OrderingKey)?)null;
                }

                return (new QueueName(reader.GetString(1)), reader.IsDBNull(2) ? null : reader.GetString(2));
            });

        if (ackedRow is not { } row)
        {
            return (false, null);
        }

        (long DeadlineMs, TopicKey Topic)? deadline = null;
        if (row.OrderingKey is not null)
        {
            var head = QueryEligibleGroupHeadSync(cache, unit.Connection, unit.Transaction, row.Queue, row.OrderingKey);
            deadline = HandleEligibleGroupHead(unit, row.Queue, head, nowMs);
        }

        return (true, deadline);
    }

    private async ValueTask<(bool Acked, (long DeadlineMs, TopicKey Topic)? FutureDeadline)> AckCoreAsync(
        IWriteUnit unit,
        QueueLease lease,
        CancellationToken ct)
    {
        long nowMs = NowMs();
        var cache = GetCommandCache(unit.Connection);
        var ackedRow = await ExecuteCachedAsync(
            cache,
            cache.RentAck(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnAck(cmd),
            (NowMs: nowMs, Id: lease.Id, LeaseToken: lease.LeaseToken),
            static async (cached, state, token) =>
            {
                cached.Bind(state.NowMs, state.Id, state.LeaseToken);

                await using var reader = await cached.Command.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return ((QueueName Queue, string? OrderingKey)?)null;
                }

                return (new QueueName(reader.GetString(1)), reader.IsDBNull(2) ? null : reader.GetString(2));
            },
            ct).ConfigureAwait(false);

        if (ackedRow is not { } row)
        {
            return (false, null);
        }

        (long DeadlineMs, TopicKey Topic)? deadline = null;
        if (row.OrderingKey is not null)
        {
            var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, row.Queue, row.OrderingKey, ct)
                .ConfigureAwait(false);
            deadline = HandleEligibleGroupHead(unit, row.Queue, head, nowMs);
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
        var cache = GetCommandCache(unit.Connection);

        var nackedRow = ExecuteCached(
            cache,
            cache.RentNack(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnNack(cmd),
            (Permanent: permanent, VisibleAtMs: visibleAtMs, FormattedError: formattedError, NowMs: nowMs, Id: lease.Id, LeaseToken: lease.LeaseToken),
            static (cached, state) =>
            {
                cached.Bind(state.Permanent, state.VisibleAtMs, state.FormattedError, state.NowMs, state.Id, state.LeaseToken);

                using var reader = cached.Command.ExecuteReader();
                if (!reader.Read())
                {
                    return ((string NewStatus, QueueName Queue, QueueLane Lane, string? OrderingKey)?)null;
                }

                return (
                    reader.GetString(1),
                    new QueueName(reader.GetString(2)),
                    LaneFromDb(reader.GetString(3)),
                    reader.IsDBNull(4) ? null : reader.GetString(4));
            });

        if (nackedRow is not { } row)
        {
            return (NackOutcome.LeaseLost, null);
        }

        bool deadLettered = string.Equals(row.NewStatus, "dead", StringComparison.Ordinal);
        NackOutcome nackOutcome = deadLettered ? NackOutcome.DeadLettered : NackOutcome.Requeued;

        if (row.OrderingKey is not null)
        {
            var head = QueryEligibleGroupHeadSync(cache, unit.Connection, unit.Transaction, row.Queue, row.OrderingKey);
            var headDeadline = HandleEligibleGroupHead(unit, row.Queue, head, nowMs);
            return (nackOutcome, headDeadline);
        }

        return FinalizeUnorderedNack(unit, row.Queue, row.Lane, deadLettered, visibleAtMs, nowMs);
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
        var cache = GetCommandCache(unit.Connection);

        var nackedRow = await ExecuteCachedAsync(
            cache,
            cache.RentNack(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnNack(cmd),
            (Permanent: permanent, VisibleAtMs: visibleAtMs, FormattedError: formattedError, NowMs: nowMs, Id: lease.Id, LeaseToken: lease.LeaseToken),
            static async (cached, state, token) =>
            {
                cached.Bind(state.Permanent, state.VisibleAtMs, state.FormattedError, state.NowMs, state.Id, state.LeaseToken);

                await using var reader = await cached.Command.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return ((string NewStatus, QueueName Queue, QueueLane Lane, string? OrderingKey)?)null;
                }

                return (
                    reader.GetString(1),
                    new QueueName(reader.GetString(2)),
                    LaneFromDb(reader.GetString(3)),
                    reader.IsDBNull(4) ? null : reader.GetString(4));
            },
            ct).ConfigureAwait(false);

        if (nackedRow is not { } row)
        {
            return (NackOutcome.LeaseLost, null);
        }

        bool deadLettered = string.Equals(row.NewStatus, "dead", StringComparison.Ordinal);
        NackOutcome nackOutcome = deadLettered ? NackOutcome.DeadLettered : NackOutcome.Requeued;

        if (row.OrderingKey is not null)
        {
            var head = await QueryEligibleGroupHeadAsync(unit.Connection, unit.Transaction, row.Queue, row.OrderingKey, ct)
                .ConfigureAwait(false);
            var headDeadline = HandleEligibleGroupHead(unit, row.Queue, head, nowMs);
            return (nackOutcome, headDeadline);
        }

        return FinalizeUnorderedNack(unit, row.Queue, row.Lane, deadLettered, visibleAtMs, nowMs);
    }

    private (NackOutcome Outcome, (long DeadlineMs, TopicKey Topic)? FutureDeadline) FinalizeUnorderedNack(
        IWriteUnit unit,
        QueueName queue,
        QueueLane lane,
        bool deadLettered,
        long visibleAtMs,
        long nowMs)
    {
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
            _deadlineScheduler.ScheduleCoalescedLeaseCheck(leaseExpiresMs);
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

        bool ok = ExecuteCached(
            cache,
            cache.RentExtend(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnExtend(cmd),
            (ExpiresMs: expiresMs, NowMs: nowMs, Id: lease.Id, LeaseToken: lease.LeaseToken),
            static (cached, state) =>
            {
                cached.Bind(state.ExpiresMs, state.NowMs, state.Id, state.LeaseToken);
                using var reader = cached.Command.ExecuteReader();
                return reader.Read() && !reader.IsDBNull(0);
            });

        return (ok, expiresMs);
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

        bool ok = await ExecuteCachedAsync(
            cache,
            cache.RentExtend(unit.Connection, unit.Transaction),
            static (c, cmd) => c.ReturnExtend(cmd),
            (ExpiresMs: expiresMs, NowMs: nowMs, Id: lease.Id, LeaseToken: lease.LeaseToken),
            static async (cached, state, token) =>
            {
                cached.Bind(state.ExpiresMs, state.NowMs, state.Id, state.LeaseToken);
                await using var reader = await cached.Command.ExecuteReaderAsync(token).ConfigureAwait(false);
                return await reader.ReadAsync(token).ConfigureAwait(false) && !reader.IsDBNull(0);
            },
            ct).ConfigureAwait(false);

        return (ok, expiresMs);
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
}
