using System.Net;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Vpn;
using NSubstitute;

namespace Noe.UnitTests.Vpn;

public sealed partial class NetBirdProviderTests
{
    private static INoeQueue AcceptingQueue()
    {
        var queue = Substitute.For<INoeQueue>();
        queue.EnqueueAsync(Arg.Any<QueueName>(), Arg.Any<EnqueueRequest>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new EnqueueResult(1, 1, default, QueueLane.Default, default, EnqueueStatus.Enqueued)));
        return queue;
    }

    [Fact]
    public async Task CreateEnrollment_WithoutQueueRefusesBeforeIssuingSetupKey()
    {
        var (provider, handler, _) = CreateSut(CreateOptions(), (_, _) => throw new InvalidOperationException());
        using var lifetime = provider;
        var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(15));
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.CreateEnrollmentAsync(request, CancellationToken.None));
        Assert.Contains(nameof(INoeQueue), error.Message);
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task RevocationWorker_WithoutQueueFailsIfPendingKeysExist()
    {
        var keys = new NetBirdSetupKeyStore();
        keys.Save(new NetBirdSetupKeyMetadata("pending", [], DateTimeOffset.UnixEpoch, false));
        var services = new ServiceCollection();
        services.AddSingleton<INetBirdSetupKeyStore>(keys);
        services.AddNoeVpn();
        using var sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<BackgroundService>());
        await worker.StartAsync(CancellationToken.None);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => worker.ExecuteTask!);
        Assert.Contains(nameof(INoeQueue), error.Message);
        Assert.Single(keys.ListPending());
    }

    [Fact]
    public void RevocationWorker_ConstructionDoesNotResolveQueueOrProviderBeforeDatabaseInitialization()
    {
        var services = new ServiceCollection();
        services.AddSingleton<INoeQueue>(_ => throw new InvalidOperationException("writer lock acquired too early"));
        services.AddSingleton<NetBirdMeshProvider>(_ => throw new InvalidOperationException("provider resolved too early"));
        services.AddNoeVpn();
        using var sp = services.BuildServiceProvider();
        Assert.Single(sp.GetServices<IHostedService>().OfType<BackgroundService>());
    }

    [Theory]
    [InlineData(HttpStatusCode.NotFound, "not_found")]
    [InlineData(HttpStatusCode.OK, "expired")]
    public async Task Revoke_AbsentOrExpiredKeyCompletesPendingRevocation(HttpStatusCode status, string state)
    {
        var options = CreateOptions();
        var (provider, handler, _) = CreateSut(options, (req, _) => req.Method == HttpMethod.Post
            ? ToResponse(LoadFixture("netbird_setup_keys_create_200.json"))
            : JsonResponse("""{"id":"2531583362","revoked":false,"state":"expired"}""", status), AcceptingQueue());
        using var lifetime = provider;
        var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(15));
        var enrollment = await provider.CreateEnrollmentAsync(request, CancellationToken.None);
        var result = await provider.RevokeEnrollmentAsync(enrollment, CancellationToken.None);
        Assert.True(result.Revoked);
        Assert.Equal(state, result.State);
        Assert.True((await provider.RevokeEnrollmentAsync(enrollment, CancellationToken.None)).Revoked);
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task RevocationWorker_RecoversDeadSqliteJobAfterRestartAndAgainWithoutRestart()
    {
        var directory = Directory.CreateTempSubdirectory();
        try
        {
            var db = Path.Combine(directory.FullName, "noe.db");
            var clock = new FakeTimeProvider();
            var options = CreateOptions(timeProvider: clock);
            options.DataDirectory = directory.FullName;
            var name = new QueueName("netbird-setup-key-revoke");
            var engineOptions = new QueueEngineOptions { BackoffBase = TimeSpan.Zero };
            var notifier = new CommitNotifier();
            string keyId;
            await using (var writer = new MainSqliteWriterActor(db, notifier))
            await using (var scheduler = new DeadlineScheduler(clock))
            using (var queue = new SqliteQueueEngine(writer, notifier, scheduler, engineOptions, clock))
            {
                await writer.RunWithBarrierAsync((connection, ct) => QueueSchemaInitializer.InitializeAsync(connection, ct));
                var (issuer, _, _) = CreateSut(options, (_, _) => ToResponse(LoadFixture("netbird_setup_keys_create_200.json")), queue);
                using var lifetime = issuer;
                var request = new EnrollmentRequest(new SandboxId("ab12cd34ef"), 1, TimeSpan.FromMinutes(15));
                keyId = (await issuer.CreateEnrollmentDetailedAsync(request, CancellationToken.None)).SetupKeyId;
                clock.Advance(request.ExpiresIn);
                for (int attempt = 1; attempt <= 8; attempt++)
                {
                    var lease = Assert.Single(await queue.DequeueAsync(name, QueueLane.Default, 1,
                        TimeSpan.FromMinutes(1), CancellationToken.None));
                    var outcome = await queue.NackAsync(lease, new QueueFailure("offline"), CancellationToken.None);
                    Assert.Equal(attempt < 8 ? NackOutcome.Requeued : NackOutcome.DeadLettered, outcome);
                }

                var dead = Assert.Single(await queue.ListDeadLettersAsync(name));
                Assert.Equal(8, dead.Attempts);
                var replay = await queue.EnqueueAsync(name, new EnqueueRequest
                {
                    IdempotencyKey = dead.IdempotencyKey,
                    PayloadJson = dead.PayloadJson
                }, CancellationToken.None);
                Assert.Equal(EnqueueStatus.Deduplicated, replay.Status);
                Assert.Equal(dead.Id, replay.ItemId);
            }

            // Simulate a crash immediately after the final NACK, before the worker can schedule a retry.
            var restarted = new IdleNotifier();
            await using var newWriter = new MainSqliteWriterActor(db, restarted);
            await using var newScheduler = new DeadlineScheduler(clock);
            using var newQueue = new SqliteQueueEngine(newWriter, restarted, newScheduler, engineOptions, clock);
            await newQueue.RecoverAndSeedDeadlinesAsync();
            int calls = 0;
            var handler = new RecordingHandler((_, _) => ++calls <= 8
                ? new HttpResponseMessage(HttpStatusCode.ServiceUnavailable)
                : ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json")));
            using var http = new HttpClient(handler);
            var services = new ServiceCollection();
            services.AddSingleton(options);
            services.AddSingleton<INoeQueue>(newQueue);
            services.AddNoeVpn();
            services.AddSingleton(new NetBirdApiClient(http, options));
            using var sp = services.BuildServiceProvider();
            var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<BackgroundService>());
            await worker.StartAsync(CancellationToken.None);
            try
            {
                // Backoff is zero, so the first idle wait follows all immediately due deliveries and ACKs.
                var completion = await Task.WhenAny(restarted.Idle.Task, worker.ExecuteTask!).WaitAsync(TimeSpan.FromSeconds(10));
                await completion;
            }
            finally
            {
                await worker.StopAsync(CancellationToken.None);
            }

            Assert.Equal(9, calls);
            Assert.All(handler.Requests, r => Assert.Equal("/api/setup-keys/" + keyId, r.Path));
            var deadRows = await newQueue.ListDeadLettersAsync(name);
            Assert.Equal(2, deadRows.Count);
            Assert.Equal(2, deadRows.Select(row => row.IdempotencyKey).Distinct().Count());
            var stored = new NetBirdSetupKeyStore(directory.FullName).Get(keyId);
            Assert.NotNull(stored);
            Assert.Equal(2, stored.RescheduleGeneration);
            Assert.True(stored.Revoked);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private sealed class IdleNotifier : ICommitNotifier
    {
        private readonly CommitNotifier _inner = new();
        public TaskCompletionSource Idle { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq) => _inner.Publish(topics, commitSeq);

        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct)
        {
            Idle.TrySetResult();
            return _inner.WaitAsync(topics, afterSeq, ct);
        }
    }
}
