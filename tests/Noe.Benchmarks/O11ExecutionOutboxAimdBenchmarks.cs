using System.Collections.Concurrent;
using BenchmarkDotNet.Attributes;
using BenchmarkDotNet.Configs;
using BenchmarkDotNet.Jobs;
using BenchmarkDotNet.Toolchains.InProcess.Emit;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Execution.Concurrency;
using Noe.Execution.Events;
using Noe.Primitives;

namespace Noe.Benchmarks;

[Config(typeof(O11BenchmarkConfig))]
[MemoryDiagnoser]
public class O11ExecutionOutboxAimdBenchmarks
{
    private sealed class O11BenchmarkConfig : ManualConfig
    {
        public O11BenchmarkConfig()
        {
            AddJob(Job.Default.WithToolchain(InProcessEmitToolchain.Instance));
        }
    }
    private const int ContendedWaiterCount = 64;
    private const int DispatchBatchCount = 64;
    private const int InFlightThreadCount = 256;

    private AimdConcurrencyGovernor _uncontendedGovernor = null!;
    private AimdConcurrencyGovernor _contendedGovernor = null!;
    private Task[] _waiterTasks = null!;

    private BenchmarkQueue _dispatchQueue = null!;
    private FourLaneOutbox _dispatchOutbox = null!;
    private QueueLease[] _preparedLeases = null!;

    private BenchmarkQueue _workerQueue = null!;
    private FourLaneOutbox _workerOutbox = null!;
    private OutboxEffectRequest[] _workerRequests = null!;
    private int _workerRemaining;
    private TaskCompletionSource? _workerDone;

    private BenchmarkQueue _retireQueue = null!;
    private FourLaneOutbox _retireOutbox = null!;
    private ThreadId _targetThreadId;
    private long _retireEpochCounter;
    private TaskCompletionSource _releaseInFlight = null!;
    private Task[] _inFlightTasks = null!;

    [GlobalSetup]
    public void GlobalSetup()
    {
        _uncontendedGovernor = new AimdConcurrencyGovernor(
            new AimdGovernorOptions { DefaultMaxConcurrency = 64 });
        _contendedGovernor = new AimdConcurrencyGovernor(
            new AimdGovernorOptions { DefaultMaxConcurrency = 1 });
        _waiterTasks = new Task[ContendedWaiterCount];

        var handlers = new OutboxEffectHandlerRegistry(
        [
            new BenchmarkHandler("bench.noop", static (_, _) => ValueTask.FromResult(OutboxEffectResult.Success)),
        ]);

        var incarnation = ProcessIncarnation.Boot();
        var epochs = new OwnerEpochTracker();
        var options = new FourLaneOutboxOptions
        {
            Control = new OutboxLaneLimits(Soft: 16, HardCap: 64, SlotWait: TimeSpan.FromSeconds(10)),
            Turns = new OutboxLaneLimits(Soft: 20, HardCap: 64, SlotWait: TimeSpan.FromSeconds(10), ReservedForeground: 1),
            MaxWaitingLeasesPerLane = 64,
        };

        _dispatchQueue = new BenchmarkQueue();
        _dispatchOutbox = new FourLaneOutbox(_dispatchQueue, handlers, incarnation, epochs, options);
        _preparedLeases = new QueueLease[DispatchBatchCount];
        var expiry = DateTimeOffset.UtcNow + TimeSpan.FromHours(1);
        for (int i = 0; i < DispatchBatchCount; i++)
        {
            var threadId = new ThreadId($"bench-thr-{i:D3}");
            var envelope = new OutboxEnvelope(
                EffectId.New(),
                "bench.noop",
                QueueLane.Control,
                threadId,
                new OwnerEpoch(1),
                incarnation.Id,
                Foreground: true,
                RunId: null,
                DateTimeOffset.UtcNow,
                "{}");
            string payload = envelope.Serialize();
            _preparedLeases[i] = new QueueLease(
                Id: i + 1,
                Seq: i + 1,
                Queue: FourLaneOutbox.QueueName,
                Lane: QueueLane.Control,
                PayloadJson: payload,
                PayloadDigest: Sha256Digest.Compute(payload),
                Attempt: 1,
                MaxAttempts: 3,
                LeaseToken: 1,
                LeaseOwner: "bench",
                LeaseExpiresAt: expiry,
                OrderingKey: FourLaneOutbox.OrderingKeyFor(threadId, QueueLane.Control),
                IdempotencyKey: $"bench:{i}");
        }

        _workerQueue = new BenchmarkQueue();
        var workerHandlers = new OutboxEffectHandlerRegistry(
        [
            new BenchmarkHandler("bench.noop", (_, _) =>
            {
                if (Interlocked.Decrement(ref _workerRemaining) == 0)
                    _workerDone?.TrySetResult();
                return ValueTask.FromResult(OutboxEffectResult.Success);
            }),
        ]);
        _workerOutbox = new FourLaneOutbox(_workerQueue, workerHandlers, incarnation, new OwnerEpochTracker(), options);
        _workerRequests = new OutboxEffectRequest[DispatchBatchCount];
        for (int i = 0; i < DispatchBatchCount; i++)
        {
            _workerRequests[i] = new OutboxEffectRequest
            {
                EffectType = "bench.noop",
                Lane = QueueLane.Control,
                ThreadId = new ThreadId($"worker-thr-{i:D3}"),
                OwnerEpoch = new OwnerEpoch(1),
                Foreground = true,
                PayloadJson = "{}",
            };
        }

        // Setup 256 concurrent in-flight effects across distinct threads for RetireStaleEpochAsync benchmark.
        _releaseInFlight = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int entered = 0;
        var allEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var holdHandlers = new OutboxEffectHandlerRegistry(
        [
            new BenchmarkHandler("bench.hold", async (_, ct) =>
            {
                if (Interlocked.Increment(ref entered) == InFlightThreadCount)
                    allEntered.TrySetResult();
                await _releaseInFlight.Task.WaitAsync(ct).ConfigureAwait(false);
                return OutboxEffectResult.Success;
            }),
        ]);
        var retireOptions = new FourLaneOutboxOptions
        {
            Control = new OutboxLaneLimits(Soft: 64, HardCap: InFlightThreadCount + 16, SlotWait: TimeSpan.FromSeconds(10)),
        };
        _retireQueue = new BenchmarkQueue();
        _retireOutbox = new FourLaneOutbox(_retireQueue, holdHandlers, incarnation, new OwnerEpochTracker(), retireOptions);
        _targetThreadId = new ThreadId("retire-target-thr");
        _retireEpochCounter = 1;
        _inFlightTasks = new Task[InFlightThreadCount];

        for (int i = 0; i < InFlightThreadCount; i++)
        {
            var tid = new ThreadId($"inflight-thr-{i:D3}");
            var env = new OutboxEnvelope(
                EffectId.New(),
                "bench.hold",
                QueueLane.Control,
                tid,
                new OwnerEpoch(1),
                incarnation.Id,
                Foreground: false,
                RunId: null,
                DateTimeOffset.UtcNow,
                "{}");
            string payload = env.Serialize();
            var lease = new QueueLease(
                Id: 10_000 + i,
                Seq: 10_000 + i,
                Queue: FourLaneOutbox.QueueName,
                Lane: QueueLane.Control,
                PayloadJson: payload,
                PayloadDigest: Sha256Digest.Compute(payload),
                Attempt: 1,
                MaxAttempts: 3,
                LeaseToken: 1,
                LeaseOwner: "bench",
                LeaseExpiresAt: expiry,
                OrderingKey: FourLaneOutbox.OrderingKeyFor(tid, QueueLane.Control),
                IdempotencyKey: $"hold:{i}");
            _inFlightTasks[i] = _retireOutbox.ProcessLeaseAsync(lease, CancellationToken.None).AsTask();
        }

        allEntered.Task.GetAwaiter().GetResult();
    }

    [GlobalCleanup]
    public void GlobalCleanup()
    {
        _releaseInFlight.TrySetResult();
        Task.WhenAll(_inFlightTasks).GetAwaiter().GetResult();
    }

    [Benchmark(Description = "AIMD uncontended AcquireAsync + Dispose")]
    public async ValueTask Aimd_Uncontended_AcquireRelease()
    {
        var lease = await _uncontendedGovernor.AcquireAsync("inst-uncontended").ConfigureAwait(false);
        lease.Dispose();
    }

    [Benchmark(Description = "AIMD 64-waiter contended drain (cap=1)")]
    public async Task Aimd_Contended64Waiters_Drain()
    {
        var blocker = await _contendedGovernor.AcquireAsync("inst-contended").ConfigureAwait(false);

        for (int i = 0; i < ContendedWaiterCount; i++)
        {
            _waiterTasks[i] = AcquireAndReleaseAsync(_contendedGovernor);
        }

        blocker.Dispose();
        await Task.WhenAll(_waiterTasks).ConfigureAwait(false);
    }

    [Benchmark(Description = "FourLaneOutbox ProcessLeaseAsync (64 leases)")]
    public async Task FourLaneOutbox_ProcessLease_Batch64()
    {
        for (int i = 0; i < DispatchBatchCount; i++)
        {
            await _dispatchOutbox.ProcessLeaseAsync(_preparedLeases[i], CancellationToken.None).ConfigureAwait(false);
        }
    }

    [Benchmark(Description = "FourLaneOutbox Worker drain (64 items)")]
    public async Task FourLaneOutbox_Worker_Drain64()
    {
        _workerRemaining = DispatchBatchCount;
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _workerDone = done;
        for (int i = 0; i < DispatchBatchCount; i++)
        {
            await _workerOutbox.EnqueueAsync(_workerRequests[i], CancellationToken.None).ConfigureAwait(false);
        }

        using var stop = new CancellationTokenSource();
        var workerTask = _workerOutbox.CreateWorker(QueueLane.Control).RunAsync(stop.Token);
        await done.Task.ConfigureAwait(false);
        await stop.CancelAsync().ConfigureAwait(false);
        await workerTask.ConfigureAwait(false);
    }

    [Benchmark(Description = "FourLaneOutbox RetireStaleEpochAsync (256 in-flight threads)")]
    public ValueTask<OutboxRetirementReport> FourLaneOutbox_RetireStaleEpoch_256InFlight()
    {
        long nextEpoch = Interlocked.Increment(ref _retireEpochCounter);
        return _retireOutbox.RetireStaleEpochAsync(_targetThreadId, new OwnerEpoch(nextEpoch), CancellationToken.None);
    }

    private static async Task AcquireAndReleaseAsync(AimdConcurrencyGovernor governor)
    {
        var lease = await governor.AcquireAsync("inst-contended").ConfigureAwait(false);
        lease.Dispose();
    }

    private sealed class BenchmarkQueue : INoeQueue
    {
        private readonly ConcurrentQueue<QueueLease> _ready = new();
        private long _seq;

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct)
        {
            long id = Interlocked.Increment(ref _seq);
            var now = DateTimeOffset.UtcNow;
            var digest = Sha256Digest.Compute(request.PayloadJson);
            var lease = new QueueLease(
                id,
                id,
                queue,
                request.Lane,
                request.PayloadJson,
                digest,
                Attempt: 1,
                MaxAttempts: request.MaxAttempts,
                LeaseToken: 1,
                LeaseOwner: "bench",
                LeaseExpiresAt: now + TimeSpan.FromMinutes(5),
                OrderingKey: request.OrderingKey,
                IdempotencyKey: request.IdempotencyKey);
            _ready.Enqueue(lease);
            return ValueTask.FromResult(new EnqueueResult(id, id, queue, request.Lane, digest, EnqueueStatus.Enqueued));
        }

        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            throw new NotSupportedException();

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) =>
            throw new NotSupportedException();

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct)
        {
            var list = new List<QueueLease>(Math.Min(max, _ready.Count));
            while (list.Count < max && _ready.TryDequeue(out var lease))
            {
                list.Add(lease);
            }

            return ValueTask.FromResult<IReadOnlyList<QueueLease>>(list);
        }

        public async IAsyncEnumerable<QueueLease> ConsumeAsync(
            QueueName queue,
            QueueLane lane,
            ConsumeOptions options,
            [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken ct)
        {
            while (!ct.IsCancellationRequested)
            {
                if (_ready.TryDequeue(out var lease))
                {
                    yield return lease;
                }
                else
                {
                    await Task.Delay(Timeout.InfiniteTimeSpan, ct).ConfigureAwait(false);
                }
            }
        }

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct) => ValueTask.FromResult(true);

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct) =>
            ValueTask.FromResult(NackOutcome.Requeued);

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) =>
            ValueTask.FromResult(true);

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) =>
            ValueTask.FromResult(false);
    }

    private sealed class BenchmarkHandler(
        string effectType,
        Func<OutboxEffectContext, CancellationToken, ValueTask<OutboxEffectResult>> callback) : IOutboxEffectHandler
    {
        public string EffectType { get; } = effectType;

        public ValueTask<OutboxEffectResult> HandleAsync(OutboxEffectContext context, CancellationToken ct) =>
            callback(context, ct);
    }
}
