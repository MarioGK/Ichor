using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Stream;
using Xunit.Abstractions;

namespace Noe.UnitTests.Queues;

public sealed class SqliteStreamEngineTests(ITestOutputHelper output) : IDisposable
{
    private readonly DirectoryInfo _tempDir = Directory.CreateTempSubdirectory("noe-d06-");

    public void Dispose()
    {
        if (_tempDir.Exists)
        {
            _tempDir.Delete(recursive: true);
        }
    }

    private string DbPath(string fileName) => Path.Combine(_tempDir.FullName, fileName);

    private static string ConnectionStringFor(string path, bool readOnly = false) =>
        new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = readOnly ? SqliteOpenMode.ReadOnly : SqliteOpenMode.ReadWriteCreate,
            Pooling = false
        }.ToString();

    private static async Task<SqliteConnection> OpenConfiguredAsync(string path, bool fullDurability)
    {
        bool isNew = !File.Exists(path);
        var conn = new SqliteConnection(ConnectionStringFor(path));
        await conn.OpenAsync();
        if (isNew)
        {
            await ExecAsync(conn, """
                PRAGMA page_size=4096;
                PRAGMA auto_vacuum=INCREMENTAL;
                PRAGMA journal_mode=WAL;
                """);
        }

        await ExecAsync(conn, $"""
            PRAGMA synchronous={(fullDurability ? "FULL" : "NORMAL")};
            PRAGMA busy_timeout=5000;
            PRAGMA foreign_keys=ON;
            PRAGMA temp_store=MEMORY;
            """);
        return conn;
    }

    private static async Task ExecAsync(SqliteConnection conn, string sql)
    {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        await cmd.ExecuteNonQueryAsync();
    }

    private static async Task<long> ScalarLongAsync(string path, string sql)
    {
        await using var conn = new SqliteConnection(ConnectionStringFor(path, readOnly: true));
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        object? result = await cmd.ExecuteScalarAsync();
        return result is null or DBNull ? 0L : Convert.ToInt64(result, CultureInfo.InvariantCulture);
    }

    private async Task<StreamHarness> CreateStreamHarnessAsync(
        string fileName = "noe-stream.db",
        StreamEngineOptions? options = null,
        FakeTimeProvider? timeProvider = null,
        bool initialize = true)
    {
        string path = DbPath(fileName);
        var writerConn = await OpenConfiguredAsync(path, fullDurability: false);
        await StreamSchemaSql.InitializeStreamDbAsync(writerConn);

        var notifier = new TestCommitNotifier();
        var writer = new TestStreamWriteExecutor(writerConn, notifier);
        var clock = timeProvider ?? new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var stream = new SqliteEventStream(
            writer,
            notifier,
            ConnectionStringFor(path, readOnly: true),
            options,
            clock);

        if (initialize)
        {
            await stream.InitializeAsync();
        }

        return new StreamHarness(path, writerConn, writer, notifier, stream, clock);
    }

    private async Task<MainDbHarness> CreateMainDbHarnessAsync(string fileName = "noe.db")
    {
        string path = DbPath(fileName);
        var writerConn = await OpenConfiguredAsync(path, fullDurability: true);
        await StreamSchemaSql.InitializeUiOutboxAsync(writerConn);

        var notifier = new TestCommitNotifier();
        var writer = new TestMainWriteExecutor(writerConn, notifier);
        return new MainDbHarness(path, writerConn, writer, notifier);
    }

    [Fact]
    public void StreamSqlFile_MatchesStreamSchemaSql_Verbatim()
    {
        string repoRoot = FindRepoRoot();
        string sqlFilePath = Path.Combine(repoRoot, "src", "Noe.Queues", "Sql", "stream.sql");
        Assert.True(File.Exists(sqlFilePath), $"Expected stream.sql at {sqlFilePath}");

        string fileSql = File.ReadAllText(sqlFilePath).Replace("\r\n", "\n", StringComparison.Ordinal).TrimEnd('\n');
        string codeSql = StreamSchemaSql.StreamDbSql.Replace("\r\n", "\n", StringComparison.Ordinal).TrimEnd('\n');

        Assert.Equal(fileSql, codeSql);
    }

    [Fact]
    public async Task ReplayQueryPlan_UsesIndexedSearchWithoutJsonEachOrScans()
    {
        await using var harness = await CreateStreamHarnessAsync();
        await using var conn = new SqliteConnection(ConnectionStringFor(harness.Path, readOnly: true));
        await conn.OpenAsync();

        // Multi-topic bound parameters: topic IN (@t0, @t1, @t2)
        var multiTopics = TopicSet.From(new TopicKey("ws:1"), new TopicKey("project:1"), new TopicKey("thread:1"));
        string multiSql = SqliteEventStream.BuildReplaySql(multiTopics, 64, out var boundTopics, out bool clientFilter);

        Assert.False(clientFilter);
        Assert.Equal(3, boundTopics.Count);
        Assert.DoesNotContain("json_each", multiSql, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("topic IN (@t0, @t1, @t2)", multiSql, StringComparison.Ordinal);

        var multiPlan = await ExplainAsync(conn, multiSql, boundTopics);
        output.WriteLine("Multi-topic plan:\n" + string.Join(Environment.NewLine, multiPlan));
        Assert.DoesNotContain(multiPlan, static l => l.Contains("SCAN ", StringComparison.Ordinal));
        Assert.DoesNotContain(multiPlan, static l => l.Contains("TEMP B-TREE", StringComparison.Ordinal));
        Assert.Contains(multiPlan, static l => l.StartsWith("SEARCH stream_events USING INDEX ix_stream_ws_seq (workspace_id=? AND stream_seq>?)", StringComparison.Ordinal));

        // Wildcard subscription: workspace_id = @ws AND stream_seq > @after
        string wildcardSql = SqliteEventStream.BuildReplaySql(TopicSet.All, 64, out var wildcardBound, out bool wildcardFilter);
        Assert.False(wildcardFilter);
        Assert.Empty(wildcardBound);
        var wildcardPlan = await ExplainAsync(conn, wildcardSql, wildcardBound);
        output.WriteLine("Wildcard plan:\n" + string.Join(Environment.NewLine, wildcardPlan));
        Assert.DoesNotContain(wildcardPlan, static l => l.Contains("SCAN ", StringComparison.Ordinal));
        Assert.DoesNotContain(wildcardPlan, static l => l.Contains("TEMP B-TREE", StringComparison.Ordinal));
        Assert.Contains(wildcardPlan, static l => l.StartsWith("SEARCH stream_events USING INDEX ix_stream_ws_seq (workspace_id=? AND stream_seq>?)", StringComparison.Ordinal));

        // Prefix wildcard subscription: uses ix_stream_ws_seq + C# topic filter
        var prefixTopics = TopicSet.From(new TopicKey("thread:*"));
        string prefixSql = SqliteEventStream.BuildReplaySql(prefixTopics, 64, out var prefixBound, out bool prefixFilter);
        Assert.True(prefixFilter);
        Assert.Empty(prefixBound);
        var prefixPlan = await ExplainAsync(conn, prefixSql, prefixBound);
        Assert.DoesNotContain(prefixPlan, static l => l.Contains("SCAN ", StringComparison.Ordinal));
        Assert.DoesNotContain(prefixPlan, static l => l.Contains("TEMP B-TREE", StringComparison.Ordinal));
        Assert.Contains(prefixPlan, static l => l.StartsWith("SEARCH stream_events USING INDEX ix_stream_ws_seq (workspace_id=? AND stream_seq>?)", StringComparison.Ordinal));

        // Single exact topic subscription: uses indexed search (no scan, no temp B-tree)
        var singleTopic = TopicSet.From(new TopicKey("thread:1"));
        string singleSql = SqliteEventStream.BuildReplaySql(singleTopic, 64, out var singleBound, out bool singleFilter);
        Assert.False(singleFilter);
        Assert.Single(singleBound);
        var singlePlan = await ExplainAsync(conn, singleSql, singleBound);
        output.WriteLine("Single-topic plan:\n" + string.Join(Environment.NewLine, singlePlan));
        Assert.DoesNotContain(singlePlan, static l => l.Contains("SCAN ", StringComparison.Ordinal));
        Assert.DoesNotContain(singlePlan, static l => l.Contains("TEMP B-TREE", StringComparison.Ordinal));
        Assert.Contains(singlePlan, static l => l.StartsWith("SEARCH stream_events USING INDEX ", StringComparison.Ordinal));
    }

    [Fact]
    public async Task AppendAsync_PersistsAndDeduplicatesBySource()
    {
        await using var harness = await CreateStreamHarnessAsync();
        var ws = WorkspaceId.New();
        var project = ProjectId.New();
        var thread = ThreadId.New();
        var topic = new TopicKey($"thread:{thread.Value}");

        long seq1 = await harness.Stream.AppendAsync(new StreamAppend(
            Topic: topic,
            WorkspaceId: ws,
            Kind: "card.upsert",
            PayloadJson: "{\"v\":1}",
            CreatedAt: harness.Clock.GetUtcNow(),
            ProjectId: project,
            ThreadId: thread,
            SourceDb: "noe",
            SourceRev: 42,
            Revision: 7));

        long seqDup = await harness.Stream.AppendAsync(new StreamAppend(
            Topic: topic,
            WorkspaceId: ws,
            Kind: "card.upsert",
            PayloadJson: "{\"v\":999}",
            CreatedAt: harness.Clock.GetUtcNow(),
            ProjectId: project,
            ThreadId: thread,
            SourceDb: "noe",
            SourceRev: 42,
            Revision: 8));

        long seq2 = await harness.Stream.AppendAsync(new StreamAppend(
            Topic: topic,
            WorkspaceId: ws,
            Kind: "token.delta",
            PayloadJson: "{\"text\":\"hello\"}",
            CreatedAt: harness.Clock.GetUtcNow()));

        Assert.Equal(1L, seq1);
        Assert.Equal(seq1, seqDup);
        Assert.True(seq2 > seq1);
        Assert.Equal(2L, await ScalarLongAsync(harness.Path, "SELECT COUNT(*) FROM stream_events;"));
        Assert.Equal(2, harness.Stream.RingCount);
        Assert.Equal(2, harness.Notifier.PublishCount);
    }

    [Fact]
    public async Task SubscribeAsync_HotReconnectServesFromInMemoryRing_ColdReplayFallsBackToSqlite()
    {
        var options = new StreamEngineOptions
        {
            InMemoryRingCapacity = 4,
            ReplayBatchLimit = 10
        };
        await using var harness = await CreateStreamHarnessAsync(options: options);
        var ws = WorkspaceId.New();
        var topic = new TopicKey("thread:t-ring");

        for (int i = 1; i <= 10; i++)
        {
            long seq = await harness.Stream.AppendAsync(new StreamAppend(
                Topic: topic,
                WorkspaceId: ws,
                Kind: "token.delta",
                PayloadJson: $"{{\"i\":{i}}}",
                CreatedAt: harness.Clock.GetUtcNow()));
            Assert.Equal(i, seq);
        }

        Assert.Equal(4, harness.Stream.RingCount);

        // 1. Hot reconnect at afterSeq = 6 (ring covers 7..10): must serve from memory with zero SQLite reads.
        long sqlReadsBeforeHot = harness.Stream.SqliteReplayReads;
        long ringHitsBeforeHot = harness.Stream.RingHits;
        var hotSub = new StreamSubscription(ws, TopicSet.From(topic), MaxBatchSize: 10);
        var hotEntries = await ReadEntriesAsync(harness.Stream, hotSub, afterSeq: 6, expectedCount: 4);

        Assert.Equal([7L, 8L, 9L, 10L], hotEntries.Select(static e => e.Seq).ToArray());
        Assert.Equal(sqlReadsBeforeHot, harness.Stream.SqliteReplayReads);
        Assert.True(harness.Stream.RingHits > ringHitsBeforeHot);

        // 2. Cold reconnect at afterSeq = 0 (evicted from ring): must replay 1..10 from SQLite in batches of 3.
        long sqlReadsBeforeCold = harness.Stream.SqliteReplayReads;
        var coldSub = new StreamSubscription(ws, TopicSet.From(topic), MaxBatchSize: 3);
        var coldEntries = await ReadEntriesAsync(harness.Stream, coldSub, afterSeq: 0, expectedCount: 10);

        Assert.Equal(Enumerable.Range(1, 10).Select(static i => (long)i).ToArray(),
            coldEntries.Select(static e => e.Seq).ToArray());
        Assert.True(harness.Stream.SqliteReplayReads > sqlReadsBeforeCold);
    }

    [Fact]
    public async Task SubscribeAsync_EnforcesWorkspaceAndTopicIsolation_IncludingWildcards()
    {
        await using var harness = await CreateStreamHarnessAsync(
            options: new StreamEngineOptions { InMemoryRingCapacity = 0 }); // Force SQLite replay path too

        var ws1 = WorkspaceId.New();
        var ws2 = WorkspaceId.New();
        var topicA = new TopicKey("thread:alpha");
        var topicB = new TopicKey("thread:beta");
        var topicOther = new TopicKey("project:p1");

        await harness.Stream.AppendAsync(new StreamAppend(topicA, ws1, "k", "{\"m\":1}", harness.Clock.GetUtcNow()));
        await harness.Stream.AppendAsync(new StreamAppend(topicA, ws2, "k", "{\"m\":2}", harness.Clock.GetUtcNow()));
        await harness.Stream.AppendAsync(new StreamAppend(topicOther, ws1, "k", "{\"m\":3}", harness.Clock.GetUtcNow()));
        await harness.Stream.AppendAsync(new StreamAppend(topicB, ws1, "k", "{\"m\":4}", harness.Clock.GetUtcNow()));
        await harness.Stream.AppendAsync(new StreamAppend(topicA, ws1, "k", "{\"m\":5}", harness.Clock.GetUtcNow()));

        // Exact multi-topic filter in ws1
        var exactEntries = await ReadEntriesAsync(
            harness.Stream,
            new StreamSubscription(ws1, TopicSet.From(topicA, topicB)),
            afterSeq: 0,
            expectedCount: 3);
        Assert.Equal([1L, 4L, 5L], exactEntries.Select(static e => e.Seq).ToArray());
        Assert.All(exactEntries, e => Assert.Equal(ws1, e.WorkspaceId));

        // Prefix wildcard filter in ws1
        var prefixEntries = await ReadEntriesAsync(
            harness.Stream,
            new StreamSubscription(ws1, TopicSet.From(new TopicKey("thread:*"))),
            afterSeq: 0,
            expectedCount: 3);
        Assert.Equal([1L, 4L, 5L], prefixEntries.Select(static e => e.Seq).ToArray());

        // Workspace 2 only sees its own event
        var ws2Entries = await ReadEntriesAsync(
            harness.Stream,
            new StreamSubscription(ws2, TopicSet.All),
            afterSeq: 0,
            expectedCount: 1);
        Assert.Equal([2L], ws2Entries.Select(static e => e.Seq).ToArray());
    }

    [Fact]
    public async Task SubscribeAsync_WakesOnCommitWithoutPolling_AndHandlesDirectUnitAppend()
    {
        await using var harness = await CreateStreamHarnessAsync();
        var ws1 = WorkspaceId.New();
        var ws2 = WorkspaceId.New();
        var topic = new TopicKey("thread:live-1");
        var otherTopic = new TopicKey("thread:other");

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var sub = new StreamSubscription(ws1, TopicSet.From(topic));
        await using var enumerator = harness.Stream.SubscribeAsync(sub, afterSeq: 0, cts.Token).GetAsyncEnumerator(cts.Token);

        var moveNextTask = enumerator.MoveNextAsync().AsTask();

        // Wait until subscriber is parked in CommitNotifier.WaitAsync.
        await harness.Notifier.WaitForWaiterAsync(cts.Token);
        Assert.False(moveNextTask.IsCompleted);
        int waitsBefore = harness.Notifier.WaitCount;

        // Publish on unrelated topic and on same topic in a different workspace: must NOT deliver to ws1 subscriber.
        await harness.Stream.AppendAsync(new StreamAppend(otherTopic, ws1, "status", "{}", harness.Clock.GetUtcNow()), cts.Token);
        await harness.Stream.AppendAsync(new StreamAppend(topic, ws2, "status", "{}", harness.Clock.GetUtcNow()), cts.Token);
        await Task.Delay(30, cts.Token);
        Assert.False(moveNextTask.IsCompleted);

        // Publish matching event via AppendAsync: wakes immediately and delivers from memory ring.
        long seq3 = await harness.Stream.AppendAsync(new StreamAppend(topic, ws1, "token.delta", "{\"t\":\"hi\"}", harness.Clock.GetUtcNow()), cts.Token);

        Assert.True(await moveNextTask);
        var batch1 = enumerator.Current;
        Assert.False(batch1.BehindRetentionFloor);
        Assert.Single(batch1.Entries);
        Assert.Equal(seq3, batch1.Entries[0].Seq);
        Assert.Equal(seq3, batch1.NextSeq);
        Assert.True(harness.Notifier.WaitCount - waitsBefore <= 2);

        // Direct IStreamWriteUnit Append() bypass must still be delivered accurately via SQLite fallback,
        // and rolled-back direct Append() must never appear.
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
        {
            await harness.Writer.ExecuteAsync<int>((unit, _) =>
            {
                harness.Stream.Append(unit, new StreamAppend(topic, ws1, "rolled-back", "{}", harness.Clock.GetUtcNow()));
                throw new InvalidOperationException("forced rollback");
            }, cts.Token);
        });

        var nextTask = enumerator.MoveNextAsync().AsTask();
        await harness.Notifier.WaitForWaiterAsync(cts.Token);

        await harness.Writer.ExecuteAsync((unit, _) =>
        {
            harness.Stream.Append(unit, new StreamAppend(topic, ws1, "direct-unit", "{\"ok\":true}", harness.Clock.GetUtcNow()));
            return ValueTask.FromResult(0);
        }, cts.Token);

        Assert.True(await nextTask);
        var batch2 = enumerator.Current;
        Assert.Single(batch2.Entries);
        Assert.Equal("direct-unit", batch2.Entries[0].Kind);
        Assert.True(batch2.Entries[0].Seq > seq3);
    }

    [Fact]
    public async Task PruneRetentionAsync_AdvancesRetentionFloor_NeverReusesSeq_AndSignalsFatMorph()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var options = new StreamEngineOptions
        {
            MaxRows = 4,
            RetentionHours = 24,
            PurgeBatchSize = 3,
            InMemoryRingCapacity = 16
        };

        await using var harness = await CreateStreamHarnessAsync(options: options, timeProvider: clock);
        var ws = WorkspaceId.New();
        var topic = new TopicKey("ws:main");

        for (int i = 1; i <= 10; i++)
        {
            await harness.Stream.AppendAsync(new StreamAppend(topic, ws, "status", $"{{\"i\":{i}}}", clock.GetUtcNow()));
        }

        // First bounded prune deletes at most PurgeBatchSize (3) rows: deletes 1, 2, 3 -> floor becomes 4.
        var prune1 = await harness.Stream.PruneRetentionAsync();
        Assert.Equal(3, prune1.DeletedCount);
        Assert.Equal(4L, prune1.RetentionFloor);
        Assert.Equal(4L, harness.Stream.RetentionFloor);

        // Second prune deletes 4, 5, 6 -> leaves 7, 8, 9, 10 (MaxRows = 4) -> floor becomes 7.
        var prune2 = await harness.Stream.PruneRetentionAsync();
        Assert.Equal(3, prune2.DeletedCount);
        Assert.Equal(7L, prune2.RetentionFloor);
        Assert.Equal(7L, harness.Stream.RetentionFloor);

        // Third prune is a no-op and preserves floor.
        var prune3 = await harness.Stream.PruneRetentionAsync();
        Assert.Equal(0, prune3.DeletedCount);
        Assert.Equal(7L, prune3.RetentionFloor);

        // Reconnecting client behind retention floor (afterSeq = 2 < 7) gets BehindRetentionFloor reset batch,
        // then receives remaining events > 7 cleanly without repeating reset.
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var sub = new StreamSubscription(ws, TopicSet.From(topic), MaxBatchSize: 10);
        await using (var enumerator = harness.Stream.SubscribeAsync(sub, afterSeq: 2, cts.Token).GetAsyncEnumerator(cts.Token))
        {
            Assert.True(await enumerator.MoveNextAsync());
            var resetBatch = enumerator.Current;
            Assert.True(resetBatch.BehindRetentionFloor);
            Assert.Empty(resetBatch.Entries);
            Assert.Equal(7L, resetBatch.RetentionFloor);
            Assert.Equal(7L, resetBatch.NextSeq);

            Assert.True(await enumerator.MoveNextAsync());
            var liveReplayBatch = enumerator.Current;
            Assert.False(liveReplayBatch.BehindRetentionFloor);
            Assert.Equal([8L, 9L, 10L], liveReplayBatch.Entries.Select(static e => e.Seq).ToArray());
        }

        // Advance time past RetentionHours so ALL remaining rows expire; AUTOINCREMENT must not reuse seqs.
        clock.Advance(TimeSpan.FromHours(25));
        var pruneOld1 = await harness.Stream.PruneRetentionAsync();
        var pruneOld2 = await harness.Stream.PruneRetentionAsync();
        Assert.Equal(4, pruneOld1.DeletedCount + pruneOld2.DeletedCount);
        Assert.Equal(0L, await ScalarLongAsync(harness.Path, "SELECT COUNT(*) FROM stream_events;"));
        Assert.Equal(10L, harness.Stream.RetentionFloor);

        // Next append must get stream_seq = 11 (never reused!) and be persisted in stream_meta across restart.
        long nextSeq = await harness.Stream.AppendAsync(new StreamAppend(topic, ws, "status", "{\"fresh\":true}", clock.GetUtcNow()));
        Assert.Equal(11L, nextSeq);

        var restarted = new SqliteEventStream(
            harness.Writer,
            harness.Notifier,
            ConnectionStringFor(harness.Path, readOnly: true),
            options,
            clock);
        await restarted.InitializeAsync();
        Assert.Equal(10L, restarted.RetentionFloor);

        // Client with afterSeq = 5 receives reset (NextSeq = 10) and then receives seq = 11!
        await using (var enumerator = restarted.SubscribeAsync(sub, afterSeq: 5, cts.Token).GetAsyncEnumerator(cts.Token))
        {
            Assert.True(await enumerator.MoveNextAsync());
            Assert.True(enumerator.Current.BehindRetentionFloor);
            Assert.Equal(10L, enumerator.Current.NextSeq);

            Assert.True(await enumerator.MoveNextAsync());
            Assert.False(enumerator.Current.BehindRetentionFloor);
            Assert.Equal([11L], enumerator.Current.Entries.Select(static e => e.Seq).ToArray());
        }
    }

    [Fact]
    public async Task UiOutboxProjector_ProjectsAtomically_DeduplicatesOnRetry_AndReplaysAfterStreamDbLoss()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 13, 0, 0, TimeSpan.Zero));
        await using var mainDb = await CreateMainDbHarnessAsync();
        await ExecAsync(mainDb.WriterConnection, "CREATE TABLE domain_cards (id INTEGER PRIMARY KEY, title TEXT NOT NULL) STRICT;");

        await using var streamHarness = await CreateStreamHarnessAsync(timeProvider: clock);
        var projector = new UiOutboxProjector(
            mainDb.Writer,
            ConnectionStringFor(mainDb.Path, readOnly: true),
            streamHarness.Stream,
            clock);

        var ws = WorkspaceId.New();
        var project = ProjectId.New();
        var topic = new TopicKey($"project:{project.Value}");

        // 1. Rolled-back transaction in noe.db rolls back BOTH domain mutation and ui_outbox row.
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
        {
            await mainDb.Writer.ExecuteAsync<int>((unit, _) =>
            {
                using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = "INSERT INTO domain_cards (id, title) VALUES (1, 'rolled-back');";
                cmd.ExecuteNonQuery();

                UiOutboxProjector.EnqueueOutboxRow(unit, new UiOutboxEntry(
                    Topic: topic,
                    WorkspaceId: ws,
                    Kind: "card.upsert",
                    PayloadJson: "{\"title\":\"rolled-back\"}",
                    ProjectId: project,
                    Revision: 1), clock);

                throw new InvalidOperationException("rollback");
            });
        });

        Assert.Equal(0L, await ScalarLongAsync(mainDb.Path, "SELECT COUNT(*) FROM domain_cards;"));
        Assert.Equal(0L, await ScalarLongAsync(mainDb.Path, "SELECT COUNT(*) FROM ui_outbox;"));

        // 2. Committed transaction writes domain row + 2 ui_outbox rows atomically.
        long outboxId1 = 0;
        long outboxId2 = 0;
        await mainDb.Writer.ExecuteAsync((unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = "INSERT INTO domain_cards (id, title) VALUES (1, 'shipped');";
            cmd.ExecuteNonQuery();

            outboxId1 = UiOutboxProjector.EnqueueOutboxRow(unit, new UiOutboxEntry(
                Topic: topic,
                WorkspaceId: ws,
                Kind: "card.upsert",
                PayloadJson: "{\"title\":\"shipped\"}",
                ProjectId: project,
                Revision: 1), clock);

            outboxId2 = UiOutboxProjector.EnqueueOutboxRow(unit, new UiOutboxEntry(
                Topic: topic,
                WorkspaceId: ws,
                Kind: "status",
                PayloadJson: "{\"state\":\"done\"}",
                ProjectId: project,
                Revision: 2), clock);

            return ValueTask.FromResult(0);
        });

        Assert.True(outboxId2 > outboxId1);

        // 3. ProjectPendingAsync appends both rows and marks projected_at_ms.
        var proj1 = await projector.ProjectPendingAsync(batchSize: 1);
        Assert.Equal(2, proj1.ReadCount);
        Assert.Equal(2, proj1.InsertedCount);
        Assert.Equal(0, proj1.DeduplicatedCount);
        Assert.Equal(outboxId2, proj1.LastOutboxId);
        Assert.Equal(2L, proj1.LastStreamSeq);
        Assert.Equal(0L, await ScalarLongAsync(mainDb.Path, "SELECT COUNT(*) FROM ui_outbox WHERE projected_at_ms IS NULL;"));
        Assert.Equal(2L, await ScalarLongAsync(streamHarness.Path, "SELECT COUNT(*) FROM stream_events;"));

        // 4. Simulate crash between stream append and marking projected_at_ms: reset projected_at_ms = NULL and re-project.
        await mainDb.Writer.ExecuteAsync((unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = "UPDATE ui_outbox SET projected_at_ms = NULL;";
            cmd.ExecuteNonQuery();
            return ValueTask.FromResult(0);
        });

        var projRetry = await projector.ProjectPendingAsync();
        Assert.Equal(2, projRetry.ReadCount);
        Assert.Equal(0, projRetry.InsertedCount);
        Assert.Equal(2, projRetry.DeduplicatedCount);
        Assert.Equal(2L, await ScalarLongAsync(streamHarness.Path, "SELECT COUNT(*) FROM stream_events;"));
        Assert.Equal(0L, await ScalarLongAsync(mainDb.Path, "SELECT COUNT(*) FROM ui_outbox WHERE projected_at_ms IS NULL;"));

        // 5. Crash recovery: simulate losing all stream_events rows (same DB), replay restores at higher stream_seq!
        await streamHarness.Writer.ExecuteAsync((unit, _) =>
        {
            using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = "DELETE FROM stream_events;";
            cmd.ExecuteNonQuery();
            return ValueTask.FromResult(0);
        });

        var replaySameDb = await projector.ReplayFromOutboxAsync(afterOutboxId: 0);
        Assert.Equal(2, replaySameDb.ReadCount);
        Assert.Equal(2, replaySameDb.InsertedCount);
        Assert.Equal(0, replaySameDb.DeduplicatedCount);
        Assert.True(replaySameDb.LastStreamSeq > proj1.LastStreamSeq);
        Assert.Equal(2L, await ScalarLongAsync(streamHarness.Path, "SELECT COUNT(*) FROM stream_events;"));

        // 6. Crash recovery after deleting and recreating noe-stream.db file completely!
        string recreatedPath = DbPath("noe-stream-recreated.db");
        await using var freshStreamHarness = await CreateStreamHarnessAsync(fileName: "noe-stream-recreated.db", timeProvider: clock);
        var freshProjector = new UiOutboxProjector(
            mainDb.Writer,
            ConnectionStringFor(mainDb.Path, readOnly: true),
            freshStreamHarness.Stream,
            clock);

        var replayFresh = await freshProjector.ReplayFromOutboxAsync(afterOutboxId: 0);
        Assert.Equal(2, replayFresh.ReadCount);
        Assert.Equal(2, replayFresh.InsertedCount);
        Assert.Equal(0, replayFresh.DeduplicatedCount);
        Assert.Equal(2L, await ScalarLongAsync(recreatedPath, "SELECT COUNT(*) FROM stream_events;"));

        // Re-running ReplayFromOutboxAsync is completely idempotent (0 duplicates).
        var replayFreshAgain = await freshProjector.ReplayFromOutboxAsync(afterOutboxId: 0);
        Assert.Equal(2, replayFreshAgain.ReadCount);
        Assert.Equal(0, replayFreshAgain.InsertedCount);
        Assert.Equal(2, replayFreshAgain.DeduplicatedCount);
        Assert.Equal(2L, await ScalarLongAsync(recreatedPath, "SELECT COUNT(*) FROM stream_events;"));
    }

    [Fact]
    public async Task Presence_UpsertListRemoveAndPruneStale_WorksAgainstPresenceTable()
    {
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 14, 0, 0, TimeSpan.Zero));
        await using var harness = await CreateStreamHarnessAsync(timeProvider: clock);

        var ws = WorkspaceId.New();
        var otherWs = WorkspaceId.New();
        var user1 = UserId.New();
        var user2 = UserId.New();
        var proj1 = ProjectId.New();
        var proj2 = ProjectId.New();
        var thread1 = ThreadId.New();

        // Insert initial presence
        await harness.Stream.UpdatePresenceAsync(new PresenceEntry(
            WorkspaceId: ws,
            UserId: user1,
            ConnectionId: "conn-1",
            State: PresenceState.Online,
            LastSeenAt: clock.GetUtcNow(),
            ProjectId: proj1,
            ThreadId: thread1));

        await harness.Stream.UpdatePresenceAsync(new PresenceEntry(
            WorkspaceId: ws,
            UserId: user2,
            ConnectionId: "conn-2",
            State: PresenceState.Away,
            LastSeenAt: clock.GetUtcNow(),
            ProjectId: proj2));

        await harness.Stream.UpdatePresenceAsync(new PresenceEntry(
            WorkspaceId: otherWs,
            UserId: user1,
            ConnectionId: "conn-other",
            State: PresenceState.Online,
            LastSeenAt: clock.GetUtcNow()));

        // Upsert user1 conn-1 -> Typing
        clock.Advance(TimeSpan.FromSeconds(10));
        var typingUntil = clock.GetUtcNow().AddSeconds(5);
        await harness.Stream.UpdatePresenceAsync(new PresenceEntry(
            WorkspaceId: ws,
            UserId: user1,
            ConnectionId: "conn-1",
            State: PresenceState.Typing,
            LastSeenAt: clock.GetUtcNow(),
            ProjectId: proj1,
            ThreadId: thread1,
            TypingUntil: typingUntil));

        var allWs = await harness.Stream.ListPresenceAsync(ws);
        Assert.Equal(2, allWs.Count);

        var proj1List = await harness.Stream.ListPresenceAsync(ws, projectId: proj1, threadId: thread1);
        var updated = Assert.Single(proj1List);
        Assert.Equal(user1, updated.UserId);
        Assert.Equal(PresenceState.Typing, updated.State);
        Assert.Equal(typingUntil, updated.TypingUntil);

        // Advance 60s: user2 (last seen 70s ago) and otherWs (70s ago) are stale for 65s threshold; user1 (60s ago) stays.
        clock.Advance(TimeSpan.FromSeconds(60));
        int pruned = await harness.Stream.PruneStalePresenceAsync(TimeSpan.FromSeconds(65));
        Assert.Equal(2, pruned);

        var afterPrune = await harness.Stream.ListPresenceAsync(ws);
        Assert.Single(afterPrune);
        Assert.Equal("conn-1", afterPrune[0].ConnectionId);

        // Remove presence
        Assert.True(await harness.Stream.RemovePresenceAsync(ws, user1, "conn-1"));
        Assert.False(await harness.Stream.RemovePresenceAsync(ws, user1, "conn-1"));
        Assert.Empty(await harness.Stream.ListPresenceAsync(ws));
    }

    [Fact]
    public async Task SubscribeAsync_SparsePrefixWildcardPaginatesPastNonMatchingRows_AndRespectsIncludeRetentionFloorResetFalse()
    {
        var options = new StreamEngineOptions
        {
            InMemoryRingCapacity = 0,
            ReplayBatchLimit = 3,
            MaxRows = 6
        };
        await using var harness = await CreateStreamHarnessAsync(options: options);
        var ws = WorkspaceId.New();

        // Append 8 non-matching rows followed by 2 matching rows (spans multiple ReplayBatchLimit=3 SQLite pages).
        for (int i = 1; i <= 8; i++)
        {
            await harness.Stream.AppendAsync(new StreamAppend(new TopicKey("project:noise"), ws, "status", $"{{\"i\":{i}}}", harness.Clock.GetUtcNow()));
        }

        await harness.Stream.AppendAsync(new StreamAppend(new TopicKey("thread:match-1"), ws, "token.delta", "{\"m\":1}", harness.Clock.GetUtcNow()));
        await harness.Stream.AppendAsync(new StreamAppend(new TopicKey("thread:match-2"), ws, "token.delta", "{\"m\":2}", harness.Clock.GetUtcNow()));

        var sparseEntries = await ReadEntriesAsync(
            harness.Stream,
            new StreamSubscription(ws, TopicSet.From(new TopicKey("thread:*")), MaxBatchSize: 2),
            afterSeq: 0,
            expectedCount: 2);
        Assert.Equal([9L, 10L], sparseEntries.Select(static e => e.Seq).ToArray());

        // Prune first 4 rows (retention_floor = 5); with IncludeRetentionFloorReset = false, client gets remaining matching rows without a reset batch.
        var prune = await harness.Stream.PruneRetentionAsync();
        Assert.Equal(4, prune.DeletedCount);
        Assert.Equal(5L, prune.RetentionFloor);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var noResetSub = new StreamSubscription(ws, TopicSet.From(new TopicKey("thread:*")), MaxBatchSize: 10, IncludeRetentionFloorReset: false);
        await using var enumerator = harness.Stream.SubscribeAsync(noResetSub, afterSeq: 0, cts.Token).GetAsyncEnumerator(cts.Token);
        Assert.True(await enumerator.MoveNextAsync());
        Assert.False(enumerator.Current.BehindRetentionFloor);
        Assert.Equal([9L, 10L], enumerator.Current.Entries.Select(static e => e.Seq).ToArray());
    }

    [Fact]
    public async Task ConcurrentProducersAndSubscribers_DeliverEveryEventInOrderWithZeroLoss()
    {
        await using var harness = await CreateStreamHarnessAsync(
            options: new StreamEngineOptions { InMemoryRingCapacity = 128 });
        var ws = WorkspaceId.New();
        var topic = new TopicKey("thread:concurrent");
        const int totalEvents = 40;
        const int subscriberCount = 4;

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var sub = new StreamSubscription(ws, TopicSet.From(topic), MaxBatchSize: 8);

        var subscriberTasks = Enumerable.Range(0, subscriberCount)
            .Select(_ => ReadEntriesAsync(harness.Stream, sub, afterSeq: 0, expectedCount: totalEvents))
            .ToArray();

        // Launch concurrent producers
        var producerTasks = Enumerable.Range(1, totalEvents)
            .Select(i => harness.Stream.AppendAsync(
                new StreamAppend(topic, ws, "token.delta", $"{{\"i\":{i}}}", harness.Clock.GetUtcNow()),
                cts.Token).AsTask())
            .ToArray();

        long[] producedSeqs = await Task.WhenAll(producerTasks);
        var expectedSeqs = producedSeqs.Order().ToArray();
        Assert.Equal(totalEvents, expectedSeqs.Distinct().Count());

        var results = await Task.WhenAll(subscriberTasks);
        foreach (var received in results)
        {
            Assert.Equal(expectedSeqs, received.Select(static e => e.Seq).ToArray());
        }
    }

    [Fact]
    public async Task SubscribeAsync_WakesAfterRestartWhenDurableStreamSeqExceedsFreshNotificationSeq_AndNeverAdvancesCursorFromNotifySeq()
    {
        string path = DbPath("noe-stream-restart.db");
        var ws = WorkspaceId.New();
        var topic = new TopicKey("thread:restart-h5");
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 15, 0, 0, TimeSpan.Zero));

        // Seed durable stream_events up to stream_seq = 1000 prior to restart.
        await using (var seedConn = await OpenConfiguredAsync(path, fullDurability: false))
        {
            await StreamSchemaSql.InitializeStreamDbAsync(seedConn);
            await using var cmd = seedConn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO stream_events (
                  stream_seq, topic, workspace_id, kind, payload_json, created_at_ms
                ) VALUES (
                  1000, @topic, @ws, 'token.delta', '{"seed":1000}', @now
                );
                """;
            cmd.Parameters.AddWithValue("@topic", topic.Value);
            cmd.Parameters.AddWithValue("@ws", ws.Value);
            cmd.Parameters.AddWithValue("@now", clock.GetUtcNow().ToUnixTimeMilliseconds());
            await cmd.ExecuteNonQueryAsync();
        }

        // Simulate process restart with a brand-new CommitNotifier (seq = 0) and StreamSqliteWriterActor.
        var freshNotifier = new CommitNotifier();
        await using var freshWriter = new StreamSqliteWriterActor(path, freshNotifier, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero });
        await using var readPool = new SqliteReadConnectionPool(path);
        var stream = new SqliteEventStream(
            freshWriter,
            freshNotifier,
            async ct => await readPool.OpenAsync(ct),
            new StreamEngineOptions { InMemoryRingCapacity = 16 },
            clock);
        await stream.InitializeAsync();

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var sub = new StreamSubscription(ws, TopicSet.From(topic), MaxBatchSize: 10);
        await using var enumerator = stream.SubscribeAsync(sub, afterSeq: 1000, cts.Token).GetAsyncEnumerator(cts.Token);

        var firstNextTask = enumerator.MoveNextAsync().AsTask();
        await Task.Delay(30, cts.Token);
        Assert.False(firstNextTask.IsCompleted);

        // Fresh writer batch #1 (notification seq = 1 << durable stream_seq = 1000) MUST wake the subscriber!
        long seq1001 = await stream.AppendAsync(
            new StreamAppend(topic, ws, "token.delta", "{\"postRestart\":1}", clock.GetUtcNow()),
            cts.Token);
        Assert.Equal(1001L, seq1001);
        Assert.Equal(1L, freshNotifier.CurrentSequence);

        Assert.True(await firstNextTask.WaitAsync(TimeSpan.FromSeconds(3), cts.Token));
        Assert.Single(enumerator.Current.Entries);
        Assert.Equal(1001L, enumerator.Current.Entries[0].Seq);
        Assert.Equal(1001L, enumerator.Current.NextSeq);

        // Now advance CommitNotifier far ahead of durable stream_seq (e.g., 50,000 unrelated commits).
        // The subscriber's durable stream cursor MUST NOT jump to 50,000 and skip stream_seq = 1002!
        freshNotifier.Publish([topic], 50_000L);

        var secondNextTask = enumerator.MoveNextAsync().AsTask();
        await Task.Delay(30, cts.Token);
        Assert.False(secondNextTask.IsCompleted);

        long seq1002 = await stream.AppendAsync(
            new StreamAppend(topic, ws, "token.delta", "{\"postRestart\":2}", clock.GetUtcNow()),
            cts.Token);
        Assert.Equal(1002L, seq1002);
        Assert.Equal(50_001L, freshNotifier.CurrentSequence);

        Assert.True(await secondNextTask.WaitAsync(TimeSpan.FromSeconds(3), cts.Token));
        Assert.Single(enumerator.Current.Entries);
        Assert.Equal(1002L, enumerator.Current.Entries[0].Seq);
        Assert.Equal(1002L, enumerator.Current.NextSeq);
    }

    [Fact]
    public async Task ColdRing_AppendAsync_followed_by_direct_bypass_Append_never_skips_bypassed_row()
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        string path = DbPath("noe-stream-cold-bypass.db");
        await using (var seedConn = await OpenConfiguredAsync(path, fullDurability: false))
        {
            await StreamSchemaSql.InitializeStreamDbAsync(seedConn);
        }

        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 15, 0, 0, TimeSpan.Zero));
        var notifier = new CommitNotifier();
        await using var innerExecutor = new StreamSqliteWriterActor(path, notifier, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero });
        await using var readPool = new SqliteReadConnectionPool(path);
        var ws = new WorkspaceId("ws-cold-bypass");
        var topic = new TopicKey("thread:cold:events");

        SqliteEventStream? streamRef = null;
        bool bypassDone = false;
        var executor = new InterceptingStreamWriteExecutor(innerExecutor, unit =>
        {
            if (!bypassDone && streamRef is not null)
            {
                bypassDone = true;
                // Simulates direct Append(unit, ...) inserting row 2 in the same writer batch
                // while row 1 from AppendAsync is pending on an uninitialized ring buffer.
                streamRef.Append(unit, new StreamAppend(topic, ws, "bypass.event", "{\"seq\":2}", clock.GetUtcNow()));
            }
        });

        var stream = new SqliteEventStream(
            executor,
            notifier,
            async ct => await readPool.OpenAsync(ct),
            new StreamEngineOptions { InMemoryRingCapacity = 16 },
            clock);
        streamRef = stream;

        // Intentionally do NOT call InitializeAsync so the ring starts completely cold.
        long seq1 = await stream.AppendAsync(new StreamAppend(topic, ws, "async.event", "{\"seq\":1}", clock.GetUtcNow()), cts.Token);
        Assert.Equal(1L, seq1);
        Assert.True(bypassDone);
        Assert.Equal(2L, stream.HeadSeq);

        long seq3 = await stream.AppendAsync(new StreamAppend(topic, ws, "async.event", "{\"seq\":3}", clock.GetUtcNow()), cts.Token);
        Assert.Equal(3L, seq3);
        Assert.Equal(3L, stream.HeadSeq);

        var sub = new StreamSubscription(ws, TopicSet.From(topic), IncludeRetentionFloorReset: false);
        List<StreamEntry> afterOne = await ReadEntriesAsync(stream, sub, afterSeq: 1L, expectedCount: 2);
        Assert.Equal([2L, 3L], afterOne.Select(e => e.Seq).ToArray());
        Assert.True(stream.SqliteReplayReads >= 1);

        List<StreamEntry> fromStart = await ReadEntriesAsync(stream, sub, afterSeq: 0L, expectedCount: 3);
        Assert.Equal([1L, 2L, 3L], fromStart.Select(e => e.Seq).ToArray());
    }

    [Fact]
    public async Task HeadSeq_TracksSnapshotCommitPendingAndBypass_WithoutBreakingBypassFallback()
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        string path = DbPath("noe-stream-headseq.db");
        var ws = new WorkspaceId("ws-headseq");
        var topic = new TopicKey("thread:headseq:events");
        var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));

        await using (var seedConn = await OpenConfiguredAsync(path, fullDurability: false))
        {
            await StreamSchemaSql.InitializeStreamDbAsync(seedConn);
            await using var cmd = seedConn.CreateCommand();
            cmd.CommandText = """
                INSERT INTO stream_events (
                  stream_seq, topic, workspace_id, kind, payload_json, created_at_ms
                ) VALUES (
                  10, @topic, @ws, 'seed.event', '{"seq":10}', @now
                );
                """;
            cmd.Parameters.AddWithValue("@topic", topic.Value);
            cmd.Parameters.AddWithValue("@ws", ws.Value);
            cmd.Parameters.AddWithValue("@now", clock.GetUtcNow().ToUnixTimeMilliseconds());
            await cmd.ExecuteNonQueryAsync(cts.Token);
        }

        var notifier = new CommitNotifier();
        await using var writer = new StreamSqliteWriterActor(path, notifier, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero });
        await using var readPool = new SqliteReadConnectionPool(path);
        var stream = new SqliteEventStream(
            writer,
            notifier,
            async ct => await readPool.OpenAsync(ct),
            new StreamEngineOptions { InMemoryRingCapacity = 16 },
            clock);

        Assert.Equal(0L, stream.HeadSeq);

        // 1. InitializeFromSnapshot seeds HeadSeq from durable max seq.
        await stream.InitializeAsync(cts.Token);
        Assert.Equal(10L, stream.HeadSeq);

        // 2. Normal AppendAsync / CommitPending advances HeadSeq.
        long seq11 = await stream.AppendAsync(new StreamAppend(topic, ws, "async.event", "{\"seq\":11}", clock.GetUtcNow()), cts.Token);
        Assert.Equal(11L, seq11);
        Assert.Equal(11L, stream.HeadSeq);

        // 3. Direct Append bypass advances HeadSeq while preserving SQLite fallback for readers before seq 12.
        await writer.ExecuteAsync((unit, _) =>
        {
            stream.Append(unit, new StreamAppend(topic, ws, "bypass.event", "{\"seq\":12}", clock.GetUtcNow()));
            return ValueTask.FromResult(0);
        }, cts.Token);
        Assert.Equal(12L, stream.HeadSeq);

        long readsBefore = stream.SqliteReplayReads;
        var sub = new StreamSubscription(ws, TopicSet.From(topic), IncludeRetentionFloorReset: false);
        List<StreamEntry> replayed = await ReadEntriesAsync(stream, sub, afterSeq: 10L, expectedCount: 2);
        Assert.Equal([11L, 12L], replayed.Select(e => e.Seq).ToArray());
        Assert.True(stream.SqliteReplayReads > readsBefore);
    }

    private sealed class InterceptingStreamWriteExecutor(
        IStreamWriteExecutor inner,
        Action<IStreamWriteUnit> afterFirstOperation) : IStreamWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(
            Func<IStreamWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default) =>
            inner.ExecuteAsync(
                async (unit, token) =>
                {
                    T result = await operation(unit, token).ConfigureAwait(false);
                    afterFirstOperation(unit);
                    return result;
                },
                ct);
    }

    private static async Task<List<StreamEntry>> ReadEntriesAsync(
        SqliteEventStream stream,
        StreamSubscription subscription,
        long afterSeq,
        int expectedCount)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var collected = new List<StreamEntry>(expectedCount);

        await foreach (var batch in stream.SubscribeAsync(subscription, afterSeq, cts.Token))
        {
            if (batch.BehindRetentionFloor)
            {
                continue;
            }

            collected.AddRange(batch.Entries);
            if (collected.Count >= expectedCount)
            {
                break;
            }
        }

        return collected;
    }

    private static async Task<List<string>> ExplainAsync(
        SqliteConnection conn,
        string sql,
        IReadOnlyList<TopicKey> boundTopics)
    {
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "EXPLAIN QUERY PLAN " + sql;
        cmd.Parameters.AddWithValue("@ws", "ws:1");
        cmd.Parameters.AddWithValue("@after", 0L);
        cmd.Parameters.AddWithValue("@limit", 2000);
        for (int i = 0; i < boundTopics.Count; i++)
        {
            cmd.Parameters.AddWithValue("@t" + i.ToString(CultureInfo.InvariantCulture), boundTopics[i].Value);
        }

        var lines = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            lines.Add(reader.GetString(3));
        }

        return lines;
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new InvalidOperationException("Could not locate repository root containing Noe.slnx.");
    }

    private sealed class StreamHarness(
        string path,
        SqliteConnection writerConnection,
        TestStreamWriteExecutor writer,
        TestCommitNotifier notifier,
        SqliteEventStream stream,
        FakeTimeProvider clock) : IAsyncDisposable
    {
        public string Path => path;
        public SqliteConnection WriterConnection => writerConnection;
        public TestStreamWriteExecutor Writer => writer;
        public TestCommitNotifier Notifier => notifier;
        public SqliteEventStream Stream => stream;
        public FakeTimeProvider Clock => clock;

        public async ValueTask DisposeAsync()
        {
            await Writer.DisposeAsync();
            await WriterConnection.DisposeAsync();
        }
    }

    private sealed class MainDbHarness(
        string path,
        SqliteConnection writerConnection,
        TestMainWriteExecutor writer,
        TestCommitNotifier notifier) : IAsyncDisposable
    {
        public string Path => path;
        public SqliteConnection WriterConnection => writerConnection;
        public TestMainWriteExecutor Writer => writer;
        public TestCommitNotifier Notifier => notifier;

        public async ValueTask DisposeAsync()
        {
            await Writer.DisposeAsync();
            await WriterConnection.DisposeAsync();
        }
    }

    private sealed class TestWriteUnit(SqliteConnection connection, SqliteTransaction transaction) : IWriteUnit, IStreamWriteUnit
    {
        private readonly List<TopicKey> _topics = [];

        public DbConnection Connection => connection;
        public DbTransaction Transaction => transaction;
        public long PostCommitCommitSeq { get; set; }
        public IReadOnlyList<TopicKey> Topics => _topics;

        public void RegisterPostCommitTopic(TopicKey topic)
        {
            if (!_topics.Contains(topic))
            {
                _topics.Add(topic);
            }
        }
    }

    private sealed class TestStreamWriteExecutor(SqliteConnection connection, ICommitNotifier notifier)
        : IStreamWriteExecutor, IAsyncDisposable
    {
        private readonly SemaphoreSlim _gate = new(1, 1);
        private long _notifySeq;

        public async ValueTask<T> ExecuteAsync<T>(
            Func<IStreamWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            await _gate.WaitAsync(ct);
            try
            {
                using var tx = connection.BeginTransaction(deferred: false);
                var unit = new TestWriteUnit(connection, tx);
                T result;
                try
                {
                    result = await operation(unit, ct);
                    tx.Commit();
                }
                catch
                {
                    tx.Rollback();
                    throw;
                }

                if (unit.Topics.Count > 0)
                {
                    long seq = Interlocked.Increment(ref _notifySeq);
                    unit.PostCommitCommitSeq = seq;
                    notifier.Publish(unit.Topics.ToArray(), seq);
                }

                return result;
            }
            finally
            {
                _gate.Release();
            }
        }

        public ValueTask DisposeAsync()
        {
            _gate.Dispose();
            return ValueTask.CompletedTask;
        }
    }

    private sealed class TestMainWriteExecutor(SqliteConnection connection, ICommitNotifier notifier)
        : ISqliteWriteExecutor, IAsyncDisposable
    {
        private readonly SemaphoreSlim _gate = new(1, 1);

        public async ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            await _gate.WaitAsync(ct);
            try
            {
                using var tx = connection.BeginTransaction(deferred: false);
                var unit = new TestWriteUnit(connection, tx);
                T result;
                try
                {
                    result = await operation(unit, ct);
                    tx.Commit();
                }
                catch
                {
                    tx.Rollback();
                    throw;
                }

                if (unit.Topics.Count > 0 && unit.PostCommitCommitSeq > 0)
                {
                    notifier.Publish(unit.Topics.ToArray(), unit.PostCommitCommitSeq);
                }

                return result;
            }
            finally
            {
                _gate.Release();
            }
        }

        public ValueTask DisposeAsync()
        {
            _gate.Dispose();
            return ValueTask.CompletedTask;
        }
    }

    private sealed class TestCommitNotifier : ICommitNotifier
    {
        private readonly Lock _gate = new();
        private readonly Dictionary<TopicKey, long> _topicSeqs = [];
        private readonly List<Waiter> _waiters = [];
        private TaskCompletionSource _waiterRegistered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private int _publishCount;
        private int _waitCount;

        public int PublishCount => Volatile.Read(ref _publishCount);
        public int WaitCount => Volatile.Read(ref _waitCount);

        public Task WaitForWaiterAsync(CancellationToken ct)
        {
            Task waitTask;
            lock (_gate)
            {
                if (_waiters.Count > 0)
                {
                    return Task.CompletedTask;
                }

                waitTask = _waiterRegistered.Task;
            }

            return waitTask.WaitAsync(ct);
        }

        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq)
        {
            if (topics.IsEmpty)
                return;

            Interlocked.Increment(ref _publishCount);
            List<TaskCompletionSource<long>>? toWake = null;

            lock (_gate)
            {
                foreach (var topic in topics)
                {
                    if (!_topicSeqs.TryGetValue(topic, out long existing) || commitSeq > existing)
                    {
                        _topicSeqs[topic] = commitSeq;
                    }
                }

                for (int i = _waiters.Count - 1; i >= 0; i--)
                {
                    var waiter = _waiters[i];
                    if (commitSeq > waiter.AfterSeq && waiter.Topics.MatchesAny(topics))
                    {
                        toWake ??= [];
                        toWake.Add(waiter.Completion);
                        _waiters.RemoveAt(i);
                    }
                }
            }

            if (toWake is not null)
            {
                foreach (var tcs in toWake)
                {
                    tcs.TrySetResult(commitSeq);
                }
            }
        }

        public async ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct)
        {
            Interlocked.Increment(ref _waitCount);
            Waiter waiter;

            lock (_gate)
            {
                long maxMatchingSeq = 0;
                foreach (var (topic, seq) in _topicSeqs)
                {
                    if (seq > afterSeq && seq > maxMatchingSeq && topics.Matches(topic))
                    {
                        maxMatchingSeq = seq;
                    }
                }

                if (maxMatchingSeq > afterSeq)
                {
                    return maxMatchingSeq;
                }

                waiter = new Waiter(topics, afterSeq, new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously));
                _waiters.Add(waiter);
                _waiterRegistered.TrySetResult();
                _waiterRegistered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            }

            using var reg = ct.Register(static state =>
            {
                var (self, w, token) = ((TestCommitNotifier, Waiter, CancellationToken))state!;
                lock (self._gate)
                {
                    self._waiters.Remove(w);
                }

                w.Completion.TrySetCanceled(token);
            }, (this, waiter, ct));

            return await waiter.Completion.Task.ConfigureAwait(false);
        }

        private sealed record Waiter(TopicSet Topics, long AfterSeq, TaskCompletionSource<long> Completion);
    }
}
