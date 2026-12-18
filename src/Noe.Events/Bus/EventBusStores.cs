using System.Collections.Concurrent;
using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Events.Breakers;
using Noe.Events.Coalescing;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Events.Bus;

/// <summary>
/// Persists open coalescing buckets so restarts restore hard <c>MaxFlushAt</c> deadlines
/// via <see cref="DeadlineBoundedCoalescer.RestoreBucket"/> (§16.2, Astra M17).
/// </summary>
public interface ICoalescingBucketStore
{
    ValueTask SaveAsync(PersistedCoalescingBucket bucket, CancellationToken ct = default);

    ValueTask DeleteAsync(string subscriptionId, CoalescingBucketKey key, CancellationToken ct = default);

    /// <summary>
    /// Marks a persisted bucket flushed/deleted by its exact storage key (supporting generation-scoped keys).
    /// </summary>
    ValueTask DeleteByKeyAsync(
        string bucketKeyString,
        string subscriptionId,
        CoalescingBucketKey key,
        CancellationToken ct = default) =>
        DeleteAsync(subscriptionId, key, ct);

    ValueTask<PersistedCoalescingBucket?> GetAsync(string subscriptionId, CoalescingBucketKey key, CancellationToken ct = default);

    ValueTask<IReadOnlyList<PersistedCoalescingBucket>> ListOpenAsync(CancellationToken ct = default);
}

/// <summary>
/// Records every 3-way routing decision made by <see cref="EventRouter"/> for the Events debugger (U08).
/// </summary>
public interface IRoutingDecisionStore
{
    ValueTask RecordAsync(RoutingDecisionRecord record, CancellationToken ct = default);

    ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetByEventAsync(EventId eventId, CancellationToken ct = default);

    ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetByProjectAsync(ProjectId projectId, int limit = 100, CancellationToken ct = default);

    ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetAllAsync(CancellationToken ct = default);
}

/// <summary>
/// Passive Project Bot context buffer for <see cref="EventRouting.Context"/> events (§16.2).
/// Appending items never triggers a handler run or wakes a sleeping turn.
/// </summary>
public interface IBotContextBuffer
{
    ValueTask AppendAsync(BotContextItem item, CancellationToken ct = default);

    ValueTask<IReadOnlyList<BotContextItem>> GetAsync(ProjectId projectId, CancellationToken ct = default);

    ValueTask<IReadOnlyList<BotContextItem>> DrainAsync(ProjectId projectId, CancellationToken ct = default);
}

/// <summary>
/// Default thread-safe in-memory <see cref="ICoalescingBucketStore"/>.
/// </summary>
public sealed class InMemoryCoalescingBucketStore : ICoalescingBucketStore
{
    private readonly ConcurrentDictionary<string, PersistedCoalescingBucket> _buckets = new(StringComparer.Ordinal);

    public ValueTask SaveAsync(PersistedCoalescingBucket bucket, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(bucket);
        var key = !string.IsNullOrWhiteSpace(bucket.BucketKeyString)
            ? bucket.BucketKeyString
            : EventFilterAdapter.FormatBucketKey(bucket.SubscriptionId, bucket.Snapshot.Key);
        _buckets[key] = bucket;
        return ValueTask.CompletedTask;
    }

    public ValueTask DeleteAsync(string subscriptionId, CoalescingBucketKey key, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(subscriptionId);
        var storageKey = EventFilterAdapter.FormatBucketKey(subscriptionId, key);
        _buckets.TryRemove(storageKey, out _);
        return ValueTask.CompletedTask;
    }

    public ValueTask DeleteByKeyAsync(
        string bucketKeyString,
        string subscriptionId,
        CoalescingBucketKey key,
        CancellationToken ct = default)
    {
        if (!string.IsNullOrWhiteSpace(bucketKeyString) && _buckets.TryRemove(bucketKeyString, out _))
        {
            return ValueTask.CompletedTask;
        }

        return DeleteAsync(subscriptionId, key, ct);
    }

    public ValueTask<PersistedCoalescingBucket?> GetAsync(
        string subscriptionId,
        CoalescingBucketKey key,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(subscriptionId);
        var storageKey = EventFilterAdapter.FormatBucketKey(subscriptionId, key);
        return ValueTask.FromResult(_buckets.TryGetValue(storageKey, out var found) ? found : null);
    }

    public ValueTask<IReadOnlyList<PersistedCoalescingBucket>> ListOpenAsync(CancellationToken ct = default)
    {
        var items = _buckets.Values
            .OrderBy(static b => b.Snapshot.FirstEventAt)
            .ThenBy(static b => b.BucketKeyString, StringComparer.Ordinal)
            .ToArray();
        return ValueTask.FromResult<IReadOnlyList<PersistedCoalescingBucket>>(items);
    }
}

/// <summary>
/// SQLite-backed <see cref="ICoalescingBucketStore"/> persisting into <c>coalescing_buckets</c> via <see cref="ISqliteWriteExecutor"/>.
/// Preserves <c>first_at_ms</c>, <c>last_at_ms</c>, <c>max_flush_at_ms</c>, and buffered events across restarts.
/// </summary>
public sealed class SqliteCoalescingBucketStore : ICoalescingBucketStore
{
    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly TimeProvider _timeProvider;

    public SqliteCoalescingBucketStore(ISqliteWriteExecutor writeExecutor, TimeProvider? timeProvider = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public ValueTask SaveAsync(PersistedCoalescingBucket bucket, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(bucket);

        var storageKey = !string.IsNullOrWhiteSpace(bucket.BucketKeyString)
            ? bucket.BucketKeyString
            : EventFilterAdapter.FormatBucketKey(bucket.SubscriptionId, bucket.Snapshot.Key);
        var stateText = bucket.State == CoalescingBucketState.Dispatching ? "dispatching" : "open";
        var payloadJson = JsonSerializer.Serialize(
            new SerializedBucketPayload(
                bucket.SubscriptionId,
                bucket.HandlerId.Value,
                bucket.VersionId.Value,
                bucket.Snapshot.NextFlushAt.ToUnixTimeMilliseconds(),
                bucket.Snapshot.ClampedByMaxDeadline,
                bucket.ScheduledFlushIdempotencyKey,
                bucket.Snapshot.Events,
                bucket.Envelopes,
                bucket.Generation),
            NoeJsonConventions.Options);

        return _writeExecutor.ExecuteAsync<bool>(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = """
                    INSERT INTO coalescing_buckets (
                      bucket_key, project_id, pr_number, head_sha, event_family,
                      event_count, event_ids_json, state, first_at_ms, last_at_ms,
                      max_flush_at_ms, flushed_at_ms, flush_reason
                    )
                    VALUES (
                      @bucketKey, @projectId, @prNumber, @headSha, @eventFamily,
                      @eventCount, @eventIdsJson, @state, @firstAtMs, @lastAtMs,
                      @maxFlushAtMs, NULL, NULL
                    )
                    ON CONFLICT (bucket_key) DO UPDATE SET
                      event_count = excluded.event_count,
                      event_ids_json = excluded.event_ids_json,
                      state = excluded.state,
                      first_at_ms = excluded.first_at_ms,
                      last_at_ms = excluded.last_at_ms,
                      max_flush_at_ms = excluded.max_flush_at_ms,
                      flushed_at_ms = NULL,
                      flush_reason = NULL;
                    """;

                AddParameter(cmd, "@bucketKey", storageKey);
                AddParameter(cmd, "@projectId", bucket.Snapshot.Key.ProjectId);
                AddParameter(cmd, "@prNumber", bucket.Snapshot.Key.PrNumber is { } pr ? pr : DBNull.Value);
                AddParameter(cmd, "@headSha", bucket.Snapshot.Key.HeadSha is { } sha ? sha : DBNull.Value);
                AddParameter(cmd, "@eventFamily", bucket.Snapshot.Key.EventFamily);
                AddParameter(cmd, "@eventCount", bucket.Snapshot.Events.Count);
                AddParameter(cmd, "@eventIdsJson", payloadJson);
                AddParameter(cmd, "@state", stateText);
                AddParameter(cmd, "@firstAtMs", bucket.Snapshot.FirstEventAt.ToUnixTimeMilliseconds());
                AddParameter(cmd, "@lastAtMs", bucket.Snapshot.LastEventAt.ToUnixTimeMilliseconds());
                AddParameter(cmd, "@maxFlushAtMs", bucket.Snapshot.MaxFlushAt.ToUnixTimeMilliseconds());

                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                return true;
            },
            ct).AsValueTaskVoid();
    }

    public ValueTask DeleteAsync(string subscriptionId, CoalescingBucketKey key, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(subscriptionId);
        var storageKey = EventFilterAdapter.FormatBucketKey(subscriptionId, key);
        return DeleteByKeyCoreAsync(storageKey, ct);
    }

    public ValueTask DeleteByKeyAsync(
        string bucketKeyString,
        string subscriptionId,
        CoalescingBucketKey key,
        CancellationToken ct = default)
    {
        var storageKey = !string.IsNullOrWhiteSpace(bucketKeyString)
            ? bucketKeyString
            : EventFilterAdapter.FormatBucketKey(subscriptionId, key);
        return DeleteByKeyCoreAsync(storageKey, ct);
    }

    private ValueTask DeleteByKeyCoreAsync(string storageKey, CancellationToken ct)
    {
        var nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

        return _writeExecutor.ExecuteAsync<bool>(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = """
                    UPDATE coalescing_buckets
                    SET state = 'flushed',
                        flushed_at_ms = @nowMs,
                        flush_reason = 'flushed'
                    WHERE bucket_key = @bucketKey;
                    """;
                AddParameter(cmd, "@nowMs", nowMs);
                AddParameter(cmd, "@bucketKey", storageKey);
                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                return true;
            },
            ct).AsValueTaskVoid();
    }

    public ValueTask<PersistedCoalescingBucket?> GetAsync(
        string subscriptionId,
        CoalescingBucketKey key,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(subscriptionId);
        var storageKey = EventFilterAdapter.FormatBucketKey(subscriptionId, key);

        return _writeExecutor.ExecuteAsync<PersistedCoalescingBucket?>(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = """
                    SELECT bucket_key, project_id, pr_number, head_sha, event_family,
                           event_ids_json, state, first_at_ms, last_at_ms, max_flush_at_ms
                    FROM coalescing_buckets
                    WHERE bucket_key = @bucketKey AND state IN ('open', 'dispatching');
                    """;
                AddParameter(cmd, "@bucketKey", storageKey);

                await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    return null;
                }

                return ReadPersistedBucket(reader);
            },
            ct);
    }

    public ValueTask<IReadOnlyList<PersistedCoalescingBucket>> ListOpenAsync(CancellationToken ct = default)
    {
        return _writeExecutor.ExecuteAsync<IReadOnlyList<PersistedCoalescingBucket>>(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = """
                    SELECT bucket_key, project_id, pr_number, head_sha, event_family,
                           event_ids_json, state, first_at_ms, last_at_ms, max_flush_at_ms
                    FROM coalescing_buckets
                    WHERE state IN ('open', 'dispatching')
                    ORDER BY first_at_ms ASC, bucket_key ASC;
                    """;

                var list = new List<PersistedCoalescingBucket>();
                await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    var item = ReadPersistedBucket(reader);
                    if (item is not null)
                    {
                        list.Add(item);
                    }
                }

                return list;
            },
            ct);
    }

    private static PersistedCoalescingBucket? ReadPersistedBucket(DbDataReader reader)
    {
        var bucketKeyStr = reader.GetString(0);
        var projectId = reader.GetString(1);
        int? prNumber = reader.IsDBNull(2) ? null : reader.GetInt32(2);
        string? headSha = reader.IsDBNull(3) ? null : reader.GetString(3);
        var eventFamily = reader.GetString(4);
        var payloadJson = reader.GetString(5);
        var stateStr = reader.GetString(6);
        var firstAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7));
        var lastAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8));
        var maxFlushAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(9));

        var payload = JsonSerializer.Deserialize<SerializedBucketPayload>(payloadJson, NoeJsonConventions.Options);
        if (payload is null || payload.Events.Count == 0)
        {
            return null;
        }

        var bucketKey = new CoalescingBucketKey(projectId, prNumber, headSha, eventFamily);
        var nextFlushAt = DateTimeOffset.FromUnixTimeMilliseconds(payload.NextFlushAtMs);
        var snapshot = new CoalescingBucketSnapshot(
            bucketKey,
            firstAt,
            lastAt,
            nextFlushAt,
            maxFlushAt,
            payload.ClampedByMaxDeadline,
            payload.Events);

        var parsedState = string.Equals(stateStr, "dispatching", StringComparison.OrdinalIgnoreCase)
            ? CoalescingBucketState.Dispatching
            : CoalescingBucketState.Open;

        return new PersistedCoalescingBucket(
            payload.SubscriptionId,
            new HandlerId(payload.HandlerId),
            new HandlerVersionId(payload.VersionId),
            bucketKeyStr,
            snapshot,
            payload.ScheduledFlushIdempotencyKey,
            payload.Envelopes,
            parsedState,
            payload.Generation);
    }

    private static void AddParameter(DbCommand command, string name, object value)
    {
        var param = command.CreateParameter();
        param.ParameterName = name;
        param.Value = value;
        command.Parameters.Add(param);
    }

    private sealed record SerializedBucketPayload(
        string SubscriptionId,
        string HandlerId,
        string VersionId,
        long NextFlushAtMs,
        bool ClampedByMaxDeadline,
        string? ScheduledFlushIdempotencyKey,
        IReadOnlyList<CoalesceableEvent> Events,
        IReadOnlyList<NoeEventEnvelope>? Envelopes = null,
        long Generation = 0);
}

/// <summary>
/// Default bounded in-memory <see cref="IRoutingDecisionStore"/>.
/// </summary>
public sealed class InMemoryRoutingDecisionStore : IRoutingDecisionStore
{
    private readonly int _maxRecords;
    private readonly Lock _sync = new();
    private readonly Queue<RoutingDecisionRecord> _records = new();

    public InMemoryRoutingDecisionStore(int maxRecords = 10_000)
    {
        if (maxRecords < 1)
        {
            throw new ArgumentOutOfRangeException(nameof(maxRecords), maxRecords, "maxRecords must be at least 1.");
        }

        _maxRecords = maxRecords;
    }

    public ValueTask RecordAsync(RoutingDecisionRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);

        lock (_sync)
        {
            while (_records.Count >= _maxRecords)
            {
                _records.Dequeue();
            }

            _records.Enqueue(record);
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetByEventAsync(EventId eventId, CancellationToken ct = default)
    {
        lock (_sync)
        {
            var matches = new List<RoutingDecisionRecord>();
            foreach (var record in _records)
            {
                if (record.EventId == eventId)
                {
                    matches.Add(record);
                }
            }

            return ValueTask.FromResult<IReadOnlyList<RoutingDecisionRecord>>(matches);
        }
    }

    public ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetByProjectAsync(
        ProjectId projectId,
        int limit = 100,
        CancellationToken ct = default)
    {
        if (limit < 1)
        {
            return ValueTask.FromResult<IReadOnlyList<RoutingDecisionRecord>>(Array.Empty<RoutingDecisionRecord>());
        }

        lock (_sync)
        {
            var matches = _records
                .Where(r => r.ProjectId == projectId)
                .TakeLast(limit)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<RoutingDecisionRecord>>(matches);
        }
    }

    public ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetAllAsync(CancellationToken ct = default)
    {
        lock (_sync)
        {
            return ValueTask.FromResult<IReadOnlyList<RoutingDecisionRecord>>(_records.ToArray());
        }
    }
}

/// <summary>
/// SQLite-backed <see cref="IRoutingDecisionStore"/> persisting into <c>routing_decisions</c> via <see cref="ISqliteWriteExecutor"/>.
/// </summary>
public sealed class SqliteRoutingDecisionStore : IRoutingDecisionStore
{
    private readonly ISqliteWriteExecutor _writeExecutor;

    public SqliteRoutingDecisionStore(ISqliteWriteExecutor writeExecutor)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
    }

    public ValueTask RecordAsync(RoutingDecisionRecord record, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(record);

        var matchedHandlersJson = record.HandlerId is not null
            ? JsonSerializer.Serialize(new[] { record.HandlerId }, NoeJsonConventions.Options)
            : "[]";
        var loopSuppressed = record.SkippedReason is SkipReason.SelfFeedback or SkipReason.CausationDepthExceeded;
        var suppressionReason = record.SkippedReason == SkipReason.None
            ? null
            : string.IsNullOrWhiteSpace(record.SkippedDetail)
                ? record.SkippedReason.ToString()
                : $"{record.SkippedReason}: {record.SkippedDetail}";

        return _writeExecutor.ExecuteAsync<bool>(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = """
                    INSERT INTO routing_decisions (
                      decision_id, event_id, event_type, project_id, decision,
                      matched_handlers_json, coalesce_bucket_key, coalesced,
                      loop_suppressed, suppression_reason, causation_depth,
                      origin_effect_id, authority_term, decided_at_ms
                    )
                    VALUES (
                      @decisionId, @eventId, @eventType, @projectId, @decision,
                      @matchedHandlersJson, @coalesceBucketKey, @coalesced,
                      @loopSuppressed, @suppressionReason, @causationDepth,
                      @originEffectId, 0, @decidedAtMs
                    );
                    """;

                AddParameter(cmd, "@decisionId", record.DecisionId);
                AddParameter(cmd, "@eventId", record.EventId.Value);
                AddParameter(cmd, "@eventType", record.EventType);
                AddParameter(cmd, "@projectId", record.ProjectId.Value);
                AddParameter(cmd, "@decision", record.Routing.ToString().ToLowerInvariant());
                AddParameter(cmd, "@matchedHandlersJson", matchedHandlersJson);
                AddParameter(cmd, "@coalesceBucketKey", record.CoalescedBucketKey is { } k ? k : DBNull.Value);
                AddParameter(cmd, "@coalesced", record.Coalesced ? 1 : 0);
                AddParameter(cmd, "@loopSuppressed", loopSuppressed ? 1 : 0);
                AddParameter(cmd, "@suppressionReason", suppressionReason is { } sr ? sr : DBNull.Value);
                AddParameter(cmd, "@causationDepth", record.CausationDepth);
                AddParameter(cmd, "@originEffectId", record.OriginEffectId is { } eff ? eff.Value : DBNull.Value);
                AddParameter(cmd, "@decidedAtMs", record.DecidedAt.ToUnixTimeMilliseconds());

                await cmd.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                return true;
            },
            ct).AsValueTaskVoid();
    }

    public ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetByEventAsync(EventId eventId, CancellationToken ct = default)
    {
        return QueryAsync(
            """
            SELECT decision_id, event_id, event_type, project_id, decision,
                   matched_handlers_json, coalesce_bucket_key, coalesced,
                   suppression_reason, causation_depth, origin_effect_id, decided_at_ms
            FROM routing_decisions
            WHERE event_id = @eventId
            ORDER BY decided_at_ms ASC;
            """,
            ("@eventId", eventId.Value),
            ct);
    }

    public ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetByProjectAsync(
        ProjectId projectId,
        int limit = 100,
        CancellationToken ct = default)
    {
        if (limit < 1)
        {
            return ValueTask.FromResult<IReadOnlyList<RoutingDecisionRecord>>(Array.Empty<RoutingDecisionRecord>());
        }

        return QueryAsync(
            """
            SELECT decision_id, event_id, event_type, project_id, decision,
                   matched_handlers_json, coalesce_bucket_key, coalesced,
                   suppression_reason, causation_depth, origin_effect_id, decided_at_ms
            FROM routing_decisions
            WHERE project_id = @projectId
            ORDER BY decided_at_ms DESC
            LIMIT @limit;
            """,
            ("@projectId", projectId.Value),
            ("@limit", limit),
            ct);
    }

    public ValueTask<IReadOnlyList<RoutingDecisionRecord>> GetAllAsync(CancellationToken ct = default)
    {
        return QueryAsync(
            """
            SELECT decision_id, event_id, event_type, project_id, decision,
                   matched_handlers_json, coalesce_bucket_key, coalesced,
                   suppression_reason, causation_depth, origin_effect_id, decided_at_ms
            FROM routing_decisions
            ORDER BY decided_at_ms ASC;
            """,
            ct);
    }

    private ValueTask<IReadOnlyList<RoutingDecisionRecord>> QueryAsync(
        string sql,
        CancellationToken ct) =>
        QueryCoreAsync(sql, Array.Empty<(string, object)>(), ct);

    private ValueTask<IReadOnlyList<RoutingDecisionRecord>> QueryAsync(
        string sql,
        (string Name, object Value) p1,
        CancellationToken ct) =>
        QueryCoreAsync(sql, [p1], ct);

    private ValueTask<IReadOnlyList<RoutingDecisionRecord>> QueryAsync(
        string sql,
        (string Name, object Value) p1,
        (string Name, object Value) p2,
        CancellationToken ct) =>
        QueryCoreAsync(sql, [p1, p2], ct);

    private ValueTask<IReadOnlyList<RoutingDecisionRecord>> QueryCoreAsync(
        string sql,
        (string Name, object Value)[] parameters,
        CancellationToken ct)
    {
        return _writeExecutor.ExecuteAsync<IReadOnlyList<RoutingDecisionRecord>>(
            async (unit, token) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = sql;
                foreach (var (name, value) in parameters)
                {
                    AddParameter(cmd, name, value);
                }

                var list = new List<RoutingDecisionRecord>();
                await using var reader = await cmd.ExecuteReaderAsync(token).ConfigureAwait(false);
                while (await reader.ReadAsync(token).ConfigureAwait(false))
                {
                    list.Add(ReadDecisionRecord(reader));
                }

                return list;
            },
            ct);
    }

    private static RoutingDecisionRecord ReadDecisionRecord(DbDataReader reader)
    {
        var decisionId = reader.GetString(0);
        var eventId = new EventId(reader.GetString(1));
        var eventType = reader.GetString(2);
        var projectId = new ProjectId(reader.GetString(3));
        var routing = Enum.TryParse<EventRouting>(reader.GetString(4), ignoreCase: true, out var parsedRouting)
            ? parsedRouting
            : EventRouting.Ignore;
        var matchedJson = reader.GetString(5);
        var handlers = JsonSerializer.Deserialize<string[]>(matchedJson, NoeJsonConventions.Options);
        var handlerId = handlers is { Length: > 0 } ? handlers[0] : null;
        string? bucketKey = reader.IsDBNull(6) ? null : reader.GetString(6);
        var coalesced = reader.GetInt64(7) != 0;
        string? suppressionReason = reader.IsDBNull(8) ? null : reader.GetString(8);
        var causationDepth = reader.GetInt32(9);
        EffectId? originEffectId = reader.IsDBNull(10) ? null : new EffectId(reader.GetString(10));
        var decidedAt = DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(11));

        var (skipReason, skipDetail) = ParseSkipReason(suppressionReason);

        return new RoutingDecisionRecord(
            decisionId,
            eventId,
            eventType,
            projectId,
            handlerId,
            HandlerVersionId: null,
            routing,
            skipReason,
            skipDetail,
            bucketKey,
            coalesced,
            RaisesNeedsYou: skipReason == SkipReason.AutoDisabled,
            causationDepth,
            originEffectId,
            decidedAt);
    }

    private static (SkipReason Reason, string? Detail) ParseSkipReason(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
        {
            return (SkipReason.None, null);
        }

        var colon = raw.IndexOf(':', StringComparison.Ordinal);
        var prefix = colon > 0 ? raw[..colon].Trim() : raw.Trim();
        var detail = colon > 0 ? raw[(colon + 1)..].Trim() : null;

        return Enum.TryParse<SkipReason>(prefix, ignoreCase: true, out var parsed)
            ? (parsed, detail)
            : (SkipReason.None, raw);
    }

    private static void AddParameter(DbCommand command, string name, object value)
    {
        var param = command.CreateParameter();
        param.ParameterName = name;
        param.Value = value;
        command.Parameters.Add(param);
    }
}

/// <summary>
/// Default thread-safe in-memory passive <see cref="IBotContextBuffer"/>.
/// </summary>
public sealed class InMemoryBotContextBuffer : IBotContextBuffer
{
    private readonly ConcurrentDictionary<ProjectId, ProjectBuffer> _buffers = new();

    public ValueTask AppendAsync(BotContextItem item, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(item);

        var buffer = _buffers.GetOrAdd(item.ProjectId, static _ => new ProjectBuffer());
        lock (buffer.Sync)
        {
            buffer.Items.Add(item);
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<BotContextItem>> GetAsync(ProjectId projectId, CancellationToken ct = default)
    {
        if (!_buffers.TryGetValue(projectId, out var buffer))
        {
            return ValueTask.FromResult<IReadOnlyList<BotContextItem>>(Array.Empty<BotContextItem>());
        }

        lock (buffer.Sync)
        {
            return ValueTask.FromResult<IReadOnlyList<BotContextItem>>(buffer.Items.ToArray());
        }
    }

    public ValueTask<IReadOnlyList<BotContextItem>> DrainAsync(ProjectId projectId, CancellationToken ct = default)
    {
        if (!_buffers.TryGetValue(projectId, out var buffer))
        {
            return ValueTask.FromResult<IReadOnlyList<BotContextItem>>(Array.Empty<BotContextItem>());
        }

        lock (buffer.Sync)
        {
            if (buffer.Items.Count == 0)
            {
                return ValueTask.FromResult<IReadOnlyList<BotContextItem>>(Array.Empty<BotContextItem>());
            }

            var drained = buffer.Items.ToArray();
            buffer.Items.Clear();
            return ValueTask.FromResult<IReadOnlyList<BotContextItem>>(drained);
        }
    }

    private sealed class ProjectBuffer
    {
        public Lock Sync { get; } = new();
        public List<BotContextItem> Items { get; } = [];
    }
}

internal static class ValueTaskExtensions
{
    public static async ValueTask AsValueTaskVoid<T>(this ValueTask<T> task)
    {
        await task.ConfigureAwait(false);
    }
}
