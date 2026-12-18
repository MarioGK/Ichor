using System.Diagnostics;
using System.Threading.Channels;
using Microsoft.Data.Sqlite;
using Xunit.Abstractions;

namespace Noe.UnitTests.Spikes;

public sealed class F06SqliteSpikeTests(ITestOutputHelper output) : IDisposable
{
    private readonly DirectoryInfo directory = Directory.CreateTempSubdirectory("noe-f06-");
    private static bool Benchmark => Environment.GetEnvironmentVariable("NOE_F06_BENCH") == "1";

    public void Dispose() => directory.Delete(recursive: true);

    private SqliteConnection Open(string file, bool full = true, bool incremental = true)
    {
        string path = Path.Combine(directory.FullName, file);
        bool create = !File.Exists(path);
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Pooling = false
        }.ToString());
        db.Open();
        if (create)
            Execute(db, $"""
                PRAGMA page_size=4096;
                PRAGMA auto_vacuum={(incremental ? "INCREMENTAL" : "NONE")};
                PRAGMA journal_mode=WAL;
                """);
        Execute(db, $"""
            PRAGMA synchronous={(full ? "FULL" : "NORMAL")};
            PRAGMA busy_timeout=5000;
            PRAGMA foreign_keys=ON;
            PRAGMA temp_store=MEMORY;
            PRAGMA cache_size=-65536;
            PRAGMA mmap_size=268435456;
            PRAGMA checkpoint_fullfsync=ON;
            PRAGMA journal_size_limit=134217728;
            PRAGMA optimize=0x10002;
            """);
        Assert.Equal("wal", Scalar(db, "PRAGMA journal_mode"));
        Assert.Equal(full ? 2L : 1L, Scalar(db, "PRAGMA synchronous"));
        return db;
    }

    private static void Execute(SqliteConnection db, string sql, SqliteTransaction? transaction = null)
    {
        using var command = new SqliteCommand(sql, db, transaction);
        command.ExecuteNonQuery();
    }

    private static object? Scalar(SqliteConnection db, string sql)
    {
        using var command = new SqliteCommand(sql, db);
        return command.ExecuteScalar();
    }

    private const string QueueSchema = """
        CREATE TABLE queue_items (
            id INTEGER PRIMARY KEY, seq INTEGER NOT NULL, queue_name TEXT NOT NULL,
            lane TEXT NOT NULL DEFAULT 'default', priority INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','leased','done','dead','cancelled')),
            ordering_key TEXT, idempotency_key TEXT, payload_json TEXT NOT NULL, payload_digest BLOB NOT NULL,
            visible_at_ms INTEGER NOT NULL, lease_owner TEXT, lease_token INTEGER, lease_expires_ms INTEGER,
            attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 8, last_error TEXT,
            authority_term INTEGER NOT NULL DEFAULT 0, actor_user_id TEXT, run_as TEXT, correlation_id TEXT,
            created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX ix_queue_dispatch ON queue_items
          (queue_name, status, lane, visible_at_ms, priority DESC, seq)
          WHERE status IN ('ready','leased');
        CREATE INDEX ix_queue_group_head ON queue_items (queue_name, ordering_key, seq)
          WHERE ordering_key IS NOT NULL AND status IN ('ready','leased');
        CREATE INDEX ix_queue_lease_expiry ON queue_items (lease_expires_ms) WHERE status='leased';
        CREATE UNIQUE INDEX ux_queue_idem ON queue_items (queue_name, idempotency_key)
          WHERE idempotency_key IS NOT NULL;
        """;

    private const string DispatchFix = """
        DROP INDEX ix_queue_dispatch;
        CREATE INDEX ix_queue_dispatch ON queue_items
          (queue_name, lane, priority DESC, seq, visible_at_ms, ordering_key) WHERE status='ready';
        CREATE INDEX ix_queue_leased ON queue_items (queue_name, ordering_key)
          WHERE status='leased' AND ordering_key IS NOT NULL;
        """;

    private const string StreamSchema = """
        CREATE TABLE stream_events (
            stream_seq INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL,
            workspace_id TEXT NOT NULL, project_id TEXT, thread_id TEXT, kind TEXT NOT NULL,
            payload_json TEXT NOT NULL, source_db TEXT, source_rev INTEGER, revision INTEGER,
            created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX ix_stream_topic_seq ON stream_events (topic, stream_seq);
        CREATE INDEX ix_stream_ws_seq ON stream_events (workspace_id, stream_seq);
        CREATE INDEX ix_stream_created ON stream_events (created_at_ms);
        CREATE UNIQUE INDEX ux_stream_source ON stream_events (source_db, source_rev)
          WHERE source_rev IS NOT NULL;
        """;

    private const string Dequeue = """
        UPDATE queue_items SET status='leased', lease_owner='worker', lease_token=42,
          lease_expires_ms=110, attempts=attempts+1, updated_at_ms=10
        WHERE id IN (
          SELECT q.id FROM queue_items AS q
          WHERE q.queue_name='jobs' AND q.status='ready' AND q.lane='default' AND q.visible_at_ms<=10
            AND (q.ordering_key IS NULL OR (
              NOT EXISTS (SELECT 1 FROM queue_items AS l
                          WHERE l.queue_name=q.queue_name AND l.ordering_key=q.ordering_key
                            AND l.status='leased')
              AND q.seq=(SELECT MIN(h.seq) FROM queue_items AS h
                         WHERE h.queue_name=q.queue_name AND h.ordering_key=q.ordering_key
                           AND h.status IN ('ready','leased'))))
          ORDER BY q.priority DESC, q.seq LIMIT @batch)
        RETURNING *;
        """;

    private const string Replay = """
        SELECT stream_seq, topic, kind, payload_json, revision FROM stream_events
        WHERE stream_seq>@after AND workspace_id=@ws AND topic IN (@first,@second)
        ORDER BY stream_seq LIMIT 2000;
        """;

    private void Explain(SqliteConnection db, string sql, params string[] searches)
    {
        using var command = new SqliteCommand("EXPLAIN QUERY PLAN " + sql, db);
        command.Parameters.AddWithValue("@batch", 2);
        command.Parameters.AddWithValue("@after", 1);
        command.Parameters.AddWithValue("@ws", "ws");
        command.Parameters.AddWithValue("@first", "a");
        command.Parameters.AddWithValue("@second", "b");
        command.Parameters.AddWithValue("@topics", "[\"a\",\"b\"]");
        command.Parameters.AddWithValue("@key", "key-1");
        using var reader = command.ExecuteReader();
        var details = new List<string>();
        while (reader.Read())
            details.Add(reader.GetString(3));
        output.WriteLine(string.Join(Environment.NewLine, details));
        if (searches.Length > 0)
        {
            Assert.DoesNotContain(details, line => line.Contains("SCAN "));
            Assert.DoesNotContain(details, line => line.Contains("TEMP B-TREE"));
            foreach (var search in searches)
                Assert.Contains(details, line => line.StartsWith("SEARCH " + search));
        }
    }

    [Fact]
    public void Dequeue_searches_live_rows_and_leases_only_eligible_heads()
    {
        using var db = Open("noe.db");
        output.WriteLine($"SQLite {Scalar(db, "SELECT sqlite_version()")}, " +
            $"UPDATE_DELETE_LIMIT={Scalar(db, "SELECT sqlite_compileoption_used('ENABLE_UPDATE_DELETE_LIMIT')")}");
        Execute(db, QueueSchema);
        Execute(db, """
            WITH seed(seq,priority,grp,status,due,lane) AS (VALUES
              (1,1,'a','ready',0,'default'), (2,9,'a','ready',0,'default'),
              (3,5,NULL,'ready',0,'default'), (4,9,NULL,'ready',11,'default'),
              (5,0,'b','leased',0,'default'), (6,9,'b','ready',0,'default'),
              (7,9,NULL,'ready',0,'other'), (8,1,NULL,'ready',0,'default'))
            INSERT INTO queue_items(seq,queue_name,priority,ordering_key,status,visible_at_ms,lane,
                                    payload_json,payload_digest,created_at_ms,updated_at_ms)
            SELECT seq,'jobs',priority,grp,status,due,lane,'{}',zeroblob(32),0,0 FROM seed;
            """);
        Explain(db, Dequeue);
        Execute(db, DispatchFix);
        Explain(db, Dequeue, "queue_items USING INTEGER PRIMARY KEY", "q USING COVERING INDEX ix_queue_dispatch",
            "h USING INDEX ix_queue_group_head", "l USING COVERING INDEX ix_queue_leased");
        Explain(db, "SELECT * FROM queue_items WHERE queue_name='jobs' AND idempotency_key=@key",
            "queue_items USING INDEX ux_queue_idem");

        long[] Lease()
        {
            using var command = new SqliteCommand(Dequeue, db);
            command.Parameters.AddWithValue("@batch", 2);
            using var reader = command.ExecuteReader();
            var rows = new List<long>();
            while (reader.Read())
            {
                Assert.Equal("leased", reader["status"]);
                Assert.Equal(42L, reader["lease_token"]);
                Assert.Equal(1L, reader["attempts"]);
                rows.Add((long)reader["seq"]);
            }
            return rows.Order().ToArray();
        }

        Assert.Equal([1L, 3L], Lease());
        Assert.Equal([8L], Lease());
        Assert.Empty(Lease());
    }

    [Fact]
    public void Replay_searches_by_workspace_and_cursor()
    {
        using var db = Open("noe-stream.db", full: false);
        Execute(db, StreamSchema);
        Explain(db, Replay.Replace("@first,@second", "SELECT value FROM json_each(@topics)"));
        Explain(db, Replay, "stream_events USING INDEX ix_stream_ws_seq");
        Execute(db, """
            INSERT INTO stream_events(topic,workspace_id,kind,payload_json,created_at_ms) VALUES
              ('a','ws','status','{}',1),('b','ws','status','{}',2),('a','other','status','{}',3),
              ('c','ws','status','{}',4),('a','ws','status','{}',5);
            """);
        using var command = new SqliteCommand(Replay, db);
        command.Parameters.AddWithValue("@after", 1);
        command.Parameters.AddWithValue("@ws", "ws");
        command.Parameters.AddWithValue("@first", "a");
        command.Parameters.AddWithValue("@second", "b");
        using var reader = command.ExecuteReader();
        var ids = new List<long>();
        while (reader.Read())
            ids.Add(reader.GetInt64(0));
        Assert.Equal([2L, 5L], ids);
    }

    [Fact]
    public void Incremental_vacuum_persists_but_converting_none_requires_rebuild()
    {
        using (var db = Open("new.db"))
            Execute(db, "CREATE TABLE t(id INTEGER PRIMARY KEY)");
        using (var db = Open("new.db"))
            Assert.Equal(2L, Scalar(db, "PRAGMA auto_vacuum"));

        using var existing = Open("old.db", incremental: false);
        Execute(existing, "CREATE TABLE t(id INTEGER PRIMARY KEY); INSERT INTO t VALUES(1)");
        Execute(existing, "PRAGMA auto_vacuum=INCREMENTAL");
        Assert.Equal(0L, Scalar(existing, "PRAGMA auto_vacuum"));
        Execute(existing, "VACUUM");
        Assert.Equal(2L, Scalar(existing, "PRAGMA auto_vacuum"));
        Assert.Equal(1L, Scalar(existing, "SELECT id FROM t"));
    }

    [Fact]
    public void Committed_outbox_survives_projector_restart_and_duplicate_delivery()
    {
        const string change = """
            INSERT INTO cards VALUES(1,'published');
            INSERT INTO ui_outbox(payload) SELECT body FROM cards WHERE id=1;
            """;
        using (var db = Open("noe.db"))
        {
            Execute(db, """
                CREATE TABLE cards(id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;
                CREATE TABLE ui_outbox(id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL) STRICT;
                """);
            using (var tx = db.BeginTransaction())
            {
                Execute(db, change, tx);
                tx.Rollback();
            }
            Assert.Equal(0L, Scalar(db, "SELECT count(*) FROM cards"));
            Assert.Equal(0L, Scalar(db, "SELECT count(*) FROM ui_outbox"));
            using var commit = db.BeginTransaction();
            Execute(db, change, commit);
            commit.Commit();
        }

        int Project(SqliteConnection stream)
        {
            using var source = Open("noe.db");
            using var read = new SqliteCommand("SELECT id,payload FROM ui_outbox", source);
            using var row = read.ExecuteReader();
            Assert.True(row.Read());
            using var write = new SqliteCommand("""
                INSERT INTO stream_events(topic,workspace_id,kind,payload_json,source_db,source_rev,created_at_ms)
                VALUES ('a','ws','card.upsert',json_object('body',@body),'noe',@id,1)
                ON CONFLICT(source_db,source_rev) WHERE source_rev IS NOT NULL DO NOTHING;
                """, stream);
            write.Parameters.AddWithValue("@id", row.GetInt64(0));
            write.Parameters.AddWithValue("@body", row.GetString(1));
            return write.ExecuteNonQuery();
        }

        using (var stream = Open("noe-stream.db", full: false))
        {
            Execute(stream, StreamSchema);
            Assert.Equal(1, Project(stream));
        }
        using var restarted = Open("noe-stream.db", full: false);
        Assert.Equal(0, Project(restarted));
        Assert.Equal(1L, Scalar(restarted, "SELECT count(*) FROM stream_events"));
        Assert.Equal("published", Scalar(restarted, "SELECT json_extract(payload_json,'$.body') FROM stream_events"));
        Execute(restarted, "DELETE FROM stream_events");
        Assert.Equal(1, Project(restarted));
        Assert.True((long)Scalar(restarted, "SELECT stream_seq FROM stream_events WHERE source_rev=1")! > 1);
    }

    private static SqliteCommand PrepareWrite(SqliteConnection db, bool stream)
    {
        var command = new SqliteCommand(stream ? """
            INSERT INTO stream_events(topic,workspace_id,kind,payload_json,revision,created_at_ms)
            VALUES ('a','ws','token.delta',@payload,@seq,1)
            """ : """
            INSERT INTO queue_items(seq,queue_name,ordering_key,idempotency_key,payload_json,payload_digest,
                                    visible_at_ms,created_at_ms,updated_at_ms)
            VALUES (@seq,'jobs','group-'||(@seq%100),'key-'||@seq,@payload,@digest,1,1,1)
            ON CONFLICT(queue_name,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
            RETURNING *
            """, db);
        var payload = "{\"text\":\"" + new string('x', 128) + "\"}";
        command.Parameters.Add("@seq", SqliteType.Integer);
        command.Parameters.AddWithValue("@payload", payload);
        if (!stream)
            command.Parameters.AddWithValue("@digest",
                System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(payload)));
        command.Prepare();
        return command;
    }

    private static void Write(SqliteCommand command, SqliteTransaction tx, long seq)
    {
        command.Transaction = tx;
        command.Parameters["@seq"].Value = seq;
        // ExecuteNonQuery drains RETURNING without materializing a domain object.
        if (command.ExecuteNonQuery() != 1)
            throw new InvalidOperationException("Expected one inserted row.");
    }

    private static string Percentiles(long[] ticks)
    {
        Array.Sort(ticks);
        double Micros(int p) => ticks[(int)Math.Ceiling(ticks.Length * p / 100d) - 1] * 1e6 / Stopwatch.Frequency;
        return FormattableString.Invariant($"{Micros(50):F2}/{Micros(95):F2}/{Micros(99):F2}");
    }

    [Fact]
    public void Single_writer_group_commit()
    {
        int batches = Benchmark ? 128 : 2;
        foreach (var (name, full, stream) in new[] {
            ("queue-full", true, false), ("queue-normal", false, false), ("stream-normal", false, true) })
        foreach (int size in new[] { 1, 16, 64, 256 })
        {
            using var db = Open($"{name}-{size}.db", full);
            Execute(db, stream ? StreamSchema : QueueSchema + DispatchFix);
            using var insert = PrepareWrite(db, stream);
            long seq = 0;
            var elapsed = new long[batches];
            var commits = new long[batches];
            long start = 0;
            for (int i = Benchmark ? -8 : -1; i < batches; i++)
            {
                long begin = Stopwatch.GetTimestamp();
                if (i == 0)
                    start = begin;
                using var tx = db.BeginTransaction(deferred: false);
                for (int j = 0; j < size; j++)
                    Write(insert, tx, ++seq);
                long beforeCommit = Stopwatch.GetTimestamp();
                tx.Commit();
                long end = Stopwatch.GetTimestamp();
                if (i >= 0)
                {
                    elapsed[i] = end - begin;
                    commits[i] = end - beforeCommit;
                }
            }
            double rate = size * batches / Stopwatch.GetElapsedTime(start).TotalSeconds;
            Assert.Equal(seq, Scalar(db, stream ? "SELECT count(*) FROM stream_events" : "SELECT count(*) FROM queue_items"));
            output.WriteLine($"{name} {size} {rate:F0} rows/s, batch us {Percentiles(elapsed)}, commit us {Percentiles(commits)}");
        }
    }

    // One hot topic, one publisher. Capturing the watermark and next signal together
    // makes a racing subscriber see either the completed signal or the new watermark.
    private sealed class CommitNotifier
    {
        private sealed record State(long Seq, long Committed)
        {
            public TaskCompletionSource<(long Seq, long Committed)> Next { get; } =
                new(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        private State state = new(0, 0);

        public Task<(long Seq, long Committed)> WaitAsync(long after)
        {
            var current = Volatile.Read(ref state);
            return current.Seq > after ? Task.FromResult((current.Seq, current.Committed)) : current.Next.Task;
        }

        public void Publish(long seq, long committed) =>
            Interlocked.Exchange(ref state, new State(seq, committed)).Next.SetResult((seq, committed));
    }

    [Fact]
    public async Task CommitNotifier_wakes_waiters_only_after_group_commit()
    {
        const int fanout = 4;
        int rounds = Benchmark ? 512 : 4;
        using var db = Open("noe.db");
        Execute(db, QueueSchema + DispatchFix);
        using var insert = PrepareWrite(db, stream: false);
        var notifier = new CommitNotifier();
        var pending = Channel.CreateBounded<TaskCompletionSource>(new BoundedChannelOptions(4096) { SingleReader = true });
        var wake = new List<long>();
        var ack = new List<long>();
        long seq = 0;

        async Task<long> Produce()
        {
            var receipt = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            long start = Stopwatch.GetTimestamp();
            await pending.Writer.WriteAsync(receipt);
            await receipt.Task;
            return Stopwatch.GetTimestamp() - start;
        }

        async Task<long> Consume(long after)
        {
            var tick = await notifier.WaitAsync(after);
            long latency = Stopwatch.GetTimestamp() - tick.Committed;
            Assert.Equal(after + fanout, tick.Seq);
            return latency;
        }

        void CommitBatch(TaskCompletionSource[] receipts)
        {
            using var tx = db.BeginTransaction(deferred: false);
            try
            {
                for (int j = 0; j < receipts.Length; j++)
                    Write(insert, tx, seq + j + 1);
                tx.Commit();
            }
            catch (SqliteException error)
            {
                tx.Rollback();
                foreach (var receipt in receipts)
                    receipt.SetException(error);
                return;
            }
            long committed = Stopwatch.GetTimestamp();
            seq += receipts.Length;
            foreach (var receipt in receipts)
                receipt.SetResult();
            notifier.Publish(seq, committed);
        }

        var first = notifier.WaitAsync(0);
        Execute(db, """
            CREATE TEMP TRIGGER fail_second BEFORE INSERT ON queue_items WHEN NEW.seq=2
            BEGIN SELECT RAISE(ABORT,'injected failure'); END;
            """);
        TaskCompletionSource[] rejected = [new(), new()];
        CommitBatch(rejected);
        foreach (var receipt in rejected)
        {
            var error = await Assert.ThrowsAsync<SqliteException>(() => receipt.Task);
            Assert.Equal(19, error.SqliteErrorCode);
        }
        Assert.Equal(0L, Scalar(db, "SELECT count(*) FROM queue_items"));
        Assert.False(first.IsCompleted);
        Execute(db, "DROP TRIGGER fail_second");
        for (int i = Benchmark ? -16 : -1; i < rounds; i++)
        {
            var consumers = Enumerable.Range(0, fanout).Select(_ => Consume(seq)).ToArray();
            var producers = Enumerable.Range(0, fanout).Select(_ => Task.Run(Produce)).ToArray();
            var receipts = new TaskCompletionSource[fanout];
            for (int j = 0; j < fanout; j++)
                receipts[j] = await pending.Reader.ReadAsync();

            CommitBatch(receipts);

            var wakes = await Task.WhenAll(consumers);
            var acks = await Task.WhenAll(producers);
            if (i >= 0)
            {
                wake.AddRange(wakes);
                ack.AddRange(acks);
            }
        }
        Assert.Equal(seq, (await notifier.WaitAsync(seq - 1)).Seq);
        Assert.Equal(seq, Scalar(db, "SELECT count(*) FROM queue_items"));
        output.WriteLine($"Samples {wake.Count}, wake us {Percentiles(wake.ToArray())}, ack us {Percentiles(ack.ToArray())}");
    }
}
