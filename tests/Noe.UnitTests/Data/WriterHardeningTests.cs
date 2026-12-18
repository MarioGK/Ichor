using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.UnitTests.Data;

public sealed class WriterHardeningTests : IDisposable
{
    private static readonly TopicKey Jobs = new("queue.jobs");
    private static readonly TimeSpan Timeout = TimeSpan.FromSeconds(15);
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-writer-");
    private string Database => Path.Combine(_directory.FullName, "noe.db");
    public void Dispose() => _directory.Delete(recursive: true);

    [Fact]
    public async Task History_eviction_preserves_live_waits_and_prompts_late_subscribers_to_recheck()
    {
        using var timeout = new CancellationTokenSource(Timeout);
        var notifier = new CommitNotifier();
        long first = notifier.PublishNext([Jobs]);
        var sets = new[] { TopicSet.From(Jobs), TopicSet.From(Jobs, new TopicKey("other")), TopicSet.From(new TopicKey("queue.*")) };
        var live = sets.Select(set => notifier.WaitAsync(set, first, timeout.Token).AsTask()).ToArray();
        for (int i = 0; i < 8192; i++)
            notifier.PublishNext([new TopicKey($"stream.{i}")]);

        Assert.All(live, task => Assert.False(task.IsCompleted));
        foreach (var set in sets)
        {
            // The original topic was evicted. A stale cursor sees the eviction watermark
            // instead of waiting forever or retaining the original entry indefinitely.
            long catchUp = await notifier.WaitAsync(set, 0, timeout.Token);
            Assert.InRange(catchUp, first + 1, notifier.CurrentSequence);
        }

        long next = notifier.NextSequence();
        notifier.PublishNext([new TopicKey("stream.last")]);
        notifier.Publish([Jobs], next);
        Assert.All(await Task.WhenAll(live), seq => Assert.Equal(next, seq));
        foreach (var set in sets)
            Assert.Equal(next, await notifier.WaitAsync(set, first, timeout.Token));
    }

    [Fact]
    public void Sequence_exhaustion_does_not_wrap_or_poison_the_shared_cursor()
    {
        var notifier = new CommitNotifier();
        Assert.Throws<ArgumentOutOfRangeException>(() => notifier.Publish([Jobs], -1));
        Assert.Equal(0, notifier.CurrentSequence);
        notifier.Publish([Jobs], long.MaxValue - 1);
        Assert.Equal(long.MaxValue, notifier.PublishNext([Jobs]));
        Assert.Throws<OverflowException>(() => notifier.NextSequence());
        Assert.Throws<OverflowException>(() => CommitNotifier.AllocateSequence(notifier));
        Assert.Equal(long.MaxValue, notifier.CurrentSequence);
        Assert.Throws<ArgumentOutOfRangeException>(() => CommitNotifier.AllocateSequence(new NegativeSource()));
    }

    [Fact]
    public async Task Publish_observes_commit_before_receipt_and_failure_does_not_stop_writer()
    {
        using var release = new ManualResetEventSlim();
        var publishing = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        var notifier = new TestNotifier(seq =>
        {
            publishing.SetResult(seq);
            release.Wait(Timeout);
            throw new InvalidOperationException("Subscriber unavailable.");
        });
        long previous = CommitNotifier.AllocateSequence(notifier);
        await using var writer = new MainSqliteWriterActor(Database, notifier);
        var receipt = writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = "CREATE TABLE jobs(id INTEGER); INSERT INTO jobs VALUES(42);";
            command.ExecuteNonQuery();
            unit.RegisterPostCommitTopic(Jobs);
            return ValueTask.FromResult(unit);
        }).AsTask();
        try
        {
            Assert.Equal(previous + 1, await publishing.Task.WaitAsync(Timeout));
            await using var pool = new SqliteReadConnectionPool(Database);
            await using var reader = await pool.OpenAsync();
            using var query = reader.CreateCommand();
            query.CommandText = "SELECT id FROM jobs";
            Assert.Equal(42L, query.ExecuteScalar());
            Assert.False(receipt.IsCompleted);
        }
        finally { release.Set(); }

        Assert.Equal(previous + 1, (await receipt.WaitAsync(Timeout)).PostCommitCommitSeq);
        var next = await writer.ExecuteAsync((unit, _) => ValueTask.FromResult(unit));
        Assert.Equal(previous + 2, next.PostCommitCommitSeq);
    }

    [Fact]
    public async Task Failed_shutdown_optimization_still_releases_database_lock()
    {
        await using (var writer = new MainSqliteWriterActor(Database, new CommitNotifier()))
        {
            await writer.RunWithBarrierAsync((connection, _) =>
            {
                connection.Close();
                Assert.Throws<InvalidOperationException>(() => SqlitePragmaConfigurator.Optimize(connection));
                return ValueTask.CompletedTask;
            });
        }

        await using var reopened = new MainSqliteWriterActor(Database, new CommitNotifier());
        Assert.Equal(42, await reopened.ExecuteAsync((_, _) => ValueTask.FromResult(42)));
    }

    [Fact]
    public async Task Read_pool_sets_five_second_timeout_in_connection_string_before_open()
    {
        await using var writer = new MainSqliteWriterActor(Database, new CommitNotifier());
        await using var pool = new SqliteReadConnectionPool(Database);
        await using var reader = await pool.OpenAsync();
        Assert.Equal(5, new SqliteConnectionStringBuilder(reader.ConnectionString).DefaultTimeout);
        Assert.Equal(5, reader.DefaultTimeout);
    }

    private class TestNotifier(Action<long> publish) : ICommitNotifier
    {
        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq) => publish(commitSeq);
        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct) => throw new NotSupportedException();
    }

    private sealed class NegativeSource() : TestNotifier(_ => { }), ICommitSequenceSource
    {
        public long NextSequence() => -1;
    }
}
