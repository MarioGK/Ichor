using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Stream;

public sealed partial class SqliteEventStream
{
    public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
        StreamSubscription subscription,
        long afterSeq,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(subscription);
        ArgumentOutOfRangeException.ThrowIfNegative(afterSeq);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(subscription.MaxBatchSize);

        if (Volatile.Read(ref _metaInitialized) == 0)
        {
            await EnsureRetentionFloorLoadedAsync(ct).ConfigureAwait(false);
        }

        int batchLimit = Math.Min(subscription.MaxBatchSize, _options.ReplayBatchLimit);
        long cursor = afterSeq;
        long notifyCursor = 0;

        if (subscription.Topics.IsEmpty)
        {
            long initialFloor = RetentionFloor;
            if (subscription.IncludeRetentionFloorReset && initialFloor > 0 && cursor < initialFloor)
            {
                yield return new StreamBatch(
                    Entries: Array.Empty<StreamEntry>(),
                    NextSeq: initialFloor,
                    BehindRetentionFloor: true,
                    RetentionFloor: initialFloor);
            }

            yield break;
        }

        while (!ct.IsCancellationRequested)
        {
            long floor = RetentionFloor;
            if (subscription.IncludeRetentionFloorReset && floor > 0 && cursor < floor)
            {
                cursor = floor;
                yield return new StreamBatch(
                    Entries: Array.Empty<StreamEntry>(),
                    NextSeq: floor,
                    BehindRetentionFloor: true,
                    RetentionFloor: floor);
                continue;
            }

            if (_ring.TryRead(
                afterSeq: cursor,
                workspaceId: subscription.WorkspaceId,
                topics: subscription.Topics,
                maxCount: batchLimit,
                out var ringEntries,
                out long ringScannedToSeq,
                out bool ringHasMore))
            {
                Interlocked.Increment(ref _ringHits);
                if (ringEntries.Count > 0)
                {
                    cursor = ringEntries[^1].Seq;
                    yield return new StreamBatch(
                        Entries: ringEntries,
                        NextSeq: cursor,
                        BehindRetentionFloor: false,
                        RetentionFloor: RetentionFloor);

                    if (ringScannedToSeq > cursor)
                    {
                        cursor = ringScannedToSeq;
                    }

                    if (ringHasMore)
                    {
                        continue;
                    }
                }
                else
                {
                    if (ringScannedToSeq > cursor)
                    {
                        cursor = ringScannedToSeq;
                    }

                    if (ringHasMore)
                    {
                        continue;
                    }
                }
            }
            else
            {
                Interlocked.Increment(ref _sqliteReplayReads);
                var (dbEntries, scannedToSeq, hasMore) = await QuerySqliteReplayAsync(
                    subscription.WorkspaceId,
                    subscription.Topics,
                    afterSeq: cursor,
                    maxBatchSize: batchLimit,
                    ct).ConfigureAwait(false);

                if (dbEntries.Count > 0)
                {
                    cursor = dbEntries[^1].Seq;
                    yield return new StreamBatch(
                        Entries: dbEntries,
                        NextSeq: cursor,
                        BehindRetentionFloor: false,
                        RetentionFloor: RetentionFloor);

                    if (hasMore)
                    {
                        continue;
                    }
                }
                else if (hasMore)
                {
                    if (scannedToSeq > cursor)
                    {
                        cursor = scannedToSeq;
                    }

                    continue;
                }

                if (scannedToSeq > cursor)
                {
                    cursor = scannedToSeq;
                }
            }

            long notifiedSeq = await _commitNotifier.WaitAsync(subscription.Topics, notifyCursor, ct).ConfigureAwait(false);
            if (notifiedSeq > notifyCursor)
            {
                notifyCursor = notifiedSeq;
            }
        }
    }

    /// <summary>
    /// Builds an indexed SQLite replay query for <paramref name="topics"/> using bound topic parameters
    /// (<c>topic IN (@t0, @t1, ...)</c>) instead of <c>json_each</c>, ensuring <c>EXPLAIN QUERY PLAN</c>
    /// uses <c>SEARCH stream_events USING INDEX ix_stream_ws_seq</c> with no table scans or temp sorts.
    /// </summary>
    public static string BuildReplaySql(
        TopicSet topics,
        int maxBoundTopics,
        out IReadOnlyList<TopicKey> boundTopics,
        out bool requiresClientTopicFilter)
    {
        ArgumentNullException.ThrowIfNull(topics);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxBoundTopics);

        if (topics.MatchAll)
        {
            boundTopics = [];
            requiresClientTopicFilter = false;
            return StreamSqlStatements.ReplayAll;
        }

        if (topics.IsEmpty || topics.Count > maxBoundTopics)
        {
            boundTopics = [];
            requiresClientTopicFilter = true;
            return StreamSqlStatements.ReplayAll;
        }

        bool hasWildcard = false;
        var exactList = new List<TopicKey>(topics.Count);
        foreach (var topic in topics)
        {
            if (topic.Value.Contains('*', StringComparison.Ordinal))
            {
                hasWildcard = true;
                break;
            }

            exactList.Add(topic);
        }

        if (hasWildcard || exactList.Count == 0 || exactList.Count > maxBoundTopics)
        {
            boundTopics = [];
            requiresClientTopicFilter = true;
            return StreamSqlStatements.ReplayAll;
        }

        boundTopics = exactList;
        requiresClientTopicFilter = false;

        return GetOrBuildBoundTopicReplaySql(exactList.Count);
    }

    private static string GetOrBuildBoundTopicReplaySql(int topicCount)
    {
        if (topicCount < CachedBoundTopicReplaySql.Length)
        {
            string? cached = Volatile.Read(ref CachedBoundTopicReplaySql[topicCount]);
            if (cached is not null)
            {
                return cached;
            }
        }

        var sql = new StringBuilder(
            """
            SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
            FROM stream_events
            WHERE workspace_id = @ws AND stream_seq > @after AND topic IN (
            """);

        for (int i = 0; i < topicCount; i++)
        {
            if (i > 0)
            {
                sql.Append(", ");
            }

            if (i < BoundTopicParamNames.Length)
            {
                sql.Append(BoundTopicParamNames[i]);
            }
            else
            {
                sql.Append("@t");
                sql.Append(i.ToString(CultureInfo.InvariantCulture));
            }
        }

        sql.Append(
            """
            )
            ORDER BY stream_seq
            LIMIT @limit;
            """);

        string built = sql.ToString();
        if (topicCount < CachedBoundTopicReplaySql.Length)
        {
            Volatile.Write(ref CachedBoundTopicReplaySql[topicCount], built);
        }

        return built;
    }

    private static string[] CreateBoundTopicParamNames(int count)
    {
        var names = new string[count];
        for (int i = 0; i < count; i++)
        {
            names[i] = "@t" + i.ToString(CultureInfo.InvariantCulture);
        }

        return names;
    }

    private async ValueTask<(List<StreamEntry> Entries, long ScannedToSeq, bool HasMore)> QuerySqliteReplayAsync(
        WorkspaceId workspaceId,
        TopicSet topics,
        long afterSeq,
        int maxBatchSize,
        CancellationToken ct)
    {
        string sql = BuildReplaySql(topics, _options.MaxBoundTopicParameters, out var boundTopics, out bool requiresClientTopicFilter);
        int sqlLimit = requiresClientTopicFilter ? _options.ReplayBatchLimit : maxBatchSize;

        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        AddParameter(cmd, "@ws", workspaceId.Value);
        AddParameter(cmd, "@after", afterSeq);
        AddParameter(cmd, "@limit", sqlLimit);

        for (int i = 0; i < boundTopics.Count; i++)
        {
            string paramName = i < BoundTopicParamNames.Length
                ? BoundTopicParamNames[i]
                : "@t" + i.ToString(CultureInfo.InvariantCulture);
            AddParameter(cmd, paramName, boundTopics[i].Value);
        }

        var entries = new List<StreamEntry>(Math.Min(maxBatchSize, 256));
        long scannedToSeq = afterSeq;
        int rawRows = 0;

        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            rawRows++;
            var entry = ReadStreamEntry(reader);
            scannedToSeq = entry.Seq;

            if (!requiresClientTopicFilter || topics.Matches(entry.Topic))
            {
                entries.Add(entry);
                if (requiresClientTopicFilter && entries.Count == maxBatchSize)
                {
                    return (entries, scannedToSeq, true);
                }
            }
        }

        bool hasMore = rawRows >= sqlLimit;
        return (entries, scannedToSeq, hasMore);
    }

    private async ValueTask EnsureRetentionFloorLoadedAsync(CancellationToken ct)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);
        long floor = await ReadRetentionFloorAsync(connection, ct).ConfigureAwait(false);
        Volatile.Write(ref _retentionFloor, floor);
        Volatile.Write(ref _metaInitialized, 1);
    }
}
