using System.Data.Common;
using System.Globalization;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed partial class SqliteQueueEngine
{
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
            _deadlineScheduler.ScheduleCoalescedLeaseCheck(leaseMs);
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
            _deadlineScheduler.ScheduleCoalescedLeaseCheck(leaseMs);
        }

        return recovery.Recovered;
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
                    PayloadDigest: ReadDigest(reader, 0),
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
            _deadlineScheduler.ScheduleCoalescedLeaseCheck(futureLeaseMs);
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
        string orderingKey) =>
        ExecuteCached(
            cache,
            cache.RentSelectEligibleGroupHead(connection, transaction),
            static (c, cmd) => c.ReturnSelectEligibleGroupHead(cmd),
            (Queue: queue, OrderingKey: orderingKey),
            static (cached, state) =>
            {
                cached.Bind(state.Queue.Value, state.OrderingKey);

                using var reader = cached.Command.ExecuteReader();
                if (!reader.Read())
                {
                    return (EligibleGroupHead?)null;
                }

                return new EligibleGroupHead(
                    Id: reader.GetInt64(0),
                    Seq: reader.GetInt64(1),
                    Lane: LaneFromDb(reader.GetString(2)),
                    Status: reader.GetString(3),
                    VisibleAtMs: reader.GetInt64(4));
            });

    private ValueTask<EligibleGroupHead?> QueryEligibleGroupHeadAsync(
        DbConnection connection,
        DbTransaction transaction,
        QueueName queue,
        string orderingKey,
        CancellationToken ct)
    {
        var cache = GetCommandCache(connection);
        return ExecuteCachedAsync(
            cache,
            cache.RentSelectEligibleGroupHead(connection, transaction),
            static (c, cmd) => c.ReturnSelectEligibleGroupHead(cmd),
            (Queue: queue, OrderingKey: orderingKey),
            static async (cached, state, token) =>
            {
                cached.Bind(state.Queue.Value, state.OrderingKey);

                await using var reader = await cached.Command.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return (EligibleGroupHead?)null;
                }

                return new EligibleGroupHead(
                    Id: reader.GetInt64(0),
                    Seq: reader.GetInt64(1),
                    Lane: LaneFromDb(reader.GetString(2)),
                    Status: reader.GetString(3),
                    VisibleAtMs: reader.GetInt64(4));
            },
            ct);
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

    private static DeadLetterItem ReadDeadLetterItem(DbDataReader reader) => new(
        Id: reader.GetInt64(0),
        Seq: reader.GetInt64(1),
        Queue: new QueueName(reader.GetString(2)),
        Lane: LaneFromDb(reader.GetString(3)),
        PayloadJson: reader.GetString(4),
        PayloadDigest: ReadDigest(reader, 5),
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
}
