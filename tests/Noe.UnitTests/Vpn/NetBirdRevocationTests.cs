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

    [Fact]
    public async Task RevocationWorker_RecoversLegacyDeadLetterWithoutPriorMetadata_AndDoesNotReimportAfterRestart()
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
            const string keyId = "2531583362";
            var legacyMeta = new NetBirdSetupKeyMetadata(keyId, ["grp-sandbox"], clock.GetUtcNow(), Revoked: false);

            // Seed a pre-FX-VPNBUD dead-letter row with NO persistent metadata file in NetBirdSetupKeyStore.
            var notifier = new CommitNotifier();
            await using (var writer = new MainSqliteWriterActor(db, notifier))
            await using (var scheduler = new DeadlineScheduler(clock))
            using (var queue = new SqliteQueueEngine(writer, notifier, scheduler, engineOptions, clock))
            {
                await writer.RunWithBarrierAsync((connection, ct) => QueueSchemaInitializer.InitializeAsync(connection, ct));
                var legacyPayload = $$"""{"KeyId":"{{keyId}}","OriginalGroups":["grp-sandbox"],"RevokeAtUtc":"{{legacyMeta.RevokeAtUtc:O}}","Revoked":false}""";
                await queue.EnqueueAsync(name, new EnqueueRequest
                {
                    IdempotencyKey = $"revoke:{keyId}",
                    NotBefore = legacyMeta.RevokeAtUtc,
                    PayloadJson = legacyPayload
                }, CancellationToken.None);

                for (int attempt = 1; attempt <= 8; attempt++)
                {
                    var lease = Assert.Single(await queue.DequeueAsync(name, QueueLane.Default, 1,
                        TimeSpan.FromMinutes(1), CancellationToken.None));
                    var outcome = await queue.NackAsync(lease, new QueueFailure("offline"), CancellationToken.None);
                    Assert.Equal(attempt < 8 ? NackOutcome.Requeued : NackOutcome.DeadLettered, outcome);
                }

                Assert.Single(await queue.ListDeadLettersAsync(name));
            }

            Assert.Empty(new NetBirdSetupKeyStore(directory.FullName).ListPending());
            Assert.Null(new NetBirdSetupKeyStore(directory.FullName).Get(keyId));

            // First startup after upgrade: discovers the orphaned dead-letter, restores metadata, schedules g1, revokes.
            int calls = 0;
            var handler = new RecordingHandler((_, _) =>
            {
                calls++;
                return ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json"));
            });
            using var http = new HttpClient(handler);
            await RunWorkerUntilIdleAsync(db, options, engineOptions, clock, http);

            Assert.Equal(1, calls);
            var stored = new NetBirdSetupKeyStore(directory.FullName).Get(keyId);
            Assert.NotNull(stored);
            Assert.True(stored.Revoked);
            Assert.Equal(1, stored.RescheduleGeneration);

            // Second startup with metadata present as Revoked=true: must not call revoke again.
            await RunWorkerUntilIdleAsync(db, options, engineOptions, clock, http);
            Assert.Equal(1, calls);

            // Third startup even if setup-key metadata file was removed (handled-dead-letters.json remains):
            // must NOT re-import the already-handled legacy dead-letter row endlessly.
            var stateDir = Path.Combine(directory.FullName, "netbird");
            foreach (var file in Directory.EnumerateFiles(stateDir, "setup-key-*.json"))
                File.Delete(file);
            Assert.Null(new NetBirdSetupKeyStore(directory.FullName).Get(keyId));

            await RunWorkerUntilIdleAsync(db, options, engineOptions, clock, http);
            Assert.Equal(1, calls);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task RevocationWorker_ReschedulesImmediately_WhenFinalAttemptExceedsVisibilityTimeoutAndNackReturnsLeaseLost()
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
            }

            // Startup bumps g0 -> g1. Attempts 1..7 on g1 return 503; attempt 8 advances the clock past the
            // worker's 2-minute visibility timeout so NackAsync returns LeaseLost instead of DeadLettered.
            int calls = 0;
            var handler = new RecordingHandler((_, _) =>
            {
                int call = ++calls;
                if (call <= 7)
                    return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                if (call == 8)
                {
                    clock.Advance(TimeSpan.FromMinutes(3));
                    return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                }
                return ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json"));
            });
            using var http = new HttpClient(handler);
            await RunWorkerUntilIdleAsync(db, options, engineOptions, clock, http);

            // Without restarting the worker, generation 2 must have been scheduled and succeeded on call 9.
            Assert.Equal(9, calls);
            var stored = new NetBirdSetupKeyStore(directory.FullName).Get(keyId);
            Assert.NotNull(stored);
            Assert.True(stored.Revoked);
            Assert.Equal(2, stored.RescheduleGeneration);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task RevocationWorker_DoesNotDoubleSchedule_WhenLeaseLostButItemIsStillLeasedOrReady()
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
            }

            // Startup bumps g0 -> g1. Attempt 1 exceeds the visibility timeout (attempts=1 < max_attempts=8),
            // so NackAsync returns LeaseLost and RecoverExpiredLeases moves it back to ready (NOT dead).
            // The worker must NOT bump to g2; it retries g1 attempt 2 and succeeds.
            int calls = 0;
            var handler = new RecordingHandler((_, _) =>
            {
                if (++calls == 1)
                {
                    clock.Advance(TimeSpan.FromMinutes(3));
                    return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                }
                return ToResponse(LoadFixture("netbird_setup_keys_revoke_200.json"));
            });
            using var http = new HttpClient(handler);
            await RunWorkerUntilIdleAsync(db, options, engineOptions, clock, http);

            Assert.Equal(2, calls);
            var stored = new NetBirdSetupKeyStore(directory.FullName).Get(keyId);
            Assert.NotNull(stored);
            Assert.True(stored.Revoked);
            Assert.Equal(1, stored.RescheduleGeneration);
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }

    private static async Task RunWorkerUntilIdleAsync(
        string db, NetBirdOptions options, QueueEngineOptions engineOptions, FakeTimeProvider clock, HttpClient http)
    {
        var idle = new IdleNotifier();
        await using var writer = new MainSqliteWriterActor(db, idle);
        await using var scheduler = new DeadlineScheduler(clock);
        using var queue = new SqliteQueueEngine(writer, idle, scheduler, engineOptions, clock);
        await queue.RecoverAndSeedDeadlinesAsync();
        var services = new ServiceCollection();
        services.AddSingleton(options);
        services.AddSingleton<INoeQueue>(queue);
        services.AddNoeVpn();
        services.AddSingleton(new NetBirdApiClient(http, options));
        using var sp = services.BuildServiceProvider();
        var worker = Assert.Single(sp.GetServices<IHostedService>().OfType<BackgroundService>());
        await worker.StartAsync(CancellationToken.None);
        try
        {
            var completion = await Task.WhenAny(idle.Idle.Task, worker.ExecuteTask!).WaitAsync(TimeSpan.FromSeconds(10));
            await completion;
        }
        finally
        {
            await worker.StopAsync(CancellationToken.None);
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
