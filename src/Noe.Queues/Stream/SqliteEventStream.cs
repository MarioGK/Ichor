using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Text;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Queues.Stream;

/// <summary>
/// Real-time stream engine backed by <c>noe-stream.db</c> with a bounded in-memory ring buffer,
/// indexed bound-parameter replay queries, retention floor enforcement, and presence tracking.
/// </summary>
public sealed class SqliteEventStream : IEventStream
{
    private const string InsertStreamEventSql =
        """
        INSERT INTO stream_events (
          topic, workspace_id, project_id, thread_id, kind, payload_json,
          source_db, source_rev, revision, created_at_ms
        ) VALUES (
          @topic, @workspace_id, @project_id, @thread_id, @kind, @payload_json,
          @source_db, @source_rev, @revision, @created_at_ms
        )
        ON CONFLICT(source_db, source_rev) WHERE source_rev IS NOT NULL DO NOTHING
        RETURNING stream_seq;
        """;

    private const string SelectExistingSourceSeqSql =
        """
        SELECT stream_seq
        FROM stream_events
        WHERE source_db = @source_db AND source_rev = @source_rev;
        """;

    private const string SelectRetentionFloorSql =
        "SELECT value FROM stream_meta WHERE key = 'retention_floor';";

    private const string UpsertRetentionFloorSql =
        """
        INSERT INTO stream_meta (key, value)
        VALUES ('retention_floor', @floor)
        ON CONFLICT(key) DO UPDATE SET value = MAX(stream_meta.value, excluded.value)
        RETURNING value;
        """;

    private const string PruneEventsSql =
        """
        DELETE FROM stream_events
        WHERE stream_seq IN (
          SELECT stream_seq
          FROM stream_events
          WHERE stream_seq <= (SELECT COALESCE(MAX(stream_seq), 0) FROM stream_events) - @max_rows
             OR created_at_ms < @cutoff_ms
          ORDER BY stream_seq
          LIMIT @limit
        )
        RETURNING stream_seq;
        """;

    private const string UpsertPresenceSql =
        """
        INSERT INTO presence (
          workspace_id, user_id, conn_id, project_id, thread_id, state, typing_until_ms, last_seen_ms
        ) VALUES (
          @workspace_id, @user_id, @conn_id, @project_id, @thread_id, @state, @typing_until_ms, @last_seen_ms
        )
        ON CONFLICT(workspace_id, user_id, conn_id) DO UPDATE SET
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          state = excluded.state,
          typing_until_ms = excluded.typing_until_ms,
          last_seen_ms = excluded.last_seen_ms;
        """;

    private const string DeletePresenceSql =
        """
        DELETE FROM presence
        WHERE workspace_id = @workspace_id AND user_id = @user_id AND conn_id = @conn_id;
        """;

    private const string PrunePresenceSql =
        "DELETE FROM presence WHERE last_seen_ms < @cutoff_ms;";

    private const string ReplayAllSql =
        """
        SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
        FROM stream_events
        WHERE workspace_id = @ws AND stream_seq > @after
        ORDER BY stream_seq
        LIMIT @limit;
        """;

    private const int CachedReplaySqlMaxTopics = 64;
    private static readonly string?[] CachedBoundTopicReplaySql = new string?[CachedReplaySqlMaxTopics + 1];
    private static readonly string[] BoundTopicParamNames = CreateBoundTopicParamNames(CachedReplaySqlMaxTopics);

    private readonly IStreamWriteExecutor _writeExecutor;
    private readonly ICommitNotifier _commitNotifier;
    private readonly Func<CancellationToken, ValueTask<DbConnection>> _readConnectionFactory;
    private readonly StreamEngineOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly StreamRingBuffer _ring;

    private long _retentionFloor;
    private int _metaInitialized;
    private long _ringHits;
    private long _sqliteReplayReads;

    public SqliteEventStream(
        IStreamWriteExecutor writeExecutor,
        ICommitNotifier commitNotifier,
        Func<CancellationToken, ValueTask<DbConnection>> readConnectionFactory,
        StreamEngineOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
        _commitNotifier = commitNotifier ?? throw new ArgumentNullException(nameof(commitNotifier));
        _readConnectionFactory = readConnectionFactory ?? throw new ArgumentNullException(nameof(readConnectionFactory));
        _options = options ?? new StreamEngineOptions();
        _options.Validate();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _ring = new StreamRingBuffer(_options.InMemoryRingCapacity);
    }

    public SqliteEventStream(
        IStreamWriteExecutor writeExecutor,
        ICommitNotifier commitNotifier,
        string readConnectionString,
        StreamEngineOptions? options = null,
        TimeProvider? timeProvider = null)
        : this(
            writeExecutor,
            commitNotifier,
            CreateConnectionFactory(readConnectionString),
            options,
            timeProvider)
    {
    }

    public long RetentionFloor => Volatile.Read(ref _retentionFloor);

    public long HeadSeq => _ring.HeadSeq;

    public long RingHits => Interlocked.Read(ref _ringHits);

    public long SqliteReplayReads => Interlocked.Read(ref _sqliteReplayReads);

    public int RingCount => _ring.Count;

    /// <summary>
    /// Loads <c>retention_floor</c> from <c>stream_meta</c> and warms the in-memory ring buffer
    /// from the tail of <c>stream_events</c>.
    /// </summary>
    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);

        long floor = await ReadRetentionFloorAsync(connection, ct).ConfigureAwait(false);
        Volatile.Write(ref _retentionFloor, floor);
        Volatile.Write(ref _metaInitialized, 1);

        long dbMaxSeq;
        await using (var maxCmd = connection.CreateCommand())
        {
            maxCmd.CommandText = "SELECT COALESCE(MAX(stream_seq), 0) FROM stream_events;";
            object? scalar = await maxCmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
            dbMaxSeq = scalar is long l ? l : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
        }

        if (_options.InMemoryRingCapacity == 0 || dbMaxSeq == 0)
        {
            _ring.InitializeFromSnapshot([], dbMaxSeq, floor, truncated: false);
            return;
        }

        int fetchLimit = _options.InMemoryRingCapacity + 1;
        var tail = new List<StreamEntry>(Math.Min(fetchLimit, 1024));
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText =
                """
                SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
                FROM (
                  SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
                  FROM stream_events
                  ORDER BY stream_seq DESC
                  LIMIT @limit
                )
                ORDER BY stream_seq ASC;
                """;
            AddParameter(cmd, "@limit", fetchLimit);
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                tail.Add(ReadStreamEntry(reader));
            }
        }

        bool truncated = tail.Count > _options.InMemoryRingCapacity;
        if (truncated)
        {
            tail.RemoveAt(0);
        }

        _ring.InitializeFromSnapshot(tail, dbMaxSeq, floor, truncated);
    }

    public void Append(IStreamWriteUnit unit, StreamAppend append)
    {
        ArgumentNullException.ThrowIfNull(unit);
        ArgumentNullException.ThrowIfNull(append);

        var (_, seq, inserted) = AppendCore(unit, append);
        if (inserted)
        {
            _ring.RecordBypass(seq);
        }
    }

    public async ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(append);
        var (seq, _) = await AppendWithStatusAsync(append, ct).ConfigureAwait(false);
        return seq;
    }

    internal async ValueTask<(long StreamSeq, bool Inserted)> AppendWithStatusAsync(StreamAppend append, CancellationToken ct)
    {
        long? reservedSeq = null;
        try
        {
            var (entry, seq, inserted) = await _writeExecutor.ExecuteAsync((unit, _) =>
            {
                if (reservedSeq.HasValue)
                {
                    _ring.CancelPending(reservedSeq.Value);
                    reservedSeq = null;
                }

                var result = AppendCore(unit, append);
                if (result.Inserted)
                {
                    reservedSeq = result.Seq;
                    _ring.ReservePending(result.Seq);
                }

                return ValueTask.FromResult(result);
            }, ct).ConfigureAwait(false);

            if (inserted && entry is not null)
            {
                _ring.CommitPending(entry);
            }

            return (seq, inserted);
        }
        catch
        {
            if (reservedSeq.HasValue)
            {
                _ring.CancelPending(reservedSeq.Value);
            }

            throw;
        }
    }

    internal async ValueTask<(int InsertedCount, int DeduplicatedCount, long LastStreamSeq)> AppendBatchAsync(
        IReadOnlyList<StreamAppend> appends,
        CancellationToken ct)
    {
        if (appends.Count == 0)
            return (0, 0, 0);

        List<long>? reservedSeqs = null;
        try
        {
            var batchResult = await _writeExecutor.ExecuteAsync((unit, _) =>
            {
                if (reservedSeqs is not null)
                {
                    _ring.CancelPendingBatch(reservedSeqs);
                    reservedSeqs = null;
                }

                var insertedEntries = new List<StreamEntry>(appends.Count);
                var seqs = new List<long>(appends.Count);
                int deduped = 0;
                long lastSeq = 0;

                using var insertCmd = unit.Connection.CreateCommand();
                insertCmd.Transaction = unit.Transaction;
                insertCmd.CommandText = InsertStreamEventSql;

                var pTopic = CreateParameter(insertCmd, "@topic");
                var pWorkspaceId = CreateParameter(insertCmd, "@workspace_id");
                var pProjectId = CreateParameter(insertCmd, "@project_id");
                var pThreadId = CreateParameter(insertCmd, "@thread_id");
                var pKind = CreateParameter(insertCmd, "@kind");
                var pPayloadJson = CreateParameter(insertCmd, "@payload_json");
                var pSourceDb = CreateParameter(insertCmd, "@source_db");
                var pSourceRev = CreateParameter(insertCmd, "@source_rev");
                var pRevision = CreateParameter(insertCmd, "@revision");
                var pCreatedAtMs = CreateParameter(insertCmd, "@created_at_ms");

                insertCmd.Prepare();

                DbCommand? existingCmd = null;
                DbParameter? pExistingSourceDb = null;
                DbParameter? pExistingSourceRev = null;

                try
                {
                    for (int i = 0; i < appends.Count; i++)
                    {
                        var append = appends[i];
                        ValidateAppend(append);

                        DateTimeOffset createdAt = append.CreatedAt == default ? _timeProvider.GetUtcNow() : append.CreatedAt;
                        long createdAtMs = createdAt.ToUnixTimeMilliseconds();

                        pTopic.Value = append.Topic.Value;
                        pWorkspaceId.Value = append.WorkspaceId.Value;
                        pProjectId.Value = (object?)append.ProjectId?.Value ?? DBNull.Value;
                        pThreadId.Value = (object?)append.ThreadId?.Value ?? DBNull.Value;
                        pKind.Value = append.Kind;
                        pPayloadJson.Value = append.PayloadJson;
                        pSourceDb.Value = (object?)append.SourceDb ?? DBNull.Value;
                        pSourceRev.Value = append.SourceRev.HasValue ? append.SourceRev.Value : DBNull.Value;
                        pRevision.Value = append.Revision.HasValue ? append.Revision.Value : DBNull.Value;
                        pCreatedAtMs.Value = createdAtMs;

                        object? scalar = insertCmd.ExecuteScalar();
                        if (scalar is not null && scalar is not DBNull)
                        {
                            long seq = scalar is long l ? l : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
                            unit.RegisterPostCommitTopic(append.Topic);

                            var entry = new StreamEntry(
                                Seq: seq,
                                Topic: append.Topic,
                                WorkspaceId: append.WorkspaceId,
                                Kind: append.Kind,
                                PayloadJson: append.PayloadJson,
                                CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(createdAtMs),
                                ProjectId: append.ProjectId,
                                ThreadId: append.ThreadId,
                                Revision: append.Revision);

                            if (seq > lastSeq)
                            {
                                lastSeq = seq;
                            }

                            insertedEntries.Add(entry);
                            seqs.Add(seq);
                            continue;
                        }

                        // Deduplicated via ON CONFLICT(source_db, source_rev) DO NOTHING.
                        if (append.SourceRev.HasValue && append.SourceDb is not null)
                        {
                            if (existingCmd is null)
                            {
                                existingCmd = unit.Connection.CreateCommand();
                                existingCmd.Transaction = unit.Transaction;
                                existingCmd.CommandText = SelectExistingSourceSeqSql;
                                pExistingSourceDb = CreateParameter(existingCmd, "@source_db");
                                pExistingSourceRev = CreateParameter(existingCmd, "@source_rev");
                                existingCmd.Prepare();
                            }

                            pExistingSourceDb!.Value = append.SourceDb;
                            pExistingSourceRev!.Value = append.SourceRev.Value;
                            object? existing = existingCmd.ExecuteScalar();
                            if (existing is not null && existing is not DBNull)
                            {
                                long existingSeq = existing is long l ? l : Convert.ToInt64(existing, CultureInfo.InvariantCulture);
                                if (existingSeq > lastSeq)
                                {
                                    lastSeq = existingSeq;
                                }
                            }
                        }

                        deduped++;
                    }
                }
                finally
                {
                    existingCmd?.Dispose();
                }

                if (seqs.Count > 0)
                {
                    reservedSeqs = seqs;
                    _ring.ReservePendingBatch(seqs);
                }

                return ValueTask.FromResult((InsertedEntries: insertedEntries, DeduplicatedCount: deduped, LastSeq: lastSeq));
            }, ct).ConfigureAwait(false);

            if (batchResult.InsertedEntries.Count > 0)
            {
                _ring.CommitPendingBatch(batchResult.InsertedEntries);
            }

            return (batchResult.InsertedEntries.Count, batchResult.DeduplicatedCount, batchResult.LastSeq);
        }
        catch
        {
            if (reservedSeqs is not null)
            {
                _ring.CancelPendingBatch(reservedSeqs);
            }

            throw;
        }
    }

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

    public async ValueTask<StreamPruneResult> PruneRetentionAsync(CancellationToken ct = default)
    {
        long cutoffMs = _timeProvider.GetUtcNow().AddHours(-_options.RetentionHours).ToUnixTimeMilliseconds();

        var result = await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            int deletedCount = 0;
            long maxDeletedSeq = 0;

            await using (var deleteCmd = unit.Connection.CreateCommand())
            {
                deleteCmd.Transaction = unit.Transaction;
                deleteCmd.CommandText = PruneEventsSql;
                AddParameter(deleteCmd, "@max_rows", _options.MaxRows);
                AddParameter(deleteCmd, "@cutoff_ms", cutoffMs);
                AddParameter(deleteCmd, "@limit", _options.PurgeBatchSize);

                await using var reader = await deleteCmd.ExecuteReaderAsync(innerCt).ConfigureAwait(false);
                while (await reader.ReadAsync(innerCt).ConfigureAwait(false))
                {
                    long seq = reader.GetInt64(0);
                    deletedCount++;
                    if (seq > maxDeletedSeq)
                    {
                        maxDeletedSeq = seq;
                    }
                }
            }

            if (deletedCount == 0)
            {
                long currentFloor = await ReadRetentionFloorAsync(unit.Connection, unit.Transaction, innerCt).ConfigureAwait(false);
                return new StreamPruneResult(0, currentFloor);
            }

            long? remainingMinSeq;
            await using (var minCmd = unit.Connection.CreateCommand())
            {
                minCmd.Transaction = unit.Transaction;
                minCmd.CommandText = "SELECT MIN(stream_seq) FROM stream_events;";
                object? scalar = await minCmd.ExecuteScalarAsync(innerCt).ConfigureAwait(false);
                remainingMinSeq = scalar is null or DBNull
                    ? null
                    : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
            }

            // When rows remain, retention_floor is the lowest remaining seq (per §5.8).
            // When all rows were pruned, retention_floor advances to maxDeletedSeq so clients
            // behind maxDeletedSeq trigger a fat morph without skipping the next inserted seq.
            long candidateFloor = remainingMinSeq ?? maxDeletedSeq;

            long updatedFloor;
            await using (var metaCmd = unit.Connection.CreateCommand())
            {
                metaCmd.Transaction = unit.Transaction;
                metaCmd.CommandText = UpsertRetentionFloorSql;
                AddParameter(metaCmd, "@floor", candidateFloor);
                object? scalar = await metaCmd.ExecuteScalarAsync(innerCt).ConfigureAwait(false);
                updatedFloor = Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
            }

            return new StreamPruneResult(deletedCount, updatedFloor);
        }, ct).ConfigureAwait(false);

        Volatile.Write(ref _retentionFloor, result.RetentionFloor);
        Volatile.Write(ref _metaInitialized, 1);

        if (result.DeletedCount > 0)
        {
            _ring.AdvanceFloor(result.RetentionFloor);
        }

        return result;
    }

    public async ValueTask UpdatePresenceAsync(PresenceEntry presence, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(presence);
        ArgumentException.ThrowIfNullOrWhiteSpace(presence.ConnectionId);

        long lastSeenMs = (presence.LastSeenAt == default ? _timeProvider.GetUtcNow() : presence.LastSeenAt)
            .ToUnixTimeMilliseconds();
        long? typingUntilMs = presence.TypingUntil?.ToUnixTimeMilliseconds();
        string stateText = FormatPresenceState(presence.State);

        await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = UpsertPresenceSql;
            AddParameter(cmd, "@workspace_id", presence.WorkspaceId.Value);
            AddParameter(cmd, "@user_id", presence.UserId.Value);
            AddParameter(cmd, "@conn_id", presence.ConnectionId);
            AddParameter(cmd, "@project_id", presence.ProjectId?.Value);
            AddParameter(cmd, "@thread_id", presence.ThreadId?.Value);
            AddParameter(cmd, "@state", stateText);
            AddParameter(cmd, "@typing_until_ms", typingUntilMs);
            AddParameter(cmd, "@last_seen_ms", lastSeenMs);
            await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
            return 0;
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask<bool> RemovePresenceAsync(
        WorkspaceId workspaceId,
        UserId userId,
        string connectionId,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionId);

        int affected = await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = DeletePresenceSql;
            AddParameter(cmd, "@workspace_id", workspaceId.Value);
            AddParameter(cmd, "@user_id", userId.Value);
            AddParameter(cmd, "@conn_id", connectionId);
            return await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);

        return affected > 0;
    }

    public async ValueTask<IReadOnlyList<PresenceEntry>> ListPresenceAsync(
        WorkspaceId workspaceId,
        ProjectId? projectId = null,
        ThreadId? threadId = null,
        CancellationToken ct = default)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);
        await using var cmd = connection.CreateCommand();

        var sql = new StringBuilder(
            """
            SELECT workspace_id, user_id, conn_id, project_id, thread_id, state, typing_until_ms, last_seen_ms
            FROM presence
            WHERE workspace_id = @workspace_id
            """);
        AddParameter(cmd, "@workspace_id", workspaceId.Value);

        if (projectId.HasValue)
        {
            sql.Append(" AND project_id = @project_id");
            AddParameter(cmd, "@project_id", projectId.Value.Value);
        }

        if (threadId.HasValue)
        {
            sql.Append(" AND thread_id = @thread_id");
            AddParameter(cmd, "@thread_id", threadId.Value.Value);
        }

        sql.Append(" ORDER BY user_id, conn_id;");
        cmd.CommandText = sql.ToString();

        var results = new List<PresenceEntry>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            results.Add(new PresenceEntry(
                WorkspaceId: new WorkspaceId(reader.GetString(0)),
                UserId: new UserId(reader.GetString(1)),
                ConnectionId: reader.GetString(2),
                ProjectId: reader.IsDBNull(3) ? null : new ProjectId(reader.GetString(3)),
                ThreadId: reader.IsDBNull(4) ? null : new ThreadId(reader.GetString(4)),
                State: ParsePresenceState(reader.GetString(5)),
                TypingUntil: reader.IsDBNull(6) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(6)),
                LastSeenAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7))));
        }

        return results;
    }

    public async ValueTask<int> PruneStalePresenceAsync(TimeSpan maxAge, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxAge, TimeSpan.Zero);

        long cutoffMs = _timeProvider.GetUtcNow().Subtract(maxAge).ToUnixTimeMilliseconds();
        return await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = PrunePresenceSql;
            AddParameter(cmd, "@cutoff_ms", cutoffMs);
            return await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);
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
            return ReplayAllSql;
        }

        if (topics.IsEmpty || topics.Count > maxBoundTopics)
        {
            boundTopics = [];
            requiresClientTopicFilter = true;
            return ReplayAllSql;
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
            return ReplayAllSql;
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

    private static void ValidateAppend(StreamAppend append)
    {
        ArgumentNullException.ThrowIfNull(append);
        ArgumentException.ThrowIfNullOrWhiteSpace(append.Kind);
        ArgumentNullException.ThrowIfNull(append.PayloadJson);

        if (append.SourceRev.HasValue && string.IsNullOrWhiteSpace(append.SourceDb))
        {
            throw new ArgumentException("SourceDb must be provided when SourceRev is set.", nameof(append));
        }
    }

    private (StreamEntry? Entry, long Seq, bool Inserted) AppendCore(IStreamWriteUnit unit, StreamAppend append)
    {
        ValidateAppend(append);

        DateTimeOffset createdAt = append.CreatedAt == default ? _timeProvider.GetUtcNow() : append.CreatedAt;
        long createdAtMs = createdAt.ToUnixTimeMilliseconds();

        using var insertCmd = unit.Connection.CreateCommand();
        insertCmd.Transaction = unit.Transaction;
        insertCmd.CommandText = InsertStreamEventSql;
        AddParameter(insertCmd, "@topic", append.Topic.Value);
        AddParameter(insertCmd, "@workspace_id", append.WorkspaceId.Value);
        AddParameter(insertCmd, "@project_id", append.ProjectId?.Value);
        AddParameter(insertCmd, "@thread_id", append.ThreadId?.Value);
        AddParameter(insertCmd, "@kind", append.Kind);
        AddParameter(insertCmd, "@payload_json", append.PayloadJson);
        AddParameter(insertCmd, "@source_db", append.SourceDb);
        AddParameter(insertCmd, "@source_rev", append.SourceRev);
        AddParameter(insertCmd, "@revision", append.Revision);
        AddParameter(insertCmd, "@created_at_ms", createdAtMs);

        object? scalar = insertCmd.ExecuteScalar();
        if (scalar is not null && scalar is not DBNull)
        {
            long seq = Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
            unit.RegisterPostCommitTopic(append.Topic);

            var entry = new StreamEntry(
                Seq: seq,
                Topic: append.Topic,
                WorkspaceId: append.WorkspaceId,
                Kind: append.Kind,
                PayloadJson: append.PayloadJson,
                CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(createdAtMs),
                ProjectId: append.ProjectId,
                ThreadId: append.ThreadId,
                Revision: append.Revision);

            return (entry, seq, true);
        }

        // Deduplicated via ON CONFLICT(source_db, source_rev) DO NOTHING.
        if (append.SourceRev.HasValue && append.SourceDb is not null)
        {
            using var existingCmd = unit.Connection.CreateCommand();
            existingCmd.Transaction = unit.Transaction;
            existingCmd.CommandText = SelectExistingSourceSeqSql;
            AddParameter(existingCmd, "@source_db", append.SourceDb);
            AddParameter(existingCmd, "@source_rev", append.SourceRev.Value);
            object? existing = existingCmd.ExecuteScalar();
            if (existing is not null && existing is not DBNull)
            {
                return (null, Convert.ToInt64(existing, CultureInfo.InvariantCulture), false);
            }
        }

        return (null, 0, false);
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

    private static ValueTask<long> ReadRetentionFloorAsync(DbConnection connection, CancellationToken ct) =>
        ReadRetentionFloorAsync(connection, transaction: null, ct);

    private static async ValueTask<long> ReadRetentionFloorAsync(
        DbConnection connection,
        DbTransaction? transaction,
        CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = SelectRetentionFloorSql;
        object? scalar = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return scalar is null or DBNull ? 0L : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
    }

    private async ValueTask<DbConnection> OpenReadConnectionAsync(CancellationToken ct)
    {
        var connection = await _readConnectionFactory(ct).ConfigureAwait(false);
        if (connection.State != ConnectionState.Open)
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
        }

        return connection;
    }

    private static Func<CancellationToken, ValueTask<DbConnection>> CreateConnectionFactory(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        return async ct =>
        {
            var connection = new SqliteConnection(connectionString);
            await connection.OpenAsync(ct).ConfigureAwait(false);
            return connection;
        };
    }

    private static StreamEntry ReadStreamEntry(DbDataReader reader) =>
        new(
            Seq: reader.GetInt64(0),
            Topic: new TopicKey(reader.GetString(1)),
            WorkspaceId: new WorkspaceId(reader.GetString(2)),
            ProjectId: reader.IsDBNull(3) ? null : new ProjectId(reader.GetString(3)),
            ThreadId: reader.IsDBNull(4) ? null : new ThreadId(reader.GetString(4)),
            Kind: reader.GetString(5),
            PayloadJson: reader.GetString(6),
            Revision: reader.IsDBNull(7) ? null : reader.GetInt64(7),
            CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)));

    private static string FormatPresenceState(PresenceState state) => state switch
    {
        PresenceState.Online => "online",
        PresenceState.Away => "away",
        PresenceState.Typing => "typing",
        _ => throw new ArgumentOutOfRangeException(nameof(state), state, "Unsupported presence state.")
    };

    private static PresenceState ParsePresenceState(string state) => state switch
    {
        "online" => PresenceState.Online,
        "away" => PresenceState.Away,
        "typing" => PresenceState.Typing,
        _ => throw new InvalidOperationException($"Unknown presence state '{state}'.")
    };

    private static DbParameter CreateParameter(DbCommand command, string name)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = DBNull.Value;
        command.Parameters.Add(parameter);
        return parameter;
    }

    private static void AddParameter(DbCommand command, string name, object? value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        command.Parameters.Add(parameter);
    }
}
