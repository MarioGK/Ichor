using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Identity.Multiplayer;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.UnitTests.Identity;

public sealed class MultiplayerClaimExpiryWorkerTests
{
    private static readonly DateTimeOffset BaseTime = new(2026, 12, 18, 17, 0, 0, TimeSpan.Zero);

    [Fact]
    public async Task ConstructingWorkerViaDiDoesNotResolveQueueOrSqliteWriteExecutorUntilStartAsync()
    {
        int queueFactoryCalls = 0;
        int writerFactoryCalls = 0;

        var fakeQueue = new ChannelTestQueue();
        fakeQueue.Complete();
        var writer = Substitute.For<ISqliteWriteExecutor>();

        var services = new ServiceCollection();
        services.AddNoeMultiplayer();
        services.AddNoeMultiplayer(); // Duplicate registration must be guarded.
        services.AddNoeSqliteMultiplayerStore();
        services.AddSingleton<ISqliteWriteExecutor>(_ =>
        {
            Interlocked.Increment(ref writerFactoryCalls);
            return writer;
        });
        services.AddSingleton<INoeQueue>(_ =>
        {
            Interlocked.Increment(ref queueFactoryCalls);
            return fakeQueue;
        });

        await using ServiceProvider sp = services.BuildServiceProvider();

        IHostedService[] hostedServices = sp.GetServices<IHostedService>().ToArray();
        NeedsYouClaimExpiryWorker worker = Assert.Single(hostedServices.OfType<NeedsYouClaimExpiryWorker>());

        Assert.Equal(0, Volatile.Read(ref queueFactoryCalls));
        Assert.Equal(0, Volatile.Read(ref writerFactoryCalls));

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);
        if (worker.ExecuteTask is not null)
        {
            await worker.ExecuteTask.WaitAsync(cts.Token);
        }

        await worker.StopAsync(cts.Token);

        Assert.Equal(1, Volatile.Read(ref queueFactoryCalls));
        Assert.Equal(1, Volatile.Read(ref writerFactoryCalls));
    }

    [Fact]
    public async Task MissingQueueOrMultiplayerServiceExitsCleanlyWithoutThrowing()
    {
        // Case 1: AddNoeMultiplayer registered, but no INoeQueue.
        {
            var services = new ServiceCollection();
            services.AddNoeMultiplayer();
            await using ServiceProvider sp = services.BuildServiceProvider();

            var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));

            await worker.StartAsync(cts.Token);
            if (worker.ExecuteTask is not null)
            {
                await worker.ExecuteTask.WaitAsync(cts.Token);
            }

            await worker.StopAsync(cts.Token);
        }

        // Case 2: INoeQueue registered, but no MultiplayerService.
        {
            var queue = new ChannelTestQueue();
            var services = new ServiceCollection();
            services.AddSingleton<INoeQueue>(queue);
            await using ServiceProvider sp = services.BuildServiceProvider();

            using var worker = new NeedsYouClaimExpiryWorker(sp);
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));

            await worker.StartAsync(cts.Token);
            if (worker.ExecuteTask is not null)
            {
                await worker.ExecuteTask.WaitAsync(cts.Token);
            }

            await worker.StopAsync(cts.Token);
            Assert.False(queue.ConsumeCalled);
        }
    }

    [Fact]
    public async Task ValidLeasesInvokeTryReopenExpiredClaimAndAckBothReopenedAndStale()
    {
        var clock = new FakeTimeProvider(BaseTime);
        var queue = new ChannelTestQueue();
        var store = new InMemoryMultiplayerStore();

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(clock);
        services.AddSingleton<IMultiplayerStore>(store);
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeMultiplayer();

        await using ServiceProvider sp = services.BuildServiceProvider();
        var multiplayer = sp.GetRequiredService<MultiplayerService>();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());

        var workspace = WorkspaceId.New();
        var project = ProjectId.New();
        var actor = new Principal(PrincipalKind.User, UserId: UserId.New(), WorkspaceRole: WorkspaceRole.Collaborator, WorkspaceId: workspace);
        var request = new NeedsYouRequestRecord(
            RequestId: RequestId.New(),
            WorkspaceId: workspace,
            ProjectId: project,
            ThreadId: ThreadId.New(),
            Kind: NeedsYouKind.Decision,
            State: NeedsYouState.Open,
            Title: "Need confirmation",
            Version: 1,
            AuthorityTerm: multiplayer.CurrentTerm,
            CreatedAt: BaseTime,
            UpdatedAt: BaseTime);

        await multiplayer.RegisterNeedsYouRequestAsync(request);

        // Claim #1 (version 2), then renew -> Claim #2 (version 3).
        NeedsYouClaimResult firstClaim = (await multiplayer.ClaimNeedsYouAsync(request.RequestId, actor)).Value;
        clock.Advance(TimeSpan.FromMinutes(2));
        NeedsYouClaimResult renewedClaim = (await multiplayer.ClaimNeedsYouAsync(request.RequestId, actor)).Value;

        // Advance past renewed claim expiry so the renewed deadline is due and the first is stale.
        clock.SetUtcNow(renewedClaim.ClaimExpiresAt!.Value);

        // Enqueue both deadlines directly as leases: stale version first, then due version.
        QueueLease staleLease = CreateLease(
            id: 1,
            new NeedsYouClaimDeadline(firstClaim.RequestId, firstClaim.Version, firstClaim.ClaimExpiresAt!.Value));
        QueueLease dueLease = CreateLease(
            id: 2,
            new NeedsYouClaimDeadline(renewedClaim.RequestId, renewedClaim.Version, renewedClaim.ClaimExpiresAt.Value));

        queue.PushLease(staleLease);
        queue.PushLease(dueLease);
        queue.Complete();

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);
        await worker.ExecuteTask!.WaitAsync(cts.Token);
        await worker.StopAsync(cts.Token);

        Assert.Equal(NeedsYouClaimDeadline.Queue, queue.ConsumedQueue);
        Assert.Equal(QueueLane.Default, queue.ConsumedLane);
        Assert.Equal([1L, 2L], queue.AckedLeaseIds);
        Assert.Empty(queue.Nacks);

        NeedsYouRequestRecord? finalState = await store.GetNeedsYouRequestAsync(request.RequestId, default);
        Assert.NotNull(finalState);
        Assert.Equal(NeedsYouState.Open, finalState.State);
        Assert.Equal(renewedClaim.Version + 1, finalState.Version);
        Assert.Null(finalState.ClaimedByUserId);
        Assert.Null(finalState.ClaimExpiresAt);
    }

    [Fact]
    public async Task ValidLeasePassesExactRequestIdVersionAndExpiryToStoreAndAcksOnBothOutcomes()
    {
        var clock = new FakeTimeProvider(BaseTime.AddMinutes(10));
        var queue = new ChannelTestQueue();
        var store = Substitute.For<IMultiplayerStore>();

        var reqReopened = RequestId.New();
        var reqStale = RequestId.New();
        DateTimeOffset exp1 = BaseTime.AddMinutes(5);
        DateTimeOffset exp2 = BaseTime.AddMinutes(8);

        store.TryReopenExpiredClaimAsync(reqReopened, 2, exp1, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));
        store.TryReopenExpiredClaimAsync(reqStale, 3, exp2, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(false));

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(clock);
        services.AddSingleton<IMultiplayerStore>(store);
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeMultiplayer();

        await using ServiceProvider sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());

        queue.PushLease(CreateLease(10, new NeedsYouClaimDeadline(reqReopened, 2, exp1)));
        queue.PushLease(CreateLease(11, new NeedsYouClaimDeadline(reqStale, 3, exp2)));
        queue.Complete();

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);
        await worker.ExecuteTask!.WaitAsync(cts.Token);
        await worker.StopAsync(cts.Token);

        await store.Received(1).TryReopenExpiredClaimAsync(
            reqReopened, 2, exp1, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>());
        await store.Received(1).TryReopenExpiredClaimAsync(
            reqStale, 3, exp2, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>());

        Assert.Equal([10L, 11L], queue.AckedLeaseIds);
        Assert.Empty(queue.Nacks);
    }

    [Fact]
    public async Task MalformedPayloadsAreDeadLetteredWithoutCrashingWorkerLoop()
    {
        var clock = new FakeTimeProvider(BaseTime.AddMinutes(10));
        var queue = new ChannelTestQueue();
        var store = Substitute.For<IMultiplayerStore>();
        var validRequestId = RequestId.New();
        DateTimeOffset validExpiry = BaseTime.AddMinutes(5);

        store.TryReopenExpiredClaimAsync(
                validRequestId, 2, validExpiry, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(clock);
        services.AddSingleton<IMultiplayerStore>(store);
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeMultiplayer();

        await using ServiceProvider sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());

        queue.PushLease(CreateRawLease(101, "{not-valid-json"));
        queue.PushLease(CreateRawLease(102, "null"));
        queue.PushLease(CreateRawLease(103, "{}"));
        queue.PushLease(CreateRawLease(104, """{"requestId":"req-1","expectedVersion":0,"expectedExpiresAtUtc":"2026-12-18T17:05:00Z"}"""));
        queue.PushLease(CreateRawLease(105, """{"requestId":"req-1","expectedVersion":2}"""));
        queue.PushLease(CreateRawLease(106, "   "));
        queue.PushLease(CreateLease(107, new NeedsYouClaimDeadline(validRequestId, 2, validExpiry)));
        queue.Complete();

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);
        await worker.ExecuteTask!.WaitAsync(cts.Token);
        await worker.StopAsync(cts.Token);

        Assert.Equal(6, queue.Nacks.Count);
        Assert.Equal([101L, 102L, 103L, 104L, 105L, 106L], queue.Nacks.Select(n => n.LeaseId));
        Assert.All(queue.Nacks, n => Assert.True(n.Failure.Permanent));
        Assert.Equal([107L], queue.AckedLeaseIds);
    }

    [Fact]
    public async Task TransientFailureNacksWithRetryDelayWithoutCrashingWorkerLoop()
    {
        var clock = new FakeTimeProvider(BaseTime.AddMinutes(10));
        var queue = new ChannelTestQueue();
        var store = Substitute.For<IMultiplayerStore>();

        var failingRequest = RequestId.New();
        var succeedingRequest = RequestId.New();
        DateTimeOffset expiry = BaseTime.AddMinutes(5);

        store.TryReopenExpiredClaimAsync(
                failingRequest, 2, expiry, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>())
            .Returns(_ => ValueTask.FromException<bool>(new IOException("transient sqlite busy")));
        store.TryReopenExpiredClaimAsync(
                succeedingRequest, 4, expiry, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(clock);
        services.AddSingleton<IMultiplayerStore>(store);
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeMultiplayer();

        await using ServiceProvider sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());

        queue.PushLease(CreateLease(201, new NeedsYouClaimDeadline(failingRequest, 2, expiry)));
        queue.PushLease(CreateLease(202, new NeedsYouClaimDeadline(succeedingRequest, 4, expiry)));
        queue.Complete();

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);
        await worker.ExecuteTask!.WaitAsync(cts.Token);
        await worker.StopAsync(cts.Token);

        var nack = Assert.Single(queue.Nacks);
        Assert.Equal(201L, nack.LeaseId);
        Assert.False(nack.Failure.Permanent);
        Assert.NotNull(nack.Failure.RetryAfter);
        Assert.True(nack.Failure.RetryAfter > TimeSpan.Zero);
        Assert.Equal([202L], queue.AckedLeaseIds);
    }

    [Fact]
    public async Task StopAsyncCancelsConsumeLoopCleanly()
    {
        var queue = new ChannelTestQueue();
        var services = new ServiceCollection();
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeMultiplayer();

        await using ServiceProvider sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);
        await queue.ConsumeStarted.WaitAsync(cts.Token);
        await worker.StopAsync(cts.Token);

        Assert.True(worker.ExecuteTask is null || worker.ExecuteTask.IsCompletedSuccessfully);
    }

    [Fact]
    public async Task ConsumeLoopRetriesAfterTransientExceptionWithBackoffAndExitsCleanlyOnCompletion()
    {
        var clock = new TimerTrackingFakeTimeProvider(BaseTime.AddMinutes(10));
        var queue = new ChannelTestQueue();
        queue.FailNextConsumeWith(new IOException("transient consume stream failure"));

        var store = Substitute.For<IMultiplayerStore>();
        var requestId = RequestId.New();
        DateTimeOffset expiry = BaseTime.AddMinutes(5);
        DateTimeOffset expectedNowAfterBackoff = BaseTime.AddMinutes(10).AddSeconds(5);
        store.TryReopenExpiredClaimAsync(
                requestId, 2, expiry, expectedNowAfterBackoff, Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));

        queue.PushLease(CreateLease(301, new NeedsYouClaimDeadline(requestId, 2, expiry)));
        queue.Complete();

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(clock);
        services.AddSingleton<IMultiplayerStore>(store);
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeMultiplayer();

        await using ServiceProvider sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<NeedsYouClaimExpiryWorker>());

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await worker.StartAsync(cts.Token);

        // Wait until the worker catches the first ConsumeAsync failure and enters retry backoff delay.
        await clock.TimerCreated.WaitAsync(cts.Token);
        Assert.Equal(1, queue.ConsumeAttempts);

        // Advance past TransientRetryDelay (5s) to trigger the second ConsumeAsync attempt.
        clock.Advance(TimeSpan.FromSeconds(5));
        await worker.ExecuteTask!.WaitAsync(cts.Token);
        await worker.StopAsync(cts.Token);

        Assert.Equal(2, queue.ConsumeAttempts);
        Assert.Equal([301L], queue.AckedLeaseIds);
        Assert.Empty(queue.Nacks);
        await store.Received(1).TryReopenExpiredClaimAsync(
            requestId, 2, expiry, clock.GetUtcNow(), Arg.Any<AuthorityTerm>(), Arg.Any<CancellationToken>());
    }

    private static QueueLease CreateLease(long id, NeedsYouClaimDeadline payload) =>
        CreateRawLease(id, JsonSerializer.Serialize(payload, NoeJsonConventions.Options));

    private static QueueLease CreateRawLease(long id, string payloadJson) => new(
        Id: id,
        Seq: id,
        Queue: NeedsYouClaimDeadline.Queue,
        Lane: QueueLane.Default,
        PayloadJson: payloadJson,
        PayloadDigest: Sha256Digest.Compute(payloadJson),
        Attempt: 1,
        MaxAttempts: 8,
        LeaseToken: id,
        LeaseOwner: "test-worker",
        LeaseExpiresAt: BaseTime.AddMinutes(1));

    private sealed class TimerTrackingFakeTimeProvider(DateTimeOffset startDateTime) : FakeTimeProvider(startDateTime)
    {
        private readonly TaskCompletionSource _timerCreated = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Task TimerCreated => _timerCreated.Task;

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            ITimer timer = base.CreateTimer(callback, state, dueTime, period);
            _timerCreated.TrySetResult();
            return timer;
        }
    }

    private sealed class ChannelTestQueue : INoeQueue
    {
        private readonly Channel<QueueLease> _channel = Channel.CreateUnbounded<QueueLease>();
        private readonly TaskCompletionSource _consumeStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        private Exception? _nextConsumeFailure;
        private int _consumeAttempts;

        public QueueName? ConsumedQueue { get; private set; }
        public QueueLane? ConsumedLane { get; private set; }
        public bool ConsumeCalled { get; private set; }
        public int ConsumeAttempts => Volatile.Read(ref _consumeAttempts);
        public Task ConsumeStarted => _consumeStarted.Task;
        public List<long> AckedLeaseIds { get; } = [];
        public List<(long LeaseId, QueueFailure Failure)> Nacks { get; } = [];

        public void FailNextConsumeWith(Exception exception) => _nextConsumeFailure = exception;
        public void PushLease(QueueLease lease) => Assert.True(_channel.Writer.TryWrite(lease));
        public void Complete() => _channel.Writer.TryComplete();

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct) =>
            ValueTask.FromResult(new EnqueueResult(
                1, 1, queue, request.Lane, Sha256Digest.Compute(request.PayloadJson), EnqueueStatus.Enqueued));

        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            throw new NotSupportedException();

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) =>
            throw new NotSupportedException();

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct) =>
            throw new NotSupportedException();

        public async IAsyncEnumerable<QueueLease> ConsumeAsync(
            QueueName queue,
            QueueLane lane,
            ConsumeOptions options,
            [EnumeratorCancellation] CancellationToken ct)
        {
            Interlocked.Increment(ref _consumeAttempts);
            ConsumeCalled = true;
            ConsumedQueue = queue;
            ConsumedLane = lane;
            _consumeStarted.TrySetResult();

            Exception? failure = Interlocked.Exchange(ref _nextConsumeFailure, null);
            if (failure is not null)
            {
                throw failure;
            }

            await foreach (QueueLease lease in _channel.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                yield return lease;
            }
        }

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct)
        {
            AckedLeaseIds.Add(lease.Id);
            return ValueTask.FromResult(true);
        }

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct)
        {
            Nacks.Add((lease.Id, failure));
            return ValueTask.FromResult(failure.Permanent ? NackOutcome.DeadLettered : NackOutcome.Requeued);
        }

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) =>
            ValueTask.FromResult(true);

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) =>
            ValueTask.FromResult(true);
    }
}
