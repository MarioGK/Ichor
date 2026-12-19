using System.Data.Common;
using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Queues.Engine;

namespace Noe.Benchmarks;

[Config(typeof(InProcessBenchmarkConfig))]
[MemoryDiagnoser]
public class O06QueueEngineBenchmarks
{
    private sealed class InProcessBenchmarkConfig : ManualConfig
    {
        public InProcessBenchmarkConfig()
        {
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
        }
    }
    private static readonly QueueName UnorderedQueue = new("bench-unordered");
    private static readonly QueueName OrderedQueue = new("bench-ordered");
    private static readonly QueueName NackUnorderedQueue = new("bench-nack-unordered");
    private static readonly QueueName NackOrderedQueue = new("bench-nack-ordered");
    private static readonly QueueName ExtendQueue = new("bench-extend");
    private static readonly TimeSpan Visibility = TimeSpan.FromSeconds(30);

    private static readonly EnqueueRequest SmallUnorderedRequest = new()
    {
        PayloadJson = """{"kind":"turn.dispatch","threadId":"thr-001","attempt":1,"payload":"hello world"}""",
        Priority = 5
    };

    private static readonly EnqueueRequest LargeUnorderedRequest = new()
    {
        PayloadJson = "{\"kind\":\"turn.dispatch\",\"blob\":\"" + new string('x', 1536) + "\"}",
        Priority = 5
    };

    private static readonly EnqueueRequest OrderedRequest = new()
    {
        PayloadJson = """{"kind":"turn.dispatch","threadId":"thr-ord","attempt":1,"payload":"hello ordered"}""",
        OrderingKey = "group-hot",
        Priority = 5
    };

    private static readonly QueueFailure ImmediateRetryFailure = new(
        Reason: "transient",
        Code: "E_TEMP",
        RetryAfter: TimeSpan.Zero);

    private SqliteConnection _connection = null!;
    private BenchmarkWriteExecutor _executor = null!;
    private NoopCommitNotifier _notifier = null!;
    private DeadlineScheduler _scheduler = null!;
    private SqliteQueueEngine _engine = null!;
    private QueueLease _extendLease = null!;
    private EnqueueRequest[] _batchRequests = null!;

    [GlobalSetup]
    public void GlobalSetup()
    {
        _connection = new SqliteConnection("Data Source=:memory:");
        _connection.Open();

        QueueSchemaInitializer.InitializeAsync(_connection).AsTask().GetAwaiter().GetResult();

        _notifier = new NoopCommitNotifier();
        _executor = new BenchmarkWriteExecutor(_connection);
        _scheduler = new DeadlineScheduler();
        _engine = new SqliteQueueEngine(
            _executor,
            _notifier,
            _scheduler,
            new QueueEngineOptions
            {
                LeaseOwner = "bench-worker",
                BackoffBase = TimeSpan.Zero,
                BackoffCap = TimeSpan.Zero
            });

        // Pre-seed persistent items for Nack round-trips (requeued immediately on every Nack).
        _engine.EnqueueAsync(
            NackUnorderedQueue,
            new EnqueueRequest
            {
                PayloadJson = """{"kind":"nack","mode":"unordered"}""",
                MaxAttempts = int.MaxValue
            },
            CancellationToken.None).AsTask().GetAwaiter().GetResult();

        _engine.EnqueueAsync(
            NackOrderedQueue,
            new EnqueueRequest
            {
                PayloadJson = """{"kind":"nack","mode":"ordered-head"}""",
                OrderingKey = "nack-group",
                MaxAttempts = int.MaxValue
            },
            CancellationToken.None).AsTask().GetAwaiter().GetResult();

        _engine.EnqueueAsync(
            NackOrderedQueue,
            new EnqueueRequest
            {
                PayloadJson = """{"kind":"nack","mode":"ordered-tail"}""",
                OrderingKey = "nack-group",
                MaxAttempts = int.MaxValue
            },
            CancellationToken.None).AsTask().GetAwaiter().GetResult();

        // Pre-seed one leased item for ExtendAsync benchmark.
        _engine.EnqueueAsync(
            ExtendQueue,
            new EnqueueRequest { PayloadJson = """{"kind":"extend"}""" },
            CancellationToken.None).AsTask().GetAwaiter().GetResult();
        var leased = _engine.DequeueAsync(ExtendQueue, QueueLane.Default, 1, Visibility, CancellationToken.None)
            .AsTask().GetAwaiter().GetResult();
        _extendLease = leased[0];

        // Pre-seed one trailing item on OrderedQueue so Ack always exercises SelectEligibleGroupHead.
        _engine.EnqueueAsync(OrderedQueue, OrderedRequest, CancellationToken.None).AsTask().GetAwaiter().GetResult();

        _batchRequests = new EnqueueRequest[8];
        for (int i = 0; i < _batchRequests.Length; i++)
        {
            _batchRequests[i] = new EnqueueRequest
            {
                PayloadJson = $"{{\"kind\":\"batch\",\"index\":{i},\"data\":\"payload-item-{i}\"}}",
                Priority = i
            };
        }
    }

    [GlobalCleanup]
    public void GlobalCleanup()
    {
        _engine.Dispose();
        _scheduler.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _connection.Dispose();
    }

    [Benchmark]
    public ValueTask<EnqueueResult> Enqueue_Small_Unordered() =>
        _engine.EnqueueAsync(UnorderedQueue, SmallUnorderedRequest, CancellationToken.None);

    [Benchmark]
    public ValueTask<EnqueueResult> Enqueue_Large_Unordered() =>
        _engine.EnqueueAsync(UnorderedQueue, LargeUnorderedRequest, CancellationToken.None);

    [Benchmark]
    public async ValueTask<bool> RoundTrip_EnqueueDequeueAck_Unordered()
    {
        _ = await _engine.EnqueueAsync(UnorderedQueue, SmallUnorderedRequest, CancellationToken.None).ConfigureAwait(false);
        var batch = await _engine.DequeueAsync(UnorderedQueue, QueueLane.Default, 1, Visibility, CancellationToken.None)
            .ConfigureAwait(false);
        return await _engine.AckAsync(batch[0], CancellationToken.None).ConfigureAwait(false);
    }

    [Benchmark]
    public async ValueTask<bool> RoundTrip_EnqueueDequeueAck_OrderingKeyed()
    {
        _ = await _engine.EnqueueAsync(OrderedQueue, OrderedRequest, CancellationToken.None).ConfigureAwait(false);
        var batch = await _engine.DequeueAsync(OrderedQueue, QueueLane.Default, 1, Visibility, CancellationToken.None)
            .ConfigureAwait(false);
        return await _engine.AckAsync(batch[0], CancellationToken.None).ConfigureAwait(false);
    }

    [Benchmark]
    public async ValueTask<int> RoundTrip_Batch8_EnqueueDequeueAck_Unordered()
    {
        _ = await _engine.EnqueueBatchAsync(UnorderedQueue, _batchRequests, CancellationToken.None).ConfigureAwait(false);
        var batch = await _engine.DequeueAsync(UnorderedQueue, QueueLane.Default, 8, Visibility, CancellationToken.None)
            .ConfigureAwait(false);
        int acked = 0;
        for (int i = 0; i < batch.Count; i++)
        {
            if (await _engine.AckAsync(batch[i], CancellationToken.None).ConfigureAwait(false))
            {
                acked++;
            }
        }

        return acked;
    }

    [Benchmark]
    public async ValueTask<NackOutcome> RoundTrip_DequeueNack_Unordered()
    {
        var batch = await _engine.DequeueAsync(NackUnorderedQueue, QueueLane.Default, 1, Visibility, CancellationToken.None)
            .ConfigureAwait(false);
        return await _engine.NackAsync(batch[0], ImmediateRetryFailure, CancellationToken.None).ConfigureAwait(false);
    }

    [Benchmark]
    public async ValueTask<NackOutcome> RoundTrip_DequeueNack_OrderingKeyed()
    {
        var batch = await _engine.DequeueAsync(NackOrderedQueue, QueueLane.Default, 1, Visibility, CancellationToken.None)
            .ConfigureAwait(false);
        return await _engine.NackAsync(batch[0], ImmediateRetryFailure, CancellationToken.None).ConfigureAwait(false);
    }

    [Benchmark]
    public ValueTask<bool> Extend_Lease() =>
        _engine.ExtendAsync(_extendLease, Visibility, CancellationToken.None);

    private sealed class BenchmarkWriteExecutor(SqliteConnection connection) : ISqliteWriteExecutor
    {
        public async ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            using var tx = connection.BeginTransaction(deferred: false);
            var unit = new BenchmarkWriteUnit(connection, tx);
            var result = await operation(unit, ct).ConfigureAwait(false);
            tx.Commit();
            return result;
        }

        private sealed class BenchmarkWriteUnit(SqliteConnection connection, SqliteTransaction transaction) : IWriteUnit
        {
            public DbConnection Connection => connection;
            public DbTransaction Transaction => transaction;
            public long PostCommitCommitSeq { get; set; }

            public void RegisterPostCommitTopic(TopicKey topic)
            {
            }
        }
    }

    private sealed class NoopCommitNotifier : ICommitNotifier
    {
        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq)
        {
        }

        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct) =>
            ValueTask.FromResult(afterSeq + 1);
    }
}
