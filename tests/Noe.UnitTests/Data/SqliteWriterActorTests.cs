using System.Data.Common;
using System.Diagnostics;
using System.Diagnostics.Metrics;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;
using Xunit.Abstractions;

namespace Noe.UnitTests.Data;

public sealed class SqliteWriterActorTests(ITestOutputHelper output) : IDisposable
{
    private static readonly TopicKey Jobs = new("queue.jobs");
    private static readonly TopicKey Failed = new("queue.failed");
    private static readonly TopicKey Other = new("stream.delta");
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-d04-");
    private string Database => Path.Combine(_directory.FullName, "noe.db");
    public void Dispose() => _directory.Delete(recursive: true);

    [Fact]
    public async Task Services_share_one_notifier_but_own_independent_writers_and_read_pools()
    {
        await using var provider = new ServiceCollection().AddNoeSqliteWriters(_directory.FullName).BuildServiceProvider();
        var main = provider.GetRequiredService<MainSqliteWriterActor>();
        var stream = provider.GetRequiredService<StreamSqliteWriterActor>();
        var notifier = provider.GetRequiredService<ICommitNotifier>();
        Assert.Same(main, provider.GetRequiredService<ISqliteWriteExecutor>());
        Assert.Same(stream, provider.GetRequiredService<IStreamWriteExecutor>());
        Assert.Same(notifier, provider.GetRequiredService<CommitNotifier>());

        foreach (var writer in new SqliteWriterActor[] { main, stream })
        {
            await writer.RunWithBarrierAsync((db, _) =>
            {
                Assert.Equal(4096L, Scalar(db, "PRAGMA page_size"));
                Assert.Equal(2L, Scalar(db, "PRAGMA auto_vacuum"));
                Assert.False(SqlitePragmaConfigurator.NeedsVacuumForIncremental(db));
                Assert.Equal("wal", Scalar(db, "PRAGMA journal_mode"));
                Assert.Equal(writer == main ? 2L : 1L, Scalar(db, "PRAGMA synchronous"));
                Assert.Equal(5000L, Scalar(db, "PRAGMA busy_timeout"));
                Assert.Equal(1L, Scalar(db, "PRAGMA foreign_keys"));
                Assert.Equal(2L, Scalar(db, "PRAGMA temp_store"));
                Assert.Equal(-65536L, Scalar(db, "PRAGMA cache_size"));
                Assert.Equal(268435456L, Scalar(db, "PRAGMA mmap_size"));
                Assert.Equal(1L, Scalar(db, "PRAGMA checkpoint_fullfsync"));
                Assert.Equal(134217728L, Scalar(db, "PRAGMA journal_size_limit"));
                return ValueTask.CompletedTask;
            });
        }

        await main.ExecuteAsync((unit, _) =>
        {
            Execute(unit.Connection, "CREATE TABLE main_only(id);", unit.Transaction);
            unit.RegisterPostCommitTopic(Jobs);
            return ValueTask.FromResult(1);
        });

        await main.RunWithBarrierAsync(async (_, ct) =>
        {
            long previous = await notifier.WaitAsync(TopicSet.All, 0, ct);
            var updated = notifier.WaitAsync(TopicSet.All, previous, ct).AsTask();
            await stream.ExecuteAsync((unit, _) =>
            {
                Execute(unit.Connection, "CREATE TABLE stream_only(id);", unit.Transaction);
                unit.RegisterPostCommitTopic(Other);
                return ValueTask.FromResult(1);
            }, ct);
            Assert.True(await updated.WaitAsync(Timeout, ct) > previous);
        });

        await using var mainReader = await provider.GetRequiredService<SqliteReadConnectionPool>().OpenAsync();
        await using var streamReader = await provider.GetRequiredKeyedService<SqliteReadConnectionPool>(
            NoeDataWritersServiceCollectionExtensions.StreamDatabase).OpenAsync();
        Assert.Equal("main_only", Scalar(mainReader, "SELECT name FROM sqlite_schema WHERE type='table'"));
        Assert.Equal("stream_only", Scalar(streamReader, "SELECT name FROM sqlite_schema WHERE type='table'"));
    }

    [Fact]
    public void Legacy_none_database_reports_vacuum_requirement_and_preserves_rows()
    {
        using var db = OpenExternal();
        Execute(db, "PRAGMA auto_vacuum=NONE; CREATE TABLE legacy(id); INSERT INTO legacy VALUES(7);");
        SqlitePragmaConfigurator.InitializeDatabase(db);
        var pragmas = new SqlitePragmaConfigurator(new() { CacheSizeMb = 4, MmapSizeMb = 8, JournalSizeLimitMb = 16 });
        pragmas.ConfigureWriter(db, migration: true);
        Assert.Equal(1L, Scalar(db, "PRAGMA temp_store"));
        Assert.Equal(-4096L, Scalar(db, "PRAGMA cache_size"));
        Assert.Equal(8388608L, Scalar(db, "PRAGMA mmap_size"));
        Assert.Equal(16777216L, Scalar(db, "PRAGMA journal_size_limit"));
        Assert.True(SqlitePragmaConfigurator.NeedsVacuumForIncremental(db));
        Execute(db, "PRAGMA auto_vacuum=INCREMENTAL; VACUUM;");
        Assert.False(SqlitePragmaConfigurator.NeedsVacuumForIncremental(db));
        Assert.Equal(7L, Scalar(db, "SELECT id FROM legacy"));
    }

    [Fact]
    public async Task Concurrent_producers_share_commits_and_only_publish_visible_rows_once_per_batch()
    {
        const int count = 128;
        var notifier = new ObservedCommits();
        await using var writer = new MainSqliteWriterActor(Database, notifier);
        await CreateItemsAsync(writer);
        await using var pool = new SqliteReadConnectionPool(Database);
        await using var reader = await pool.OpenAsync();
        notifier.ReadCount = () => (long)Scalar(reader, "SELECT count(*) FROM items")!;

        var release = NewGate();
        var barrier = writer.RunWithBarrierAsync(async (_, _) => await release.Task.WaitAsync(Timeout));
        var writes = new Task<(int Id, IWriteUnit Unit)>[count];
        try
        {
            await Task.WhenAll(Enumerable.Range(0, count).Select(id => Task.Run(() =>
            {
                writes[id] = writer.ExecuteAsync((unit, _) =>
                {
                    Insert(unit, id);
                    unit.RegisterPostCommitTopic(Jobs);
                    unit.RegisterPostCommitTopic(Jobs);
                    return ValueTask.FromResult((id, unit));
                }).AsTask();
            })));
            Assert.All(writes, task => Assert.False(task.IsCompleted));
        }
        finally
        {
            release.SetResult();
        }

        await barrier;
        var results = await Task.WhenAll(writes).WaitAsync(Timeout);
        await DrainAsync(writer);
        Assert.Equal(Enumerable.Range(0, count), results.Select(r => r.Id));
        var groups = results.GroupBy(r => r.Unit.PostCommitCommitSeq).OrderBy(g => g.Key).ToArray();
        Assert.InRange(groups.Length, 8, count - 1);
        Assert.Equal(groups.Length, writer.Metrics.TotalBatches);
        Assert.Equal(count, writer.Metrics.TotalItems);
        Assert.Equal(groups[^1].Key, writer.Metrics.LastCommitSeq);
        Assert.Equal(groups.Length, notifier.Published.Count);
        long committed = 0;
        foreach (var (group, published) in groups.Zip(notifier.Published))
        {
            Assert.InRange(group.Count(), 1, 16);
            committed += group.Count();
            Assert.Equal(group.Key, published.Seq);
            Assert.Equal(committed, published.VisibleRows);
            Assert.Equal(Jobs, Assert.Single(published.Topics));
        }
    }

    [Fact]
    public async Task Savepoint_discards_only_the_failed_items_rows_and_topics()
    {
        var notifier = new ObservedCommits();
        await using var writer = new MainSqliteWriterActor(Database, notifier, new() { TimeProvider = new FakeTimeProvider() });
        await CreateItemsAsync(writer);
        var release = NewGate();
        var barrier = writer.RunWithBarrierAsync(async (_, _) => await release.Task.WaitAsync(Timeout));
        DbTransaction? failedTransaction = null;
        var first = InsertAsync(writer, 1);
        var failed = writer.ExecuteAsync<int>((unit, _) =>
        {
            failedTransaction = unit.Transaction;
            unit.RegisterPostCommitTopic(Failed);
            Insert(unit, 2);
            throw new InvalidOperationException("Reject after insert");
        }).AsTask();
        var last = InsertAsync(writer, 3);
        release.SetResult();
        await barrier;
        var successful = await first;
        await Assert.ThrowsAsync<InvalidOperationException>(() => failed);
        var sibling = await last;
        await DrainAsync(writer);
        Assert.Same(successful.Transaction, failedTransaction);
        Assert.Same(successful.Transaction, sibling.Transaction);
        Assert.Equal(Jobs, Assert.Single(Assert.Single(notifier.Published).Topics));
        using var db = OpenExternal();
        Assert.Equal("1,3", Scalar(db, "SELECT group_concat(id ORDER BY id) FROM items"));
    }

    [Fact]
    public async Task Failed_commit_faults_every_receipt_publishes_nothing_and_recovers()
    {
        var notifier = new ObservedCommits();
        await using var writer = new MainSqliteWriterActor(Database, notifier, new() { TimeProvider = new FakeTimeProvider() });
        await writer.ExecuteAsync((unit, _) =>
        {
            Execute(unit.Connection, """
                CREATE TABLE parent(id INTEGER PRIMARY KEY);
                CREATE TABLE items(id INTEGER PRIMARY KEY REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
                INSERT INTO parent VALUES(1);
                """, unit.Transaction);
            return ValueTask.FromResult(0);
        });
        long previous = writer.Metrics.LastCommitSeq;
        var release = NewGate();
        var barrier = writer.RunWithBarrierAsync(async (_, _) => await release.Task.WaitAsync(Timeout));
        var valid = InsertAsync(writer, 1);
        var invalid = InsertAsync(writer, 2);
        release.SetResult();
        await barrier;
        foreach (var task in new[] { valid, invalid })
        {
            var error = await Assert.ThrowsAsync<SqliteException>(() => task);
            Assert.Equal(19, error.SqliteErrorCode);
        }
        await DrainAsync(writer);
        Assert.Equal(1, writer.Metrics.Rollbacks);
        Assert.Equal(previous, writer.Metrics.LastCommitSeq);
        Assert.Empty(notifier.Published);
        using var db = OpenExternal();
        Assert.Equal(0L, Scalar(db, "SELECT count(*) FROM items"));
        await InsertAsync(writer, 1);
        await DrainAsync(writer);
        Assert.Single(notifier.Published);
        Assert.Equal(1L, Scalar(db, "SELECT count(*) FROM items"));
    }

    [Fact]
    public async Task Exact_union_prefix_and_global_waits_handle_late_and_out_of_order_publishers()
    {
        using var timeout = new CancellationTokenSource(Timeout);
        var notifier = new CommitNotifier();
        var exact = TopicSet.From(Jobs);
        var union = TopicSet.From(Jobs, Failed);
        var wildcard = TopicSet.From(new TopicKey("queue.*"));
        var mixed = TopicSet.From(new TopicKey("elsewhere"), new TopicKey("queue.*"));
        var sets = new[] { exact, union, wildcard, mixed };
        var waiting = sets.Select(set => notifier.WaitAsync(set, 0, timeout.Token).AsTask()).ToArray();
        var all = notifier.WaitAsync(TopicSet.All, 0, timeout.Token);
        notifier.Publish([Other], 12);
        Assert.Equal(12, await all);
        Assert.All(waiting, task => Assert.False(task.IsCompleted));

        notifier.Publish([Jobs], 10);
        Assert.All(await Task.WhenAll(waiting), seq => Assert.Equal(10, seq));
        foreach (var set in sets)
        {
            var late = notifier.WaitAsync(set, 9, timeout.Token);
            Assert.True(late.IsCompletedSuccessfully);
            Assert.Equal(10, await late);
        }
        Assert.Equal(12, await notifier.WaitAsync(TopicSet.All, 11, timeout.Token));
        var next = notifier.WaitAsync(exact, 10, timeout.Token).AsTask();
        notifier.Publish([Jobs], 8);
        notifier.Publish([Failed], 13);
        Assert.Equal(13, await notifier.WaitAsync(union, 10, timeout.Token));
        Assert.False(next.IsCompleted);
        notifier.Publish([Jobs], 14);
        Assert.Equal(14, await next);
    }

    [Fact]
    public async Task Thousands_of_cancelled_waits_leave_the_shared_signals_usable()
    {
        var notifier = new CommitNotifier();
        notifier.Publish([Jobs], 1);
        using var cancel = new CancellationTokenSource();
        var sets = new[] { TopicSet.From(Jobs), TopicSet.From(Jobs, Other), TopicSet.From(new TopicKey("queue.*")), TopicSet.All, TopicSet.Empty };
        var waits = Enumerable.Range(0, 5000)
            .Select(i => notifier.WaitAsync(sets[i % sets.Length], 1, cancel.Token).AsTask()).ToArray();
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => Task.WhenAll(waits));
        Assert.All(waits, task => Assert.True(task.IsCanceled));
        var live = notifier.WaitAsync(TopicSet.From(Jobs), 1).AsTask();
        notifier.Publish([Jobs], 2);
        Assert.Equal(2, await live.WaitAsync(Timeout));
    }

    [Fact]
    public async Task Lock_file_prevents_a_second_writer_and_releases_on_shutdown()
    {
        await using (var first = new MainSqliteWriterActor(Database, new CommitNotifier()))
        {
            var error = Assert.Throws<IOException>(() => new MainSqliteWriterActor(Database, new CommitNotifier()));
            Assert.Contains(Database + ".lock", error.Message);
        }
        var owner = await File.ReadAllTextAsync(Database + ".lock");
        Assert.Contains($"pid={Environment.ProcessId}", owner);
        Assert.Contains(Environment.MachineName, owner);
        Assert.Contains("started=", owner);
        await using var second = new MainSqliteWriterActor(Database, new CommitNotifier());
        await CreateItemsAsync(second);
    }

    [Fact]
    public async Task Read_pool_sees_committed_rows_during_a_write_and_rejects_mutations()
    {
        await using var writer = new MainSqliteWriterActor(Database, new CommitNotifier());
        await CreateItemsAsync(writer);
        await InsertAsync(writer, 1);
        await using var pool = new SqliteReadConnectionPool(Database);
        var inTransaction = NewGate();
        var release = NewGate();
        var pending = writer.ExecuteAsync(async (unit, _) =>
        {
            Insert(unit, 2);
            inTransaction.SetResult();
            await release.Task.WaitAsync(Timeout);
            return 2;
        }).AsTask();

        try
        {
            await inTransaction.Task.WaitAsync(Timeout);
            await using var reader = await pool.OpenAsync();
            Assert.Equal(SqliteOpenMode.ReadOnly, new SqliteConnectionStringBuilder(reader.ConnectionString).Mode);
            Assert.Equal(1L, Scalar(reader, "PRAGMA query_only"));
            Assert.Equal(5000L, Scalar(reader, "PRAGMA busy_timeout"));
            Assert.Equal(1L, Scalar(reader, "SELECT count(*) FROM items"));
            var error = Assert.Throws<SqliteException>(() => Execute(reader, "INSERT INTO items VALUES(3)"));
            Assert.Equal(8, error.SqliteErrorCode);
            Execute(reader, "PRAGMA query_only=OFF;");
        }
        finally
        {
            release.SetResult();
        }
        Assert.Equal(2, await pending);
        await using var next = await pool.OpenAsync();
        Assert.Equal(1L, Scalar(next, "PRAGMA query_only"));
        Assert.Equal(2L, Scalar(next, "SELECT count(*) FROM items"));
    }

    [Fact]
    public async Task Writer_histograms_and_in_process_wakeup_latency()
    {
        long committedAt = 0;
        int queued = 0, batches = 0;
        using var listener = new MeterListener();
        listener.InstrumentPublished = static (instrument, observer) =>
        {
            if (instrument.Meter.Name == "Noe.Data.Writers")
                observer.EnableMeasurementEvents(instrument);
        };
        listener.SetMeasurementEventCallback<double>((instrument, _, _, _) =>
        {
            if (instrument.Name == "noe.db.writer.commit_ms")
                Interlocked.Exchange(ref committedAt, Stopwatch.GetTimestamp());
            if (instrument.Name == "noe.db.writer.queue_ms")
                Interlocked.Increment(ref queued);
        });
        listener.SetMeasurementEventCallback<int>((instrument, size, _, _) =>
        {
            if (instrument.Name == "noe.db.writer.batch_size" && size == 1)
                Interlocked.Increment(ref batches);
        });
        listener.Start();

        var notifier = new CommitNotifier();
        await using var writer = new MainSqliteWriterActor(Database, notifier);
        await CreateItemsAsync(writer);
        using var timeout = new CancellationTokenSource(Timeout);
        var topics = TopicSet.From(Jobs);
        var samples = new double[128];
        long after = 0;
        for (int i = -16; i < samples.Length; i++)
        {
            var waiting = notifier.WaitAsync(topics, after, timeout.Token);
            var receipt = InsertAsync(writer, i);
            after = await waiting;
            long resumed = Stopwatch.GetTimestamp();
            long committed = Interlocked.Read(ref committedAt);
            Assert.True(committed > 0);
            Assert.Equal(after, (await receipt).PostCommitCommitSeq);
            if (i >= 0)
                samples[i] = Stopwatch.GetElapsedTime(committed, resumed).TotalMicroseconds;
        }
        Assert.True(queued >= samples.Length);
        Assert.True(batches >= samples.Length);
        // As in F06, report measurements without a scheduler-dependent CI threshold.
        Array.Sort(samples);
        output.WriteLine($"Commit metric to single-topic resumption (µs) p50={samples[63]:F2}, p99={samples[126]:F2}");
    }

    [Fact]
    public async Task Byte_and_duration_limits_split_ready_work_without_reordering_or_replaying_it()
    {
        var clock = new FakeTimeProvider();
        var options = new SqliteWriterOptions
        {
            TimeProvider = clock, MaxBatchBytes = 100, MaxBatchDelay = TimeSpan.Zero
        };
        await using var writer = new MainSqliteWriterActor(Database, new CommitNotifier(), options);
        var order = new List<int>();
        Task<IWriteUnit> Enqueue(int id, int bytes) => writer.ExecuteAsync(bytes, (unit, _) =>
        {
            order.Add(id);
            if (id == 3)
                clock.Advance(TimeSpan.FromMilliseconds(8));
            return ValueTask.FromResult(unit);
        }).AsTask();

        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() => Enqueue(0, 101));
        var release = NewGate();
        var barrier = writer.RunWithBarrierAsync(async (_, _) => await release.Task.WaitAsync(Timeout));
        var writes = new[] { Enqueue(1, 60), Enqueue(2, 39), Enqueue(3, 10), Enqueue(4, 10) };
        release.SetResult();
        await barrier;
        var results = await Task.WhenAll(writes);
        Assert.Equal([1, 2, 3, 4], order);
        Assert.Same(results[0].Transaction, results[1].Transaction);
        Assert.NotSame(results[1].Transaction, results[2].Transaction);
        Assert.NotSame(results[2].Transaction, results[3].Transaction);
        Assert.Equal(3, writer.Metrics.TotalBatches);
    }

    [Fact]
    public async Task A_full_channel_honors_cancellation_and_shutdown_drains_admitted_work()
    {
        await using var writer = new MainSqliteWriterActor(Database, new CommitNotifier(), new() { ChannelCapacity = 1 });
        await CreateItemsAsync(writer);
        var entered = NewGate();
        var release = NewGate();
        var barrier = writer.RunWithBarrierAsync(async (_, _) =>
        {
            entered.SetResult();
            await release.Task.WaitAsync(Timeout);
        });
        await entered.Task.WaitAsync(Timeout);
        var accepted = InsertAsync(writer, 1);
        using var cancel = new CancellationTokenSource();
        var blocked = writer.ExecuteAsync((_, _) => ValueTask.FromResult(2), cancel.Token).AsTask();
        try
        {
            cancel.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => blocked.WaitAsync(Timeout));
            Assert.False(accepted.IsCompleted);
        }
        finally
        {
            release.SetResult();
        }
        await writer.DisposeAsync();
        await barrier;
        Assert.True((await accepted).PostCommitCommitSeq > 0);
        using var db = OpenExternal();
        Assert.Equal(1L, Scalar(db, "SELECT count(*) FROM items"));
    }

    [Fact]
    public async Task Busy_begin_retries_five_times_then_fails_without_invoking_writes_and_can_recover()
    {
        var notifier = new ObservedCommits();
        await using var writer = new MainSqliteWriterActor(Database, notifier);
        await CreateItemsAsync(writer);
        await writer.RunWithBarrierAsync((db, _) =>
        {
            // Use the shortest positive provider timeout for the six real lock attempts.
            db.DefaultTimeout = 1;
            Execute(db, "PRAGMA busy_timeout=1;");
            return ValueTask.CompletedTask;
        });

        using var competing = OpenExternal();
        using (var held = competing.BeginTransaction(deferred: false))
        {
            bool invoked = false;
            var blocked = writer.ExecuteAsync((unit, _) =>
            {
                invoked = true;
                unit.RegisterPostCommitTopic(Jobs);
                return ValueTask.FromResult(0);
            }).AsTask();
            var error = await Assert.ThrowsAsync<SqliteException>(() => blocked.WaitAsync(Timeout));
            Assert.Equal(5, error.SqliteErrorCode);
            Assert.False(invoked);
            Assert.Equal(5, writer.Metrics.Retries);
            Assert.Equal(6, writer.Metrics.BusyErrors);
            Assert.Empty(notifier.Published);
        }

        await InsertAsync(writer, 1);
        await DrainAsync(writer);
        Assert.Single(notifier.Published);
    }

    [Fact]
    public async Task CommitNotifier_shares_single_monotonic_sequence_between_PublishNext_and_writer_actor()
    {
        var notifier = new CommitNotifier();
        await using var writer = new MainSqliteWriterActor(Database, notifier);
        await CreateItemsAsync(writer);

        long lastBurstSeq = 0;
        for (int i = 0; i < 25; i++)
        {
            lastBurstSeq = notifier.PublishNext([Jobs]);
        }

        Assert.Equal(25L, lastBurstSeq);
        Assert.Equal(25L, notifier.CurrentSequence);

        using var cts = new CancellationTokenSource(Timeout);
        var waitTask = notifier.WaitAsync(TopicSet.From(Jobs), lastBurstSeq, cts.Token).AsTask();
        Assert.False(waitTask.IsCompleted);

        var receipt = await InsertAsync(writer, 100);
        long wokenSeq = await waitTask.WaitAsync(Timeout, cts.Token);

        Assert.True(wokenSeq > lastBurstSeq, $"Expected wokenSeq > {lastBurstSeq}, observed {wokenSeq}.");
        Assert.Equal(receipt.PostCommitCommitSeq, wokenSeq);
    }

    private static TaskCompletionSource NewGate() => new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static ValueTask DrainAsync(SqliteWriterActor writer) =>
        writer.RunWithBarrierAsync((_, _) => ValueTask.CompletedTask);

    private static ValueTask CreateItemsAsync(SqliteWriterActor writer) =>
        writer.RunWithBarrierAsync((db, _) =>
        {
            Execute(db, "CREATE TABLE items(id INTEGER PRIMARY KEY)");
            return ValueTask.CompletedTask;
        });

    private static Task<IWriteUnit> InsertAsync(MainSqliteWriterActor writer, int id) =>
        writer.ExecuteAsync((unit, _) =>
        {
            Insert(unit, id);
            unit.RegisterPostCommitTopic(Jobs);
            return ValueTask.FromResult(unit);
        }).AsTask();

    private static void Insert(IWriteUnit unit, int id)
    {
        using var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = "INSERT INTO items VALUES($id)";
        command.Parameters.Add(new SqliteParameter("$id", id));
        command.ExecuteNonQuery();
    }

    private SqliteConnection OpenExternal()
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Database, Pooling = false }.ToString());
        connection.Open();
        return connection;
    }

    private static object? Scalar(DbConnection db, string sql)
    {
        using var command = db.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    private static void Execute(DbConnection db, string sql, DbTransaction? transaction = null)
    {
        using var command = db.CreateCommand();
        command.CommandText = sql;
        command.Transaction = transaction;
        command.ExecuteNonQuery();
    }

    [Fact]
    public async Task Writer_constructed_on_blocking_sync_context_does_not_deadlock()
    {
        var posted = 0;
        var prior = SynchronizationContext.Current;
        var ctx = new CountingBlockingSyncContext(() => Interlocked.Increment(ref posted));
        await Task.Factory.StartNew(() =>
        {
            SynchronizationContext.SetSynchronizationContext(ctx);
            try
            {
                var notifier = new CommitNotifier();
                var writer = new MainSqliteWriterActor(Database, notifier);
                try
                {
                    var writeTask = writer.ExecuteAsync((unit, _) =>
                    {
                        Execute(unit.Connection, "CREATE TABLE sc_ok(id INT);", unit.Transaction);
                        return ValueTask.FromResult(42);
                    }).AsTask();
                    Assert.True(writeTask.Wait(TimeSpan.FromSeconds(5)), "Writer actor stalled on constructor SynchronizationContext.");
                    Assert.Equal(42, writeTask.Result);
                }
                finally
                {
                    SynchronizationContext.SetSynchronizationContext(prior);
                    Assert.True(writer.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(5)));
                }
            }
            catch
            {
                SynchronizationContext.SetSynchronizationContext(prior);
                throw;
            }
        }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        Assert.Equal(0, Volatile.Read(ref posted));
    }

    [Fact]
    public async Task Read_pool_restores_all_reader_pragmas_across_leases_and_pools()
    {
        await using (var writer = new MainSqliteWriterActor(Database, new CommitNotifier()))
        {
            await writer.ExecuteAsync((unit, _) =>
            {
                Execute(unit.Connection, "CREATE TABLE t(id INT);", unit.Transaction);
                return ValueTask.FromResult(0);
            });
        }

        await using var pool64 = new SqliteReadConnectionPool(Database, new SqliteWriterOptions { CacheSizeMb = 64 });
        await using var pool8 = new SqliteReadConnectionPool(Database, new SqliteWriterOptions { CacheSizeMb = 8 });

        await using (var lease = await pool64.OpenAsync())
        {
            Execute(lease, "PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=200; PRAGMA query_only=OFF; PRAGMA temp_store=FILE;");
        }

        await using (var lease = await pool64.OpenAsync())
        {
            Assert.Equal(1L, Scalar(lease, "PRAGMA foreign_keys"));
            Assert.Equal(5000L, Scalar(lease, "PRAGMA busy_timeout"));
            Assert.Equal(1L, Scalar(lease, "PRAGMA query_only"));
            Assert.Equal(2L, Scalar(lease, "PRAGMA temp_store"));
            Assert.Equal(-65536L, Scalar(lease, "PRAGMA cache_size"));
        }

        await using (var lease = await pool8.OpenAsync())
        {
            Assert.Equal(-8192L, Scalar(lease, "PRAGMA cache_size"));
        }

        await using (var lease = await pool64.OpenAsync())
        {
            Assert.Equal(-65536L, Scalar(lease, "PRAGMA cache_size"));
        }
    }

    [Fact]
    public async Task CommitNotifier_evicts_excess_inactive_prefix_nodes_after_publish()
    {
        var notifier = new CommitNotifier();
        var waits = new ValueTask<long>[5_000];
        for (int i = 0; i < waits.Length; i++)
        {
            waits[i] = notifier.WaitAsync(TopicSet.From(Jobs, new TopicKey($"p{i}.*")), 0, CancellationToken.None);
        }

        notifier.Publish([Jobs], 1);
        for (int i = 0; i < waits.Length; i++)
        {
            Assert.True(waits[i].IsCompletedSuccessfully);
            Assert.Equal(1L, await waits[i]);
        }

        var field = typeof(CommitNotifier).GetField("_prefixNodes", System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic)!;
        var prefixNodes = (System.Collections.ICollection)field.GetValue(notifier)!;
        Assert.True(prefixNodes.Count <= 4_096, $"Expected <= 4096 inactive prefix nodes after publish, got {prefixNodes.Count}.");
    }

    private sealed class CountingBlockingSyncContext(Action onPost) : SynchronizationContext
    {
        public override void Post(SendOrPostCallback d, object? state) => onPost();
    }

    private sealed class ObservedCommits : ICommitNotifier
    {
        public Func<long>? ReadCount { get; set; }
        public List<(long Seq, TopicKey[] Topics, long? VisibleRows)> Published { get; } = [];
        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq) =>
            Published.Add((commitSeq, topics.ToArray(), ReadCount?.Invoke()));
        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct) => throw new NotSupportedException();
    }
}
