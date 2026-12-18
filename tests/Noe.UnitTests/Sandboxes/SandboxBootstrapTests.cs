using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Entities;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.StaticHost;
using NSubstitute;

namespace Noe.UnitTests.Sandboxes;

public sealed class SandboxBootstrapTests
{
    private const string TestExternalIdValue = "ab12cd34ef";
    private const string TestApiKey = "sk_live_test_redacted";
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 19, 30, 0, TimeSpan.Zero);

    private static string FindFixturesDirectory()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            string candidate = Path.Combine(dir.FullName, "tests", "Noe.SandboxSmokeTests", "Fixtures");
            if (Directory.Exists(candidate))
                return candidate;
            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException(
            $"Could not locate tests/Noe.SandboxSmokeTests/Fixtures starting from '{AppContext.BaseDirectory}'.");
    }

    private static JsonDocument LoadFixture(string fileName)
    {
        string path = Path.Combine(FindFixturesDirectory(), fileName);
        Assert.True(File.Exists(path), $"Expected fixture file at '{path}'.");
        return JsonDocument.Parse(File.ReadAllText(path, Encoding.UTF8));
    }

    private static SandboxBootstrapOptions CreateFastOptions(Func<string>? webhookSecretProvider = null) =>
        new()
        {
            BootstrapTokenTtl = TimeSpan.FromMinutes(15),
            DefaultReadinessDeadline = TimeSpan.FromSeconds(5),
            DefaultWakeDeadline = TimeSpan.FromSeconds(10),
            PollInitialBackoff = TimeSpan.FromMilliseconds(50),
            PollMaxBackoff = TimeSpan.FromMilliseconds(200),
            PollJitterFactor = 0.2,
            WebhookSigningSecretProvider = webhookSecretProvider
        };

    private static SandboxInfo CreateSandboxInfo(
        SandboxExternalId externalId,
        SandboxState state,
        string? pool = "default",
        IReadOnlyDictionary<string, string>? metadata = null,
        SandboxId? sandboxId = null) =>
        new(
            SandboxId: sandboxId ?? new SandboxId($"sbx-{externalId.Value}"),
            ExternalId: externalId,
            PoolName: pool ?? "default",
            RuntimeType: SandboxPoolType.Default,
            Region: "us",
            Shape: SandboxShape.Small4x16,
            DiskGb: SandboxDefaults.DefaultDiskGb,
            State: state,
            StateVersion: 1,
            Generation: new JournalGeneration(1),
            OwnerEpoch: OwnerEpoch.New(),
            AutoSleep: true,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: SandboxDefaults.DefaultGuestPort,
            CreatedAtUtc: FixedNow,
            UpdatedAtUtc: FixedNow,
            Metadata: metadata);

    private static GuestReadiness CreateReadiness(
        SandboxExternalId id,
        GuestReadinessStage stage,
        bool? livezOk = null,
        bool? authOk = null,
        bool? syncOk = null,
        bool? execOk = null,
        string? blockingReason = null)
    {
        bool l = livezOk ?? stage >= GuestReadinessStage.ProcessAlive;
        bool a = authOk ?? stage >= GuestReadinessStage.Authenticated;
        bool s = syncOk ?? stage >= GuestReadinessStage.StateSynchronized;
        bool e = execOk ?? stage >= GuestReadinessStage.ExecutionReady;

        return new GuestReadiness(
            ExternalId: id,
            Stage: stage,
            LivezOk: l,
            BootstrapAuthenticated: a,
            StateSynchronized: s,
            ExecutionReady: e,
            CheckedAtUtc: FixedNow,
            BlockingReason: blockingReason);
    }

    // -------------------------------------------------------------------------
    // 1. Single-use bootstrap token, SHA-256 storage, PATCH unset & secret hygiene
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BootstrapToken_SingleUseHashedStorage_SecondUseRejected_AndNeverLogged()
    {
        var time = new FakeTimeProvider(FixedNow);
        var provider = new FakeSandboxProvider();
        var tokenStore = new InMemoryBootstrapTokenStore();
        var envCleaner = new RecordingBootstrapEnvCleaner();
        var stateTracker = new InMemorySandboxStateTracker();
        var logger = new CapturingLogger<SandboxBootstrapCoordinator>();

        var revokerCalls = new List<string>();
        var coordinator = new SandboxBootstrapCoordinator(
            provider,
            tokenStore,
            envCleaner,
            stateTracker,
            CreateFastOptions(),
            timeProvider: time,
            logger: logger);

        var sandboxId = new SandboxId("sbx-boot-001");
        var externalId = new SandboxExternalId(TestExternalIdValue);
        var peerId = new PeerId("peer-sbx-001");
        var generation = new JournalGeneration(3);
        const string setupKeyId = "sk_nb_oneoff_001";

        BootstrapTokenIssuance issued = await coordinator.IssueBootstrapTokenAsync(
            new BootstrapTokenRequest(sandboxId, peerId, generation, externalId, setupKeyId));

        // 32-byte CSPRNG token prefixed with noe_boot_ (~52 chars)
        Assert.StartsWith("noe_boot_", issued.RawToken, StringComparison.Ordinal);
        Assert.True(issued.RawToken.Length >= 50);
        Assert.Equal(FixedNow + TimeSpan.FromMinutes(15), issued.ExpiresAtUtc);

        // ToString() must redact raw token
        Assert.DoesNotContain(issued.RawToken, issued.ToString(), StringComparison.Ordinal);
        Assert.Contains("[REDACTED]", issued.ToString(), StringComparison.Ordinal);

        // Store holds ONLY SHA-256 hash — never raw token
        BootstrapTokenRecord? stored = await tokenStore.GetRecordAsync(sandboxId);
        Assert.NotNull(stored);
        string expectedHashHex = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(issued.RawToken)));
        Assert.Equal(expectedHashHex, stored.TokenHash.Value);
        Assert.False(stored.IsRedeemed);
        Assert.DoesNotContain(issued.RawToken, stored.ToString(), StringComparison.Ordinal);

        // Wrong token rejected without invalidating valid token or invoking cleanup
        BootstrapCompletionResult wrongResult = await coordinator.CompleteBootstrapAsync(
            sandboxId,
            "noe_boot_wrong_token_value",
            revokeMeshSetupKeyCallback: (id, _) => { revokerCalls.Add(id); return Task.CompletedTask; });

        Assert.False(wrongResult.Succeeded);
        Assert.Equal(BootstrapRedemptionStatus.InvalidToken, wrongResult.Status);
        Assert.Empty(envCleaner.UnsetCalls);
        Assert.Empty(revokerCalls);

        // Binding mismatch (wrong generation) rejected without invalidating
        BootstrapCompletionResult mismatchResult = await coordinator.CompleteBootstrapAsync(
            sandboxId,
            issued.RawToken,
            expectedPeerId: peerId,
            expectedGeneration: new JournalGeneration(99));

        Assert.False(mismatchResult.Succeeded);
        Assert.Equal(BootstrapRedemptionStatus.BindingMismatch, mismatchResult.Status);
        Assert.Empty(envCleaner.UnsetCalls);

        // First valid redemption succeeds, revokes NetBird setup key, and invokes PATCH unset
        BootstrapCompletionResult first = await coordinator.CompleteBootstrapAsync(
            sandboxId,
            issued.RawToken,
            expectedPeerId: peerId,
            expectedGeneration: generation,
            revokeMeshSetupKeyCallback: (id, _) => { revokerCalls.Add(id); return Task.CompletedTask; });

        Assert.True(first.Succeeded);
        Assert.Equal(BootstrapRedemptionStatus.Succeeded, first.Status);
        Assert.True(first.EnvUnsetAttempted);
        Assert.True(first.EnvUnsetSucceeded);
        Assert.Null(first.EnvUnsetError);
        Assert.True(first.MeshSetupKeyRevokeAttempted);
        Assert.True(first.MeshSetupKeyRevoked);
        Assert.Null(first.MeshSetupKeyRevokeError);
        Assert.Equal([externalId], envCleaner.UnsetCalls);
        Assert.Equal([setupKeyId], revokerCalls);

        // Record is now atomically marked redeemed
        BootstrapTokenRecord? afterRedeem = await tokenStore.GetRecordAsync(sandboxId);
        Assert.NotNull(afterRedeem);
        Assert.True(afterRedeem.IsRedeemed);

        // Second use MUST be rejected and must NOT re-invoke cleanup callbacks
        BootstrapCompletionResult replay = await coordinator.CompleteBootstrapAsync(
            sandboxId,
            issued.RawToken,
            expectedPeerId: peerId,
            expectedGeneration: generation,
            revokeMeshSetupKeyCallback: (id, _) => { revokerCalls.Add(id); return Task.CompletedTask; });

        Assert.False(replay.Succeeded);
        Assert.Equal(BootstrapRedemptionStatus.AlreadyRedeemed, replay.Status);
        Assert.Single(envCleaner.UnsetCalls);
        Assert.Single(revokerCalls);

        // Raw token and setup key NEVER appear in logs
        Assert.NotEmpty(logger.Messages);
        Assert.All(logger.Messages, msg =>
        {
            Assert.DoesNotContain(issued.RawToken, msg, StringComparison.Ordinal);
            Assert.DoesNotContain(setupKeyId, msg, StringComparison.Ordinal);
        });
    }

    [Fact]
    public async Task BootstrapToken_PatchUnsetStillInvokedWhenNetBirdRevokeThrows_AndUsesAgent37PatchContract()
    {
        using JsonDocument patchFixture = LoadFixture("agent37_patch_unset_bootstrap_env_200.json");
        var httpRequests = new List<(HttpMethod Method, Uri? Uri, string? Body)>();
        var httpHandler = new FakeHttpMessageHandler(async req =>
        {
            string? body = req.Content is not null ? await req.Content.ReadAsStringAsync() : null;
            httpRequests.Add((req.Method, req.RequestUri, body));
            JsonElement resEl = patchFixture.RootElement.GetProperty("response");
            return new HttpResponseMessage((HttpStatusCode)resEl.GetProperty("status").GetInt32())
            {
                Content = new StringContent(resEl.GetProperty("body").GetRawText(), Encoding.UTF8, "application/json")
            };
        });

        var a37Options = new Agent37ClientOptions { ApiKeyProvider = () => TestApiKey };
        var mgmtClient = new Agent37ManagementClient(new HttpClient(httpHandler), a37Options);
        var envCleaner = new Agent37BootstrapEnvCleaner(mgmtClient);
        var logger = new CapturingLogger<SandboxBootstrapCoordinator>();

        var coordinator = new SandboxBootstrapCoordinator(
            new FakeSandboxProvider(),
            new InMemoryBootstrapTokenStore(),
            envCleaner,
            new InMemorySandboxStateTracker(),
            CreateFastOptions(),
            timeProvider: new FakeTimeProvider(FixedNow),
            logger: logger);

        var sandboxId = new SandboxId("sbx-boot-patch-002");
        var externalId = new SandboxExternalId(TestExternalIdValue);
        const string setupKeyId = "sk_nb_throwing_key";

        BootstrapTokenIssuance issued = await coordinator.IssueBootstrapTokenAsync(
            new BootstrapTokenRequest(sandboxId, new PeerId("peer-002"), new JournalGeneration(1), externalId, setupKeyId));

        // NetBird revoke throws, yet PATCH /v1/instances/{id} {"env":{"NOE_BOOTSTRAP_TOKEN":null}} MUST still execute!
        BootstrapCompletionResult result = await coordinator.CompleteBootstrapAsync(
            sandboxId,
            issued.RawToken,
            expectedPeerId: issued.PeerId, expectedGeneration: issued.Generation,
            revokeMeshSetupKeyCallback: (_, _) => throw new HttpRequestException("NetBird management API 503"));

        Assert.True(result.Succeeded);
        Assert.True(result.MeshSetupKeyRevokeAttempted);
        Assert.False(result.MeshSetupKeyRevoked);
        Assert.IsType<HttpRequestException>(result.MeshSetupKeyRevokeError);

        Assert.True(result.EnvUnsetAttempted);
        Assert.True(result.EnvUnsetSucceeded);
        Assert.Null(result.EnvUnsetError);

        var sentPatch = Assert.Single(httpRequests);
        Assert.Equal(HttpMethod.Patch, sentPatch.Method);
        Assert.Equal($"https://api.agent37.com/v1/instances/{TestExternalIdValue}", sentPatch.Uri!.ToString());
        using var patchDoc = JsonDocument.Parse(sentPatch.Body!);
        Assert.True(patchDoc.RootElement.GetProperty("env").TryGetProperty("NOE_BOOTSTRAP_TOKEN", out JsonElement tokEl));
        Assert.Equal(JsonValueKind.Null, tokEl.ValueKind);

        // Raw token never leaked in logs
        Assert.All(logger.Messages, m => Assert.DoesNotContain(issued.RawToken, m, StringComparison.Ordinal));
    }

    [Fact]
    public async Task BootstrapToken_ExpiredAndConcurrentRedemption_OnlyAllowsSingleValidUse()
    {
        var time = new FakeTimeProvider(FixedNow);
        var store = new InMemoryBootstrapTokenStore();
        var envCleaner = new RecordingBootstrapEnvCleaner();
        var coordinator = new SandboxBootstrapCoordinator(
            new FakeSandboxProvider(),
            store,
            envCleaner,
            new InMemorySandboxStateTracker(),
            CreateFastOptions(),
            timeProvider: time);

        // 1. Expired token rejected
        var expiredSbx = new SandboxId("sbx-expired");
        BootstrapTokenIssuance expiredIssued = await coordinator.IssueBootstrapTokenAsync(
            new BootstrapTokenRequest(expiredSbx, new PeerId("peer-exp"), new JournalGeneration(1), new SandboxExternalId(TestExternalIdValue)));

        time.Advance(TimeSpan.FromMinutes(15));
        BootstrapCompletionResult expiredResult = await coordinator.CompleteBootstrapAsync(expiredSbx, expiredIssued.RawToken,
            expectedPeerId: expiredIssued.PeerId, expectedGeneration: expiredIssued.Generation);
        Assert.False(expiredResult.Succeeded);
        Assert.Equal(BootstrapRedemptionStatus.Expired, expiredResult.Status);
        Assert.Empty(envCleaner.UnsetCalls);

        // 2. Concurrent redemption succeeds exactly once
        var raceSbx = new SandboxId("sbx-race");
        BootstrapTokenIssuance raceIssued = await coordinator.IssueBootstrapTokenAsync(
            new BootstrapTokenRequest(raceSbx, new PeerId("peer-race"), new JournalGeneration(2), new SandboxExternalId(TestExternalIdValue)));

        Task<BootstrapCompletionResult>[] raceTasks = Enumerable.Range(0, 12)
            .Select(_ => coordinator.CompleteBootstrapAsync(raceSbx, raceIssued.RawToken,
                expectedPeerId: raceIssued.PeerId, expectedGeneration: raceIssued.Generation))
            .ToArray();

        BootstrapCompletionResult[] results = await Task.WhenAll(raceTasks);
        Assert.Single(results, r => r.Succeeded);
        Assert.Equal(11, results.Count(r => r.Status == BootstrapRedemptionStatus.AlreadyRedeemed));
        Assert.Single(envCleaner.UnsetCalls);
    }

    [Fact]
    public async Task TokenBindingAndExternalIdAreRequiredBeforeConsumptionOrPublication()
    {
        var store = new InMemoryBootstrapTokenStore();
        var state = new InMemorySandboxStateTracker();
        var cleanup = new RecordingBootstrapEnvCleaner();
        var coordinator = new SandboxBootstrapCoordinator(new FakeSandboxProvider(), store, cleanup, state);
        var external = new SandboxExternalId(TestExternalIdValue);
        var other = new SandboxExternalId("other");
        var issued = await coordinator.IssueBootstrapTokenAsync(new(new("sandbox"), new("peer"), new(7), external));
        async Task Reject(PeerId? peer, JournalGeneration? generation, SandboxExternalId? target = null)
        {
            var result = await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken, target, peer, generation);
            Assert.Equal(BootstrapRedemptionStatus.BindingMismatch, result.Status);
            Assert.False((await store.GetRecordAsync(issued.SandboxId))!.IsRedeemed);
        }
        await Reject(null, issued.Generation);
        await Reject(issued.PeerId, null);
        await Reject(new("wrong"), issued.Generation);
        await Reject(issued.PeerId, issued.Generation, other);
        Assert.Empty(cleanup.UnsetCalls);
        Assert.Empty(await state.ListAllAsync());
        Assert.True((await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken, external,
            issued.PeerId, issued.Generation)).Succeeded);
        Assert.Equal([external], cleanup.UnsetCalls);
        Assert.Null(await state.GetAsync(other));
    }

    [Fact]
    public async Task CancelledRevocationDoesNotCancelEnvironmentCleanupAndReplayOnlyRetriesRevocation()
    {
        using var caller = new CancellationTokenSource();
        var store = new InMemoryBootstrapTokenStore();
        var cleanup = new RecordingBootstrapEnvCleaner();
        var coordinator = new SandboxBootstrapCoordinator(new FakeSandboxProvider(), store, cleanup, new InMemorySandboxStateTracker());
        var issued = await coordinator.IssueBootstrapTokenAsync(new(new("sandbox"), new("peer"), new(7),
            new SandboxExternalId(TestExternalIdValue), "key-id"));
        var result = await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken,
            expectedPeerId: issued.PeerId, expectedGeneration: issued.Generation, revokeMeshSetupKeyCallback: (_, token) =>
            {
                caller.Cancel();
                Assert.False(token.IsCancellationRequested);
                throw new OperationCanceledException();
            }, ct: caller.Token);
        Assert.True(result.Succeeded);
        Assert.IsType<OperationCanceledException>(result.MeshSetupKeyRevokeError);
        Assert.True(result.EnvUnsetSucceeded);
        var replay = await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken,
            expectedPeerId: issued.PeerId, expectedGeneration: issued.Generation, revokeMeshSetupKeyCallback: (_, _) => Task.CompletedTask);
        Assert.Equal(BootstrapRedemptionStatus.AlreadyRedeemed, replay.Status);
        Assert.True(replay.MeshSetupKeyRevoked);
        Assert.False(replay.EnvUnsetAttempted);
        Assert.Single(cleanup.UnsetCalls);
        Assert.Empty(await store.PendingAsync(null, default));
    }

    [Fact]
    public async Task SqliteRedemptionSurvivesRestartAndRetriesOnlyUnconfirmedCleanup()
    {
        var directory = Directory.CreateTempSubdirectory("noe-bootstrap-");
        var cleaner = Substitute.For<IBootstrapEnvCleaner>();
        var revoker = Substitute.For<IMeshSetupKeyRevoker>();
        var external = new SandboxExternalId(TestExternalIdValue);
        cleaner.UnsetBootstrapTokenAsync(external, Arg.Any<CancellationToken>()).Returns(
            Task.FromException(new IOException("transient")), Task.CompletedTask);
        ServiceProvider Open() => new ServiceCollection().AddNoeSqliteWriters(directory.FullName)
            .AddSingleton<ISandboxProvider>(new FakeSandboxProvider()).AddSingleton(cleaner).AddSingleton(revoker)
            .AddNoeSandboxBootstrap().BuildServiceProvider();
        try
        {
            await new NoeDbInitializer().InitializeAsync(Path.Combine(directory.FullName, "noe.db"), directory.FullName);
            BootstrapTokenIssuance issued;
            await using (var services = Open())
            {
                var coordinator = services.GetRequiredService<SandboxBootstrapCoordinator>();
                issued = await coordinator.IssueBootstrapTokenAsync(new(new("sandbox"), new("peer"), new(7), external, "key-id"));
                var invalid = await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken, new("other"),
                    issued.PeerId, issued.Generation);
                Assert.Equal(BootstrapRedemptionStatus.BindingMismatch, invalid.Status);
                var result = await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken, external,
                    issued.PeerId, issued.Generation);
                Assert.True(result.Succeeded);
                Assert.True(result.MeshSetupKeyRevoked);
                Assert.False(result.EnvUnsetSucceeded);
            }
            await using (var services = Open())
            {
                var store = services.GetRequiredService<IBootstrapTokenStore>();
                Assert.True((await store.GetRecordAsync(issued.SandboxId))!.IsRedeemed);
                var pending = Assert.Single(await store.PendingAsync(null, default));
                Assert.Null(pending.SetupKeyId);
                Assert.Equal(external, pending.ExternalId);
                var coordinator = services.GetRequiredService<SandboxBootstrapCoordinator>();
                await coordinator.RetryPendingCleanupsAsync();
                await coordinator.RetryPendingCleanupsAsync();
                Assert.Empty(await store.PendingAsync(null, default));
                var replay = await coordinator.CompleteBootstrapAsync(issued.SandboxId, issued.RawToken,
                    external, issued.PeerId, issued.Generation);
                Assert.Equal(BootstrapRedemptionStatus.AlreadyRedeemed, replay.Status);
            }
            await revoker.Received(1).RevokeSetupKeyAsync("key-id", Arg.Any<CancellationToken>());
            await cleaner.Received(2).UnsetBootstrapTokenAsync(external, Arg.Any<CancellationToken>());
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData(SandboxState.Sleeping)]
    [InlineData(SandboxState.Draining)]
    public async Task CachedRunningCannotBypassManagementBeforeGuestProbe(SandboxState actual)
    {
        var id = new SandboxExternalId(TestExternalIdValue);
        var tracker = new InMemorySandboxStateTracker();
        await tracker.UpsertAsync(new(id, SandboxState.Running, FixedNow));
        var provider = new FakeSandboxProvider { OnGet = external => CreateSandboxInfo(external, actual) };
        var coordinator = new SandboxBootstrapCoordinator(provider, new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(), tracker);
        Assert.False((await coordinator.EnsureAwakeAndReadyAsync(id)).IsReady);
        Assert.False((await coordinator.WaitForReadyAsync(id)).IsPlacementEligible);
        Assert.Equal(0, provider.GetReadinessCalls);
        Assert.Equal(0, provider.StartCalls);
    }

    // -------------------------------------------------------------------------
    // 2. Four-stage readiness evaluator (WaitForReadyAsync)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task WaitForReadyAsync_StrictFourStageProgression_SucceedsAndRecordsAllStages()
    {
        var time = new InstantAdvancingTimeProvider(FixedNow);
        var externalId = new SandboxExternalId(TestExternalIdValue);

        var readinessSequence = new Queue<GuestReadiness>([
            CreateReadiness(externalId, GuestReadinessStage.ProcessAlive, blockingReason: "awaiting bootstrap"),
            // Invalid skipped-stage claim (claims ExecutionReady without Authenticated) MUST be rejected!
            CreateReadiness(externalId, GuestReadinessStage.ExecutionReady, livezOk: true, authOk: false, syncOk: false, execOk: true),
            CreateReadiness(externalId, GuestReadinessStage.Authenticated, blockingReason: "syncing grants"),
            CreateReadiness(externalId, GuestReadinessStage.StateSynchronized, blockingReason: "probing harnesses"),
            CreateReadiness(externalId, GuestReadinessStage.ExecutionReady)
        ]);

        var provider = new FakeSandboxProvider
        {
            OnGetReadiness = _ => readinessSequence.Dequeue()
        };

        var stateTracker = new InMemorySandboxStateTracker();
        var coordinator = new SandboxBootstrapCoordinator(
            provider,
            new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(),
            stateTracker,
            CreateFastOptions(),
            timeProvider: time,
            jitterSampleProvider: () => 0.5);

        GuestReadiness result = await coordinator.WaitForReadyAsync(externalId, deadline: TimeSpan.FromSeconds(10));

        Assert.True(result.IsPlacementEligible);
        Assert.Equal(GuestReadinessStage.ExecutionReady, result.Stage);
        Assert.True(result.LivezOk);
        Assert.True(result.BootstrapAuthenticated);
        Assert.True(result.StateSynchronized);
        Assert.True(result.ExecutionReady);
        Assert.Null(result.BlockingReason);
        Assert.Equal(5, provider.GetReadinessCalls);
        Assert.NotNull(result.StageDetails);
        Assert.Equal(4, result.StageDetails.Count);
        Assert.All(result.StageDetails, check =>
        {
            Assert.True(check.Passed);
            Assert.NotNull(check.ReachedAtUtc);
        });

        TrackedSandboxState? tracked = await stateTracker.GetAsync(externalId);
        Assert.NotNull(tracked);
        Assert.Equal(GuestReadinessStage.ExecutionReady, tracked.LastReadinessStage);

        // Verify exponential backoff delays were scheduled via TimeProvider (50ms, 100ms, 200ms, 200ms)
        Assert.Equal(4, time.RecordedDelays.Count);
        Assert.Equal(TimeSpan.FromMilliseconds(50), time.RecordedDelays[0]);
        Assert.Equal(TimeSpan.FromMilliseconds(100), time.RecordedDelays[1]);
        Assert.Equal(TimeSpan.FromMilliseconds(200), time.RecordedDelays[2]);
        Assert.Equal(TimeSpan.FromMilliseconds(200), time.RecordedDelays[3]);
    }

    [Fact]
    public async Task WaitForReadyAsync_TimeoutReturnsRichDiagnostic_AndAutoWakeDisabledFailsFast()
    {
        var externalId = new SandboxExternalId(TestExternalIdValue);

        // 1. Timeout stuck at Authenticated
        var timeoutClock = new InstantAdvancingTimeProvider(FixedNow);
        var stuckProvider = new FakeSandboxProvider
        {
            OnGetReadiness = _ => CreateReadiness(externalId, GuestReadinessStage.Authenticated, blockingReason: "waiting for oplog sync")
        };

        var coordinator = new SandboxBootstrapCoordinator(
            stuckProvider,
            new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(),
            new InMemorySandboxStateTracker(),
            CreateFastOptions(),
            timeProvider: timeoutClock,
            jitterSampleProvider: () => 0.5);

        GuestReadiness timedOut = await coordinator.WaitForReadyAsync(externalId, deadline: TimeSpan.FromMilliseconds(600));

        Assert.False(timedOut.IsPlacementEligible);
        Assert.Equal(GuestReadinessStage.Authenticated, timedOut.Stage);
        Assert.True(timedOut.LivezOk);
        Assert.True(timedOut.BootstrapAuthenticated);
        Assert.False(timedOut.StateSynchronized);
        Assert.False(timedOut.ExecutionReady);
        Assert.Contains("Timed out waiting for stage ExecutionReady", timedOut.BlockingReason, StringComparison.Ordinal);
        Assert.Contains("waiting for oplog sync", timedOut.BlockingReason, StringComparison.Ordinal);
        Assert.NotNull(timedOut.StageDetails);
        Assert.Equal(4, timedOut.StageDetails.Count);

        // 2. 409 auto_wake_disabled fails fast on first attempt (never retries sleeping guest URL)
        var fastFailProvider = new FakeSandboxProvider
        {
            OnGetReadiness = _ => throw new Agent37ApiException(Agent37ErrorMapper.MapResponse(
                HttpStatusCode.Conflict,
                """{"error":"auto_wake_disabled","message":"Instance is sleeping and auto_wake is false."}""",
                Agent37ErrorPlane.GuestTransport))
        };

        var fastFailCoordinator = new SandboxBootstrapCoordinator(
            fastFailProvider,
            new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(),
            new InMemorySandboxStateTracker(),
            CreateFastOptions(),
            timeProvider: new FakeTimeProvider(FixedNow));

        GuestReadiness aborted = await fastFailCoordinator.WaitForReadyAsync(externalId, deadline: TimeSpan.FromSeconds(10));
        Assert.False(aborted.IsPlacementEligible);
        Assert.Equal(1, fastFailProvider.GetReadinessCalls);
        Assert.Contains("auto_wake_disabled", aborted.BlockingReason, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // 3. Wake-before-dial (EnsureAwakeAndReadyAsync)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task RegisteredArbiterRequiresExecutionIntentAndAuthorityBeforeBootstrapWake()
    {
        var external = new SandboxExternalId(TestExternalIdValue);
        var id = new SandboxId("bootstrap");
        var term = default(AuthorityTerm);
        var provider = new FakeSandboxProvider { OnGet = ext => CreateSandboxInfo(ext, SandboxState.Running, sandboxId: id) };
        var arbiter = Substitute.For<ISandboxLifecycleArbiter>();
        var tracker = new InMemorySandboxStateTracker();
        await tracker.UpsertAsync(new(external, SandboxState.Sleeping, FixedNow, id));
        await using var services = new ServiceCollection().AddLogging()
            .AddSingleton<ISandboxProvider>(provider).AddSingleton(arbiter)
            .AddSingleton<ISandboxStateTracker>(tracker).AddSingleton<Func<AuthorityTerm>>(() => term)
            .AddNoeSandboxBootstrap(CreateFastOptions()).BuildServiceProvider();
        var coordinator = services.GetRequiredService<SandboxBootstrapCoordinator>();

        Assert.False((await coordinator.EnsureAwakeAndReadyAsync(external, executionIntent: PreWakeTrigger.Run)).IsReady);
        term = new(9);
        Assert.False((await coordinator.EnsureAwakeAndReadyAsync(external)).IsReady);
        await arbiter.DidNotReceiveWithAnyArgs().WakeAsync(default, default, "", default);
        arbiter.WakeAsync(id, term, "Run", Arg.Any<CancellationToken>()).Returns(
            NoeResult<WakeOutcome>.Failure(NoeErrorCode.Conflict, "held"),
            NoeResult<WakeOutcome>.Success(new(external, SandboxState.Sleeping, SandboxState.Running,
                false, false, TimeSpan.Zero, FixedNow)));
        var denied = await coordinator.EnsureAwakeAndReadyAsync(external, executionIntent: PreWakeTrigger.Run);
        Assert.False(denied.IsReady);
        Assert.Equal("held", denied.DiagnosticMessage);
        Assert.Equal(0, provider.GetReadinessCalls);
        var hold = new LifecycleHold(LeaseId.New(), id, HoldKind.Manual, "bootstrap-readiness", term, FixedNow);
        arbiter.AcquireHoldAsync(Arg.Any<HoldRequest>(), Arg.Any<CancellationToken>())
            .Returns(NoeResult<LifecycleHold>.Success(hold));
        var result = await coordinator.EnsureAwakeAndReadyAsync(external, executionIntent: PreWakeTrigger.Run);
        await arbiter.Received(1).ReleaseHoldAsync(hold.HoldId, Arg.Any<CancellationToken>());
        Assert.True(result.IsReady);
        await arbiter.Received(2).WakeAsync(id, term, "Run", Arg.Any<CancellationToken>());
        Assert.Equal(0, provider.StartCalls);
        Assert.Equal(1, provider.GetReadinessCalls);
    }

    [Fact]
    public async Task EnsureAwakeAndReadyAsync_SkipsStartWhenRunning_AndNeverDialsWhileSleeping()
    {
        var time = new InstantAdvancingTimeProvider(FixedNow);
        var externalId = new SandboxExternalId(TestExternalIdValue);
        var callLog = new List<string>();
        var stateTracker = new InMemorySandboxStateTracker();

        // Case A: Already running -> MUST NOT call StartAsync
        await stateTracker.UpsertAsync(new TrackedSandboxState(externalId, SandboxState.Running, FixedNow));
        var provider = new FakeSandboxProvider
        {
            OnStart = id =>
            {
                callLog.Add($"start:{id.Value}");
                return new WakeOutcome(id, SandboxState.Sleeping, SandboxState.Running, false, false, TimeSpan.FromMilliseconds(10), FixedNow);
            },
            OnGetReadiness = id =>
            {
                callLog.Add($"readiness:{id.Value}");
                return CreateReadiness(id, GuestReadinessStage.ExecutionReady);
            }
        };

        var coordinator = new SandboxBootstrapCoordinator(
            provider,
            new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(),
            stateTracker,
            CreateFastOptions(),
            timeProvider: time, allowStandaloneStart: true);

        EnsureAwakeResult alreadyAwake = await coordinator.EnsureAwakeAndReadyAsync(externalId);
        Assert.True(alreadyAwake.IsReady);
        Assert.False(alreadyAwake.WakeTriggered);
        Assert.Equal(0, provider.StartCalls);
        Assert.Equal(1, provider.GetReadinessCalls);

        // Case B: Sleeping -> MUST call StartAsync strictly BEFORE any GetReadinessAsync
        callLog.Clear();
        await stateTracker.UpsertAsync(new TrackedSandboxState(externalId, SandboxState.Sleeping, FixedNow));

        EnsureAwakeResult woken = await coordinator.EnsureAwakeAndReadyAsync(externalId);
        Assert.True(woken.IsReady);
        Assert.True(woken.WakeTriggered);
        Assert.False(woken.WasAsyncRelocation);
        Assert.False(woken.MemoryNotRestored);
        Assert.Equal(1, provider.StartCalls);
        Assert.Equal([$"start:{TestExternalIdValue}", $"readiness:{TestExternalIdValue}"], callLog);
    }

    [Fact]
    public async Task EnsureAwakeAndReadyAsync_Handles202MovingAndDetectsMemoryNotRestoredColdWake()
    {
        var time = new InstantAdvancingTimeProvider(FixedNow);
        var externalId = new SandboxExternalId(TestExternalIdValue);
        var callLog = new List<string>();
        var stateTracker = new InMemorySandboxStateTracker();
        await stateTracker.UpsertAsync(new TrackedSandboxState(externalId, SandboxState.Sleeping, FixedNow));

        int getCalls = 0;
        var provider = new FakeSandboxProvider
        {
            // HTTP 202 moving/relocating returns Starting
            OnStart = id =>
            {
                callLog.Add("start:202");
                return new WakeOutcome(
                    id,
                    SandboxState.Sleeping,
                    SandboxState.Starting,
                    MemoryNotRestored: false,
                    RequiresGuestRebootstrap: false,
                    Elapsed: TimeSpan.FromMilliseconds(20),
                    CompletedAtUtc: time.GetUtcNow(),
                    DiagnosticMessage: "Instance start accepted (HTTP 202); host relocation in progress.");
            },
            // First 2 GET polls still Starting; 3rd poll Running with memory_not_restored
            OnGet = id =>
            {
                getCalls++;
                callLog.Add($"get:{getCalls}");
                if (getCalls < 3)
                    return CreateSandboxInfo(id, SandboxState.Starting);

                return CreateSandboxInfo(
                    id,
                    SandboxState.Running,
                    metadata: new Dictionary<string, string>(StringComparer.Ordinal)
                    {
                        [Agent37MetadataKeys.StatusReasonCode] = "memory_not_restored",
                        [Agent37MetadataKeys.StatusReasonOperation] = "wake",
                        [Agent37MetadataKeys.StatusReasonMessage] = "Wake booted fresh from disk; processes running before sleep were not restored."
                    });
            },
            OnGetReadiness = id =>
            {
                callLog.Add("readiness");
                return CreateReadiness(id, GuestReadinessStage.ExecutionReady);
            }
        };

        var resyncHandler = new RecordingColdWakeResyncHandler(id => callLog.Add($"resync:{id.Value}"));
        var coordinator = new SandboxBootstrapCoordinator(
            provider,
            new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(),
            stateTracker,
            CreateFastOptions(),
            coldWakeResyncHandler: resyncHandler,
            timeProvider: time,
            jitterSampleProvider: () => 0.5, allowStandaloneStart: true);

        EnsureAwakeResult result = await coordinator.EnsureAwakeAndReadyAsync(externalId);

        Assert.True(result.IsReady);
        Assert.True(result.WakeTriggered);
        Assert.True(result.WasAsyncRelocation);
        Assert.True(result.MemoryNotRestored);
        Assert.True(result.InMemoryProcessesLost);
        Assert.True(result.ColdWakeResyncTriggered);
        Assert.Equal(SandboxState.Running, result.FinalState);
        Assert.Equal([externalId], resyncHandler.ResyncedSandboxes);

        // Strict ordering: Start(202) -> Get(1..3) -> ColdWakeResync -> GetReadiness (NEVER dial guest while Starting!)
        Assert.Equal(
            ["start:202", "get:1", "get:2", "get:3", "get:4", $"resync:{TestExternalIdValue}", "readiness"],
            callLog);

        TrackedSandboxState? tracked = await stateTracker.GetAsync(externalId);
        Assert.NotNull(tracked);
        Assert.True(tracked.MemoryNotRestored);
        Assert.True(tracked.InMemoryProcessesLost);
        Assert.False(tracked.RequiresColdWakeResync);
    }

    [Fact]
    public async Task EnsureAwakeAndReadyAsync_202MovingTimeout_NeverDialsGuestUrl()
    {
        var time = new InstantAdvancingTimeProvider(FixedNow);
        var externalId = new SandboxExternalId(TestExternalIdValue);
        var stateTracker = new InMemorySandboxStateTracker();
        await stateTracker.UpsertAsync(new TrackedSandboxState(externalId, SandboxState.Sleeping, FixedNow));

        var provider = new FakeSandboxProvider
        {
            OnStart = id => new WakeOutcome(id, SandboxState.Sleeping, SandboxState.Starting, false, false, TimeSpan.FromMilliseconds(10), FixedNow),
            OnGet = id => CreateSandboxInfo(id, SandboxState.Starting),
            OnGetReadiness = _ => throw new InvalidOperationException("Guest URL must NEVER be dialed while relocating/sleeping!")
        };

        var coordinator = new SandboxBootstrapCoordinator(
            provider,
            new InMemoryBootstrapTokenStore(),
            new RecordingBootstrapEnvCleaner(),
            stateTracker,
            CreateFastOptions(),
            timeProvider: time,
            jitterSampleProvider: () => 0.5, allowStandaloneStart: true);

        EnsureAwakeResult result = await coordinator.EnsureAwakeAndReadyAsync(
            externalId,
            wakeDeadline: TimeSpan.FromMilliseconds(500));

        Assert.False(result.IsReady);
        Assert.True(result.WakeTriggered);
        Assert.True(result.WasAsyncRelocation);
        Assert.Equal(SandboxState.Starting, result.FinalState);
        Assert.Equal(0, provider.GetReadinessCalls);
        Assert.Contains("guest URL was not dialed", result.DiagnosticMessage, StringComparison.OrdinalIgnoreCase);
    }

    // -------------------------------------------------------------------------
    // 4. Agent 37 webhook handler (real fixture, dedupe, out-of-order, tamper)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Agent37WebhookHandler_VerifiesRealFixture_Deduplicates_AndRejectsTamperedHmac()
    {
        using JsonDocument fixture = LoadFixture("agent37_webhook_instance_status_updated.json");
        string secret = fixture.RootElement.GetProperty("test_signing_secret").GetString()!;
        JsonElement deliveries = fixture.RootElement.GetProperty("deliveries");

        JsonElement delivery0 = deliveries[0].GetProperty("request");
        JsonElement delivery1 = deliveries[1].GetProperty("request");

        static Dictionary<string, string> ExtractHeaders(JsonElement requestEl)
        {
            var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (JsonProperty prop in requestEl.GetProperty("headers").EnumerateObject())
                dict[prop.Name] = prop.Value.GetString()!;
            return dict;
        }

        Dictionary<string, string> headers0 = ExtractHeaders(delivery0);
        string rawBody0 = delivery0.GetProperty("raw_body").GetString()!;
        long ts0 = long.Parse(headers0["webhook-timestamp"], CultureInfo.InvariantCulture);

        Dictionary<string, string> headers1 = ExtractHeaders(delivery1);
        string rawBody1 = delivery1.GetProperty("raw_body").GetString()!;
        long ts1 = long.Parse(headers1["webhook-timestamp"], CultureInfo.InvariantCulture);

        var time = new FakeTimeProvider(DateTimeOffset.FromUnixTimeSeconds(ts0 + 10));
        var verifier = new Agent37WebhookVerifier(time);
        var receiptStore = new InMemoryAgent37InboxReceiptStore();
        var stateTracker = new InMemorySandboxStateTracker();
        var handler = new Agent37WebhookHandler(
            verifier,
            receiptStore,
            stateTracker,
            CreateFastOptions(() => secret),
            time);

        // 1. First real fixture delivery (starting -> running) succeeds and persists inbox_receipt
        Agent37WebhookHandleResult first = await handler.HandleAsync(headers0, rawBody0);
        Assert.True(first.Accepted);
        Assert.Equal(Agent37WebhookProcessingStatus.Processed, first.Status);
        Assert.True(first.StateUpdated);
        Assert.False(first.Deduplicated);
        Assert.False(first.MemoryNotRestored);
        Assert.Equal(SandboxState.Running, first.AppliedState);
        Assert.NotNull(first.Receipt);
        Assert.Equal("agent37", first.Receipt.Source);
        Assert.Equal(headers0["webhook-id"], first.Receipt.WebhookId);
        Assert.True(first.Receipt.SignatureVerified);

        TrackedSandboxState? afterFirst = await stateTracker.GetAsync(new SandboxExternalId(TestExternalIdValue));
        Assert.NotNull(afterFirst);
        Assert.Equal(SandboxState.Running, afterFirst.State);
        Assert.False(afterFirst.MemoryNotRestored);

        // 2. Duplicate delivery of same webhook-id is deduplicated idempotently
        Agent37WebhookHandleResult duplicate = await handler.HandleAsync(headers0, rawBody0);
        Assert.True(duplicate.Accepted);
        Assert.Equal(Agent37WebhookProcessingStatus.Deduplicated, duplicate.Status);
        Assert.True(duplicate.Deduplicated);
        Assert.False(duplicate.StateUpdated);

        // 3. Second real fixture delivery (waking -> running with memory_not_restored) updates state & flags lost memory
        time.SetUtcNow(DateTimeOffset.FromUnixTimeSeconds(ts1 + 5));
        Agent37WebhookHandleResult second = await handler.HandleAsync(headers1, rawBody1);
        Assert.True(second.Accepted);
        Assert.Equal(Agent37WebhookProcessingStatus.Processed, second.Status);
        Assert.True(second.StateUpdated);
        Assert.True(second.MemoryNotRestored);
        Assert.Equal(SandboxState.Running, second.AppliedState);

        TrackedSandboxState? afterSecond = await stateTracker.GetAsync(new SandboxExternalId(TestExternalIdValue));
        Assert.NotNull(afterSecond);
        Assert.True(afterSecond.MemoryNotRestored);
        Assert.True(afterSecond.InMemoryProcessesLost);
        Assert.True(afterSecond.RequiresColdWakeResync);

        // 4. Out-of-order older delivery (new webhook-id, older event timestamp) is recorded but ignored as stale
        string olderBody = rawBody0; // timestamp 19:30:00 < 20:15:12
        string olderWebhookId = "msg_01947c9e-8b2a-7d10-a3f1-000000000099";
        string olderTs = ts1.ToString(CultureInfo.InvariantCulture);
        string olderSig = Agent37WebhookVerifier.ComputeV1SignatureHeader(
            olderWebhookId,
            olderTs,
            Encoding.UTF8.GetBytes(olderBody),
            secret);
        var olderHeaders = new Dictionary<string, string>
        {
            ["webhook-id"] = olderWebhookId,
            ["webhook-timestamp"] = olderTs,
            ["webhook-signature"] = olderSig
        };

        Agent37WebhookHandleResult stale = await handler.HandleAsync(olderHeaders, olderBody);
        Assert.True(stale.Accepted);
        Assert.Equal(Agent37WebhookProcessingStatus.IgnoredStale, stale.Status);
        Assert.False(stale.StateUpdated);

        // 5. Tampered HMAC signature MUST be rejected without persisting receipt or mutating state
        var tamperedHeaders = new Dictionary<string, string>(headers1)
        {
            ["webhook-id"] = "msg_tampered_001",
            ["webhook-signature"] = "v1," + Convert.ToBase64String(new byte[32])
        };

        Agent37WebhookHandleResult tampered = await handler.HandleAsync(tamperedHeaders, rawBody1);
        Assert.False(tampered.Accepted);
        Assert.Equal(Agent37WebhookProcessingStatus.Rejected, tampered.Status);
        Assert.Equal(Agent37WebhookVerificationFailure.InvalidSignature, tampered.VerificationFailure);
        Assert.Null(await receiptStore.GetByWebhookIdAsync("msg_tampered_001"));
    }

    [Fact]
    public async Task PendingSqliteWebhookResumesAfterRestartAndPreservesMonotonicTimestamp()
    {
        using var fixture = LoadFixture("agent37_webhook_instance_status_updated.json");
        var secret = fixture.RootElement.GetProperty("test_signing_secret").GetString()!;
        var request = fixture.RootElement.GetProperty("deliveries")[1].GetProperty("request");
        var body = request.GetProperty("raw_body").GetString()!;
        var headers = request.GetProperty("headers").EnumerateObject().ToDictionary(p => p.Name, p => p.Value.GetString()!);
        var now = DateTimeOffset.FromUnixTimeSeconds(long.Parse(headers["webhook-timestamp"], CultureInfo.InvariantCulture));
        var time = new FakeTimeProvider(now);
        var directory = Directory.CreateTempSubdirectory("noe-inbox-");
        ServiceProvider Open() => new ServiceCollection().AddSingleton<TimeProvider>(time)
            .AddNoeSqliteWriters(directory.FullName).AddNoeSandboxBootstrap(CreateFastOptions(() => secret)).BuildServiceProvider();
        var external = new SandboxExternalId(TestExternalIdValue);
        try
        {
            await new NoeDbInitializer().InitializeAsync(Path.Combine(directory.FullName, "noe.db"), directory.FullName);
            await using (var services = Open())
            {
                var failingTracker = Substitute.For<ISandboxStateTracker>();
                failingTracker.TryApplyWebhookStatusAsync(default, default, default, default, null, null, default, default)
                    .ReturnsForAnyArgs(ValueTask.FromException<bool>(new IOException("interrupted")));
                var inbox = services.GetRequiredService<IAgent37InboxReceiptStore>();
                var handler = new Agent37WebhookHandler(new(time), inbox, failingTracker, CreateFastOptions(() => secret), time);
                await Assert.ThrowsAsync<IOException>(() => handler.HandleAsync(headers, body));
                Assert.Equal("pending_projection", (await inbox.GetByWebhookIdAsync(headers["webhook-id"]))?.Status);
                Assert.False(await inbox.IsProjectedAsync(headers["webhook-id"], default));
            }
            await using (var services = Open())
            {
                var handler = services.GetRequiredService<Agent37WebhookHandler>();
                Assert.True((await handler.HandleAsync(headers, body)).StateUpdated);
            }
            await using (var services = Open())
            {
                var handler = services.GetRequiredService<Agent37WebhookHandler>();
                Assert.True((await handler.HandleAsync(headers, body)).Deduplicated);
                var inbox = services.GetRequiredService<IAgent37InboxReceiptStore>();
                Assert.Equal("projected", (await inbox.GetByWebhookIdAsync(headers["webhook-id"]))?.Status);
                var state = services.GetRequiredService<ISandboxStateTracker>();
                var stored = await state.GetAsync(external);
                Assert.True(stored!.MemoryNotRestored);
                Assert.False(await state.TryApplyWebhookStatusAsync(external, SandboxState.Sleeping,
                    stored.LastStatusTimestampUtc!.Value.AddSeconds(-1), false, null, null, now));
                Assert.Equal(SandboxState.Running, (await state.GetAsync(external))!.State);
            }
        }
        finally { directory.Delete(true); }
    }

    [Fact]
    public void StaticRegistrationAfterAgent37KeepsManagedDefault()
    {
        using var services = new ServiceCollection().AddNoeAgent37(o => o.ApiKeyProvider = () => TestApiKey)
            .AddNoeStaticHosts(new StaticHostProviderOptions()).BuildServiceProvider();
        Assert.Same(services.GetRequiredService<Agent37SandboxProvider>(), services.GetRequiredService<ISandboxProvider>());
        Assert.IsType<StaticHostProvider>(services.GetRequiredKeyedService<ISandboxProvider>("static"));
    }

    // -------------------------------------------------------------------------
    // 5. Orphan & state reconciler (SandboxReconciler)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task SandboxReconciler_FlagsOrphanedSandboxAndOrphanedNetBirdPeer_WithoutAutoDeleting()
    {
        var knownExtId = new SandboxExternalId("known00001");
        var orphanExtId = new SandboxExternalId("orphan0002");
        var driftedExtId = new SandboxExternalId("drift00003");

        var knownProviderInstance = CreateSandboxInfo(
            knownExtId,
            SandboxState.Running,
            metadata: new Dictionary<string, string> { ["noe_managed"] = "true" });
        var orphanProviderInstance = CreateSandboxInfo(
            orphanExtId,
            SandboxState.Running,
            metadata: new Dictionary<string, string> { ["noe_managed"] = "true" });
        var driftedProviderInstance = CreateSandboxInfo(
            driftedExtId,
            SandboxState.Sleeping,
            metadata: new Dictionary<string, string> { ["noe_managed"] = "true" });

        IReadOnlyDictionary<string, string>? capturedMetadataFilter = null;
        var provider = new FakeSandboxProvider
        {
            OnListByMetadata = filter =>
            {
                capturedMetadataFilter = filter;
                return [knownProviderInstance, orphanProviderInstance, driftedProviderInstance];
            }
        };

        static MeshPeer CreatePeer(string extPeerId, string ip, NodeRole role, PeerTrustLevel trust) =>
            new(
                new MeshPeerIdentity(
                    new PeerIncarnation(new PeerId(extPeerId), new PeerIncarnationId("0123456789abcdef")),
                    extPeerId,
                    ip,
                    Sha256Digest.Compute(extPeerId)),
                role,
                trust,
                Online: true);

        var meshProvider = new FakeMeshProvider(
        [
            CreatePeer("nb-anchor-1", "100.64.0.1", NodeRole.Anchor, PeerTrustLevel.TrustedAdmin),
            CreatePeer("nb-peer-known", "100.64.0.10", NodeRole.Sandbox, PeerTrustLevel.Sandbox),
            CreatePeer("nb-peer-orphan", "100.64.0.99", NodeRole.Sandbox, PeerTrustLevel.Sandbox)
        ]);

        var registry = new FakeSandboxRegistryReader(
        [
            new KnownSandboxRecord(
                new SandboxId("sbx-known"),
                knownExtId,
                SandboxState.Running,
                MeshPeerId: new PeerId("nb-peer-known"),
                ExternalMeshPeerId: "nb-peer-known"),
            new KnownSandboxRecord(
                new SandboxId("sbx-drift"),
                driftedExtId,
                SandboxState.Running)
        ]);

        var reconciler = new SandboxReconciler(
            provider,
            meshProvider,
            registry,
            timeProvider: new FakeTimeProvider(FixedNow));

        SandboxReconciliationReport report = await reconciler.ReconcileAsync(
            new Dictionary<string, string> { ["noe_pool"] = "default", ["noe_managed"] = "false" });

        Assert.NotNull(capturedMetadataFilter);
        Assert.Equal("true", capturedMetadataFilter["noe_managed"]);
        Assert.Equal("default", capturedMetadataFilter["noe_pool"]);

        Assert.True(report.HasFindings);
        OrphanedSandboxFinding orphanInstance = Assert.Single(report.OrphanedInstances);
        Assert.Equal(orphanExtId, orphanInstance.Instance.ExternalId);
        Assert.True(orphanInstance.DeletionRequiresVerifiedReceipt);
        Assert.False(orphanInstance.HasVerifiedDeletionReceipt);
        Assert.False(orphanInstance.AutoDeleted);

        OrphanedMeshPeerFinding orphanPeer = Assert.Single(report.OrphanedMeshPeers);
        Assert.Equal("nb-peer-orphan", orphanPeer.Peer.Identity.ExternalPeerId);
        Assert.True(orphanPeer.DeletionRequiresVerifiedReceipt);
        Assert.False(orphanPeer.HasVerifiedDeletionReceipt);
        Assert.False(orphanPeer.AutoDeleted);

        SandboxStateDriftFinding drift = Assert.Single(report.StateDrifts);
        Assert.Equal(driftedExtId, drift.RegistryRecord.ExternalId);
        Assert.Equal(SandboxState.Sleeping, drift.LiveInstance!.State);

        // Safety invariant: reconciler MUST NEVER delete instances or NetBird peers!
        Assert.Equal(0, provider.DeleteCalls);
        Assert.Equal(0, meshProvider.DeletePeerCalls);
    }

    // -------------------------------------------------------------------------
    // 6. StaticHostProvider for BYO servers
    // -------------------------------------------------------------------------

    [Fact]
    public async Task StaticHostProvider_ListsGetsProbes_HasTruthfulCapabilities_AndRefusesDestructiveOps()
    {
        var homelabDef = new StaticHostDefinition(
            HostId: "homelab-01",
            BaseUrl: new Uri("https://homelab01.mesh.internal:18420"),
            MeshAddress: "100.64.10.5",
            Pool: "homelab",
            TrustGroups: [TrustGroup.Private, TrustGroup.Sensitive],
            Capacity: new StaticHostCapacity(VCpus: 16, MemoryGb: 64, DiskGb: 500, MaxConcurrentTurns: 24),
            Region: "home-lan",
            MeshPeerId: new PeerId("peer-homelab-01"),
            Metadata: new Dictionary<string, string> { ["tier"] = "bare-metal" });

        var vpsDef = new StaticHostDefinition(
            HostId: "vps02",
            BaseUrl: new Uri("https://vps02.mesh.internal:18420"),
            MeshAddress: "100.64.10.6",
            Pool: "byo-vps",
            TrustGroups: [TrustGroup.Public],
            Capacity: new StaticHostCapacity(VCpus: 8, MemoryGb: 32, DiskGb: 200));

        var probeRequests = new List<(Uri? Uri, string? NoeToken)>();
        var probeHandler = new FakeHttpMessageHandler(req =>
        {
            string? token = req.Headers.TryGetValues(StaticHostProvider.NoeTokenHeader, out IEnumerable<string>? values)
                ? values.FirstOrDefault()
                : null;
            probeRequests.Add((req.RequestUri, token));

            if (req.RequestUri!.AbsolutePath == SandboxDefaults.GuestLivezPath)
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));

            if (req.RequestUri.AbsolutePath == SandboxDefaults.GuestReadyzPath)
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("""{"stage":"ready"}""", Encoding.UTF8, "application/json")
                });
            }

            throw new InvalidOperationException($"Unexpected static-host probe path: {req.RequestUri}");
        });

        var options = new StaticHostProviderOptions
        {
            HostTokenProvider = _ => "noe_static_probe_token"
        };
        options.Hosts.Add(homelabDef);
        options.Hosts.Add(vpsDef);

        var registry = new InMemoryStaticHostRegistry(options.Hosts, options.SupportsUnixUidIsolation);
        var provider = new StaticHostProvider(
            registry,
            new HttpClient(probeHandler),
            options,
            new FakeTimeProvider(FixedNow));

        // Truthful capabilities: must NOT claim Sleep, Snapshot, IdempotentCreate, NativeBackups, or FixedRecoveryExec
        Assert.Equal(StaticHostProvider.ProviderName, provider.Name);
        Assert.False(provider.Capabilities.HasFlag(SandboxProviderCapabilities.Sleep));
        Assert.False(provider.Capabilities.HasFlag(SandboxProviderCapabilities.SnapshotFilesystem));
        Assert.False(provider.Capabilities.HasFlag(SandboxProviderCapabilities.SnapshotFull));
        Assert.False(provider.Capabilities.HasFlag(SandboxProviderCapabilities.IdempotentCreate));
        Assert.False(provider.Capabilities.HasFlag(SandboxProviderCapabilities.NativeBackups));
        Assert.False(provider.Capabilities.HasFlag(SandboxProviderCapabilities.FixedRecoveryExec));

        // GetAsync works by normalized ExternalId
        SandboxExternalId homelabExtId = homelabDef.ResolveExternalId();
        Assert.Equal("homelab01", homelabExtId.Value);

        SandboxInfo? homelabInfo = await provider.GetAsync(homelabExtId, CancellationToken.None);
        Assert.NotNull(homelabInfo);
        Assert.Equal("homelab-01", homelabInfo.SandboxId.Value);
        Assert.Equal("homelab", homelabInfo.PoolName);
        Assert.Equal(16, homelabInfo.Shape.VCpus);
        Assert.Equal(64, homelabInfo.Shape.MemoryGb);
        Assert.Equal(500, homelabInfo.DiskGb);
        Assert.False(homelabInfo.AutoSleep);
        Assert.False(homelabInfo.AutoWake);
        Assert.Null(homelabInfo.AutoDeleteSeconds);
        Assert.Equal("100.64.10.5", homelabInfo.Metadata![StaticHostMetadataKeys.MeshAddress]);
        Assert.Equal("bare-metal", homelabInfo.Metadata["tier"]);

        // ListByMetadataAsync filters accurately
        IReadOnlyList<SandboxInfo> allManaged = await provider.ListByMetadataAsync(
            new Dictionary<string, string> { ["noe_managed"] = "true" },
            CancellationToken.None);
        Assert.Equal(2, allManaged.Count);

        IReadOnlyList<SandboxInfo> onlyHomelab = await provider.ListByMetadataAsync(
            new Dictionary<string, string> { ["noe_pool"] = "homelab", ["tier"] = "bare-metal" },
            CancellationToken.None);
        Assert.Single(onlyHomelab);
        Assert.Equal(homelabExtId, onlyHomelab[0].ExternalId);

        // GetReadinessAsync probes /_noe/livez and /_noe/readyz with X-Noe-Token
        GuestReadiness readiness = await provider.GetReadinessAsync(homelabExtId, CancellationToken.None);
        Assert.True(readiness.IsPlacementEligible);
        Assert.Equal(GuestReadinessStage.ExecutionReady, readiness.Stage);
        Assert.Equal(2, probeRequests.Count);
        Assert.Equal("https://homelab01.mesh.internal:18420/_noe/livez", probeRequests[0].Uri!.ToString());
        Assert.Equal("https://homelab01.mesh.internal:18420/_noe/readyz", probeRequests[1].Uri!.ToString());
        Assert.All(probeRequests, r => Assert.Equal("noe_static_probe_token", r.NoeToken));

        // Destructive & cloud-only operations MUST throw NotSupportedException (CapabilityNotSupported)
        var createReq = new SandboxCreateRequest(
            new SandboxId("sbx-new"),
            "homelab",
            SandboxPoolType.Default,
            "home-lan",
            SandboxShape.Small4x16);

        var createEx = await Assert.ThrowsAsync<StaticHostCapabilityNotSupportedException>(() =>
            provider.CreateAsync(createReq, "sbx-create-test", CancellationToken.None));
        Assert.IsAssignableFrom<NotSupportedException>(createEx);
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, createEx.ErrorCode);

        var startEx = await Assert.ThrowsAsync<StaticHostCapabilityNotSupportedException>(() =>
            provider.StartAsync(homelabExtId, CancellationToken.None));
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, startEx.ErrorCode);

        var sleepEx = await Assert.ThrowsAsync<StaticHostCapabilityNotSupportedException>(() =>
            provider.SleepAsync(homelabExtId, CancellationToken.None));
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, sleepEx.ErrorCode);

        var deleteEx = await Assert.ThrowsAsync<StaticHostCapabilityNotSupportedException>(() =>
            provider.DeleteAsync(homelabExtId, new DeletionReceiptId("rcpt-001"), CancellationToken.None));
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, deleteEx.ErrorCode);

        var snapEx = await Assert.ThrowsAsync<StaticHostCapabilityNotSupportedException>(() =>
            provider.SnapshotAsync(homelabExtId, SnapshotMode.Filesystem, CancellationToken.None));
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, snapEx.ErrorCode);

        var execEx = await Assert.ThrowsAsync<StaticHostCapabilityNotSupportedException>(() =>
            provider.RunFixedRecoveryAsync(homelabExtId, FixedRecoveryAction.RestartGuestDaemon, CancellationToken.None));
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, execEx.ErrorCode);
    }

    [Fact]
    public async Task StaticHostProvider_BlocksRedirectsOnProbe()
    {
        var def = new StaticHostDefinition(
            HostId: "workstation01",
            BaseUrl: new Uri("https://workstation01.mesh.internal:18420"),
            MeshAddress: "100.64.10.20",
            Pool: "workstation",
            TrustGroups: [TrustGroup.Private],
            Capacity: new StaticHostCapacity(8, 32, 256));

        var redirectHandler = new FakeHttpMessageHandler(_ =>
        {
            var res = new HttpResponseMessage(HttpStatusCode.Found);
            res.Headers.Location = new Uri("https://attacker.example/steal-token");
            return Task.FromResult(res);
        });

        var registry = new InMemoryStaticHostRegistry([def]);
        var provider = new StaticHostProvider(registry, new HttpClient(redirectHandler));

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.GetReadinessAsync(def.ResolveExternalId(), CancellationToken.None));
        Assert.Contains("redirect", ex.Message, StringComparison.OrdinalIgnoreCase);
    }

    // -------------------------------------------------------------------------
    // 7. DI registration (AddNoeSandboxBootstrap + AddNoeStaticHosts)
    // -------------------------------------------------------------------------

    [Fact]
    public void AddNoeSandboxBootstrap_RegistersCoordinatorWebhookHandlerReconcilerAndStaticHosts()
    {
        var services = new ServiceCollection();
        services.AddSingleton<ISandboxProvider>(new FakeSandboxProvider());
        services.AddSingleton<IMeshProvider>(new FakeMeshProvider([]));
        services.AddSingleton<ISandboxRegistryReader>(new FakeSandboxRegistryReader([]));

        services.AddNoeSandboxBootstrap(opts =>
        {
            opts.BootstrapTokenTtl = TimeSpan.FromMinutes(10);
            opts.StaticHosts = new StaticHostProviderOptions();
            opts.StaticHosts.Hosts.Add(new StaticHostDefinition(
                HostId: "byo01",
                BaseUrl: new Uri("https://byo01.mesh.internal:18420"),
                MeshAddress: "100.64.20.1",
                Pool: "byo",
                TrustGroups: [TrustGroup.Private],
                Capacity: new StaticHostCapacity(8, 32, 256)));
        });

        using ServiceProvider sp = services.BuildServiceProvider();

        Assert.NotNull(sp.GetRequiredService<SandboxBootstrapCoordinator>());
        Assert.NotNull(sp.GetRequiredService<Agent37WebhookHandler>());
        Assert.NotNull(sp.GetRequiredService<SandboxReconciler>());
        Assert.NotNull(sp.GetRequiredService<StaticHostProvider>());
        Assert.NotNull(sp.GetRequiredService<IStaticHostRegistry>());
        Assert.IsType<FakeSandboxProvider>(sp.GetRequiredService<ISandboxProvider>());
        Assert.Same(sp.GetRequiredService<StaticHostProvider>(), sp.GetRequiredKeyedService<ISandboxProvider>("static"));
    }

    // -------------------------------------------------------------------------
    // Test doubles
    // -------------------------------------------------------------------------

    private sealed class RecordingBootstrapEnvCleaner : IBootstrapEnvCleaner
    {
        public ConcurrentQueue<SandboxExternalId> UnsetCalls { get; } = new();

        public Task UnsetBootstrapTokenAsync(SandboxExternalId externalId, CancellationToken ct)
        {
            UnsetCalls.Enqueue(externalId);
            return Task.CompletedTask;
        }
    }

    private sealed class RecordingColdWakeResyncHandler(Action<SandboxExternalId>? onResync = null) : IColdWakeResyncHandler
    {
        public List<SandboxExternalId> ResyncedSandboxes { get; } = [];

        public Task HandleColdWakeResyncAsync(SandboxExternalId externalId, WakeOutcome? wakeOutcome, CancellationToken ct)
        {
            ResyncedSandboxes.Add(externalId);
            onResync?.Invoke(externalId);
            return Task.CompletedTask;
        }
    }

    private sealed class FakeSandboxProvider : ISandboxProvider
    {
        public int StartCalls { get; private set; }
        public int GetReadinessCalls { get; private set; }
        public int DeleteCalls { get; private set; }

        public Func<SandboxExternalId, SandboxInfo?>? OnGet { get; set; }
        public Func<IReadOnlyDictionary<string, string>, IReadOnlyList<SandboxInfo>>? OnListByMetadata { get; set; }
        public Func<SandboxExternalId, WakeOutcome>? OnStart { get; set; }
        public Func<SandboxExternalId, GuestReadiness>? OnGetReadiness { get; set; }

        public string Name => "fake";
        public SandboxProviderCapabilities Capabilities => SandboxProviderCapabilities.Sleep;

        public Task<SandboxCreateOutcome> CreateAsync(SandboxCreateRequest request, string idempotencyKey, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct) =>
            Task.FromResult(OnGet is null ? (SandboxInfo?)CreateSandboxInfo(id, SandboxState.Running) : OnGet(id));

        public Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(IReadOnlyDictionary<string, string> metadata, CancellationToken ct) =>
            Task.FromResult(OnListByMetadata?.Invoke(metadata) ?? []);

        public Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct)
        {
            StartCalls++;
            if (OnStart is not null)
                return Task.FromResult(OnStart(id));

            return Task.FromResult(new WakeOutcome(id, SandboxState.Sleeping, SandboxState.Running, false, false, TimeSpan.Zero, FixedNow));
        }

        public Task SleepAsync(SandboxExternalId id, CancellationToken ct) => Task.CompletedTask;

        public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct)
        {
            DeleteCalls++;
            return Task.CompletedTask;
        }

        public Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<ExecOutcome> RunFixedRecoveryAsync(SandboxExternalId id, FixedRecoveryAction action, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct)
        {
            GetReadinessCalls++;
            if (OnGetReadiness is not null)
                return Task.FromResult(OnGetReadiness(id));

            return Task.FromResult(CreateReadiness(id, GuestReadinessStage.ExecutionReady));
        }
    }

    private sealed class FakeMeshProvider(IReadOnlyList<MeshPeer> peers) : IMeshProvider
    {
        public int DeletePeerCalls { get; private set; }
        public string Name => "fake-netbird";
        public MeshCapabilities Capabilities => MeshCapabilities.PeerDelete;

        public Task<MeshStatus> GetStatusAsync(CancellationToken ct) =>
            Task.FromResult(new MeshStatus(MeshDeploymentMode.Direct, true, null));

        public Task<CapabilityReport> ValidateDeploymentAsync(CancellationToken ct) =>
            Task.FromResult(new CapabilityReport(MeshDeploymentMode.Direct, Capabilities, true));

        public Task<MeshEnrollment> CreateEnrollmentAsync(EnrollmentRequest request, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task<MeshJoinResult> UpAsync(MeshUpOptions options, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task DownAsync(CancellationToken ct) => Task.CompletedTask;

        public Task<IReadOnlyList<MeshPeer>> ListPeersAsync(CancellationToken ct) =>
            Task.FromResult(peers);

        public Task<MeshPeerIdentity?> ResolvePeerByAddressAsync(IPAddress meshAddress, CancellationToken ct) =>
            Task.FromResult<MeshPeerIdentity?>(null);

        public Task DeletePeerAsync(string externalPeerId, CancellationToken ct)
        {
            DeletePeerCalls++;
            return Task.CompletedTask;
        }

        public Task<RouteResult> EnsureRouteAsync(RouteSpec route, CancellationToken ct) =>
            throw new NotSupportedException();
    }

    private sealed class FakeSandboxRegistryReader(IReadOnlyList<KnownSandboxRecord> records) : ISandboxRegistryReader
    {
        public Task<IReadOnlyList<KnownSandboxRecord>> ListKnownSandboxesAsync(CancellationToken ct = default) =>
            Task.FromResult(records);
    }

    private sealed class FakeHttpMessageHandler(Func<HttpRequestMessage, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            handler(request);
    }

    private sealed class CapturingLogger<T> : ILogger<T>
    {
        public ConcurrentQueue<string> Messages { get; } = new();

        public IDisposable BeginScope<TState>(TState state) where TState : notnull => NullScope.Instance;
        public bool IsEnabled(LogLevel logLevel) => true;

        public void Log<TState>(
            LogLevel logLevel,
            Microsoft.Extensions.Logging.EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter)
        {
            Messages.Enqueue(formatter(state, exception));
        }

        private sealed class NullScope : IDisposable
        {
            public static NullScope Instance { get; } = new();
            public void Dispose() { }
        }
    }

    /// <summary>
    /// Deterministic <see cref="TimeProvider"/> that advances virtual time immediately when <see cref="CreateTimer"/>
    /// is invoked by <see cref="Task.Delay(TimeSpan, TimeProvider, CancellationToken)"/> and records every scheduled delay.
    /// </summary>
    private sealed class InstantAdvancingTimeProvider(DateTimeOffset startUtc) : TimeProvider
    {
        private readonly Lock _gate = new();
        private DateTimeOffset _utcNow = startUtc;
        private readonly List<TimeSpan> _delays = [];

        public IReadOnlyList<TimeSpan> RecordedDelays
        {
            get
            {
                lock (_gate)
                    return [.. _delays];
            }
        }

        public override DateTimeOffset GetUtcNow()
        {
            lock (_gate)
                return _utcNow;
        }

        public override ITimer CreateTimer(TimerCallback callback, object? state, TimeSpan dueTime, TimeSpan period)
        {
            var timer = new ImmediateTimer();
            if (dueTime == Timeout.InfiniteTimeSpan)
                return timer;

            TimeSpan effective = dueTime < TimeSpan.Zero ? TimeSpan.Zero : dueTime;
            lock (_gate)
            {
                _delays.Add(effective);
                _utcNow += effective;
            }

            ThreadPool.UnsafeQueueUserWorkItem(
                static s =>
                {
                    if (!s.Timer.IsDisposed)
                        s.Callback(s.State);
                },
                (Timer: timer, Callback: callback, State: state),
                preferLocal: false);

            return timer;
        }

        private sealed class ImmediateTimer : ITimer
        {
            public volatile bool IsDisposed;

            public bool Change(TimeSpan dueTime, TimeSpan period) => !IsDisposed;

            public void Dispose() => IsDisposed = true;

            public ValueTask DisposeAsync()
            {
                IsDisposed = true;
                return ValueTask.CompletedTask;
            }
        }
    }
}
