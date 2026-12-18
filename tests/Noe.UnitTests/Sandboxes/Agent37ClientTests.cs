using System.Data.Common;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Lifecycle;

namespace Noe.UnitTests.Sandboxes;

public sealed class Agent37ClientTests
{
    private const string TestInstanceId = "ab12cd34ef";
    private const string TestApiKey = "sk_live_test_redacted";
    private const string TestGuestToken = "noe_inst_test_token_redacted";
    private const string TestIdempotencyKey = "sbx-create-01947c9e-8b2a-7d10-a3f1-000000000001";

    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 19, 30, 0, TimeSpan.Zero);

    private static string FixturesDirectory => FindFixturesDirectory();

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
        string path = Path.Combine(FixturesDirectory, fileName);
        Assert.True(File.Exists(path), $"Expected fixture file at '{path}'.");
        return JsonDocument.Parse(File.ReadAllText(path, Encoding.UTF8));
    }

    private static HttpResponseMessage BuildResponseFromFixtureElement(JsonElement responseElement)
    {
        int status = responseElement.GetProperty("status").GetInt32();
        var response = new HttpResponseMessage((HttpStatusCode)status);

        if (responseElement.TryGetProperty("body", out JsonElement bodyEl) && bodyEl.ValueKind != JsonValueKind.Null)
        {
            string rawJson = bodyEl.GetRawText();
            response.Content = new StringContent(rawJson, Encoding.UTF8, "application/json");
        }

        if (responseElement.TryGetProperty("headers", out JsonElement headersEl) && headersEl.ValueKind == JsonValueKind.Object)
        {
            foreach (JsonProperty header in headersEl.EnumerateObject())
            {
                if (string.Equals(header.Name, "Content-Type", StringComparison.OrdinalIgnoreCase))
                    continue;
                response.Headers.TryAddWithoutValidation(header.Name, header.Value.GetString());
            }
        }

        return response;
    }

    private static Agent37ClientOptions CreateOptions(
        Func<string>? apiKeyProvider = null,
        Func<SandboxExternalId, string?>? guestTokenProvider = null,
        bool inspectAfterStart = true,
        string? defaultTemplate = "noe-sandbox-default@1") =>
        new()
        {
            Provider = new Agent37ProviderOptions(),
            ApiKeyProvider = apiKeyProvider ?? (() => TestApiKey),
            GuestTokenProvider = guestTokenProvider ?? (_ => TestGuestToken),
            DefaultTemplate = defaultTemplate,
            InspectInstanceAfterStart = inspectAfterStart
        };

    private static SandboxCreateRequest CreateDefaultRequest(string? bootstrapToken = "noe_boot_test_one_use_01947c9e") =>
        new(
            SandboxId: new SandboxId("sbx-01947c9e"),
            PoolName: "default",
            RuntimeType: SandboxPoolType.Default,
            Region: "us",
            Shape: SandboxShape.Small4x16,
            DiskGb: SandboxDefaults.DefaultDiskGb,
            AutoSleep: true,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: SandboxDefaults.DefaultGuestPort,
            BootstrapEnrollmentToken: bootstrapToken,
            Metadata: new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["noe_intent_id"] = "01947c9e-8b2a-7d10-a3f1-000000000001",
                ["noe_pool"] = "default",
                ["noe_trust_group"] = "private-core",
                ["noe_generation"] = "1",
                ["noe_name"] = "noe-sbx-pool-default-01"
            });

    [Fact]
    public void All23Agent37FixtureFilesExistInRepository()
    {
        string[] expectedFixtures =
        [
            "agent37_create_201.json",
            "agent37_create_replayed_200_running.json",
            "agent37_create_replayed_200_provisioning.json",
            "agent37_create_409_idempotency_key_reused.json",
            "agent37_error_402_insufficient_balance.json",
            "agent37_error_409_instance_limit_reached.json",
            "agent37_error_409_try_again.json",
            "agent37_error_503_no_capacity.json",
            "agent37_guest_409_auto_wake_disabled.json",
            "agent37_sleep_200.json",
            "agent37_sleep_502_memory_not_saved.json",
            "agent37_start_200.json",
            "agent37_start_202_moving.json",
            "agent37_get_memory_not_restored.json",
            "agent37_patch_unset_bootstrap_env_200.json",
            "agent37_delete_200.json",
            "agent37_snapshot_201_filesystem.json",
            "agent37_template_builds_flow.json",
            "agent37_exec_200.json",
            "agent37_logs_200.json",
            "agent37_metrics_200.json",
            "agent37_usage_200.json",
            "agent37_webhook_instance_status_updated.json"
        ];

        string[] actualFixtures = Directory.GetFiles(FixturesDirectory, "agent37_*.json")
            .Select(Path.GetFileName)
            .OrderBy(static n => n, StringComparer.Ordinal)
            .ToArray()!;

        Assert.Equal(23, actualFixtures.Length);
        Assert.Equal(expectedFixtures.OrderBy(static n => n, StringComparer.Ordinal), actualFixtures);
    }

    [Fact]
    public async Task CreateAsync_201Created_SerializesMandatoryInvariantsAndParsesResponse()
    {
        using var fixture = LoadFixture("agent37_create_201.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var timeProvider = new FakeTimeProvider(FixedNow);
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var guest = new Agent37GuestClient(new HttpClient(new FakeHttpMessageHandler(_ => throw new InvalidOperationException("Guest client must not be called."))), options, timeProvider);
        var provider = new Agent37SandboxProvider(mgmt, guest, options, timeProvider: timeProvider);

        SandboxCreateOutcome outcome = await provider.CreateAsync(CreateDefaultRequest(), TestIdempotencyKey, CancellationToken.None);

        Assert.Equal(SandboxCreateStatus.Created, outcome.Status);
        Assert.False(outcome.Replayed);
        Assert.Equal(201, outcome.HttpStatusCode);
        Assert.Equal(TestIdempotencyKey, outcome.IdempotencyKey);
        Assert.Equal(TestInstanceId, outcome.Sandbox.ExternalId.Value);
        Assert.Equal(SandboxState.Running, outcome.Sandbox.State);
        Assert.Equal(40, outcome.Sandbox.DiskGb);
        Assert.True(outcome.Sandbox.AutoSleep);
        Assert.Equal(3600, outcome.Sandbox.IdleTimeoutSeconds);
        Assert.False(outcome.Sandbox.AutoWake);
        Assert.Null(outcome.Sandbox.AutoDeleteSeconds);

        CapturedRequest captured = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Post, captured.Method);
        Assert.Equal("https://api.agent37.com/v1/instances", captured.Uri!.ToString());
        Assert.Equal($"Bearer {TestApiKey}", captured.Authorization);
        Assert.False(captured.HasHeader(Agent37GuestClient.Agent37KeyHeader));
        Assert.Equal(TestIdempotencyKey, captured.GetHeader("Idempotency-Key"));

        using var sentBody = JsonDocument.Parse(captured.Body!);
        JsonElement root = sentBody.RootElement;
        Assert.Equal("default", root.GetProperty("type").GetString());
        Assert.Equal("us", root.GetProperty("region").GetString());
        Assert.Equal(4, root.GetProperty("resources").GetProperty("cpu").GetInt32());
        Assert.Equal(16, root.GetProperty("resources").GetProperty("memory").GetInt32());
        Assert.Equal(40, root.GetProperty("resources").GetProperty("disk").GetInt32());
        Assert.True(root.GetProperty("auto_sleep").GetBoolean());
        Assert.Equal(3600, root.GetProperty("idle_timeout_seconds").GetInt32());
        Assert.False(root.GetProperty("auto_wake").GetBoolean());
        Assert.True(root.TryGetProperty("auto_delete_seconds", out JsonElement autoDeleteEl));
        Assert.Equal(JsonValueKind.Null, autoDeleteEl.ValueKind);
        Assert.Equal("noe_boot_test_one_use_01947c9e", root.GetProperty("env").GetProperty("NOE_BOOTSTRAP_TOKEN").GetString());
    }

    [Theory]
    [InlineData("agent37_create_replayed_200_running.json", SandboxState.Running)]
    [InlineData("agent37_create_replayed_200_provisioning.json", SandboxState.Provisioning)]
    public async Task CreateAsync_Replayed200_HandlesRunningAndProvisioning(string fixtureName, SandboxState expectedState)
    {
        using var fixture = LoadFixture(fixtureName);
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options,
            timeProvider: new FakeTimeProvider(FixedNow));

        SandboxCreateOutcome outcome = await provider.CreateAsync(CreateDefaultRequest(), TestIdempotencyKey, CancellationToken.None);

        Assert.Equal(SandboxCreateStatus.Replayed, outcome.Status);
        Assert.True(outcome.Replayed);
        Assert.Equal(200, outcome.HttpStatusCode);
        Assert.Equal(expectedState, outcome.Sandbox.State);
        Assert.Equal(TestInstanceId, outcome.Sandbox.ExternalId.Value);
    }

    private static object ListedInstance(string id, string intent = "test", string managed = "true", string sandbox = "sbx-01947c9e") =>
        new
        {
            id, type = "default", region = "us", status = "running", created = FixedNow.ToUnixTimeSeconds(),
            resources = new { cpu = 4, memory = 16, disk = 40 },
            metadata = new { noe_managed = managed, noe_intent_id = intent, noe_sandbox_id = sandbox }
        };

    [Fact]
    public async Task T19_M1_LostCreateReconcilesAtOriginalWindowBoundaryAfterRestart()
    {
        var directory = Directory.CreateTempSubdirectory("noe-create-");
        var clock = new FakeTimeProvider(FixedNow);
        var request = CreateDefaultRequest() with { Metadata = null, GuestPort = 18421 };
        const string key = "sbx-create-test";
        ServiceProvider Open(HttpMessageHandler handler)
        {
            var services = new ServiceCollection().AddSingleton<TimeProvider>(clock)
                .AddNoeSqliteWriters(directory.FullName).AddNoeAgent37(CreateOptions()).AddNoeSandboxLifecycle();
            services.AddHttpClient(Agent37ManagementClient.HttpClientName).ConfigurePrimaryHttpMessageHandler(() => handler);
            return services.BuildServiceProvider();
        }

        try
        {
            var lost = new FakeHttpMessageHandler(_ => throw new HttpRequestException("Lost response"));
            await using (var services = Open(lost))
            {
                // Resolving the provider must leave noe.db.lock available to migrations.
                var provider = services.GetRequiredService<ISandboxProvider>();
                await new NoeDbInitializer().InitializeAsync(Path.Combine(directory.FullName, "noe.db"), directory.FullName);
                await Assert.ThrowsAsync<HttpRequestException>(() => provider.CreateAsync(request, key, default));
                clock.Advance(SandboxDefaults.IdempotencyWindow - TimeSpan.FromSeconds(1));
                await Assert.ThrowsAsync<HttpRequestException>(() => provider.CreateAsync(request, key, default));
                Assert.Equal([HttpMethod.Post, HttpMethod.Post], lost.Requests.Select(r => r.Method));
                Assert.Equal(lost.Requests[0].Body, lost.Requests[1].Body);
                using var body = JsonDocument.Parse(lost.Requests[0].Body!);
                var metadata = body.RootElement.GetProperty("metadata");
                Assert.Equal("true", metadata.GetProperty("noe_managed").GetString());
                Assert.Equal("test", metadata.GetProperty("noe_intent_id").GetString());
            }

            clock.Advance(TimeSpan.FromSeconds(1));
            var lookup = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = JsonContent.Create(new[] { ListedInstance("other", "different"), ListedInstance("unmanaged", managed: "false"),
                    ListedInstance(TestInstanceId) })
            });
            await using var restarted = Open(lookup);
            var recovered = restarted.GetRequiredService<ISandboxProvider>();
            var changedKey = await Assert.ThrowsAsync<Agent37ApiException>(() => recovered.CreateAsync(request, "test", default));
            Assert.Equal(Agent37ErrorCode.IdempotencyKeyReused, changedKey.Code);
            var changedBody = await Assert.ThrowsAsync<Agent37ApiException>(() =>
                recovered.CreateAsync(request with { DiskGb = request.DiskGb + 1 }, key, default));
            Assert.Equal(Agent37ErrorCode.IdempotencyKeyReused, changedBody.Code);
            Assert.Empty(lookup.Requests);

            var result = await recovered.CreateAsync(request, key, default);
            Assert.Equal(HttpMethod.Get, Assert.Single(lookup.Requests).Method);
            Assert.True(result.Replayed);
            Assert.Equal(TestInstanceId, result.Sandbox.ExternalId.Value);
            Assert.Equal(request.SandboxId, result.Sandbox.SandboxId);
            Assert.Equal(request.GuestPort, result.Sandbox.GuestPort);
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData("absent")]
    [InlineData("ambiguous")]
    [InlineData("mismatch")]
    [InlineData("unavailable")]
    public async Task T19_M1_ExpiredCreateOnlyRepeatsPostAfterConfirmedAbsence(string scenario)
    {
        var clock = new FakeTimeProvider(FixedNow);
        var options = CreateOptions();
        using var fixture = LoadFixture("agent37_create_201.json");
        var handler = new FakeHttpMessageHandler(message =>
        {
            if (clock.GetUtcNow() == FixedNow)
                throw new HttpRequestException("Lost response");
            if (message.Method == HttpMethod.Post)
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"));
            object[] matches = scenario switch
            {
                "absent" => [],
                "ambiguous" => [ListedInstance("one"), ListedInstance("two")],
                "mismatch" => [ListedInstance("one", sandbox: "another")],
                _ => throw new HttpRequestException("Lookup failed")
            };
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = JsonContent.Create(matches) };
        });
        var provider = new Agent37SandboxProvider(new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options), options, timeProvider: clock);
        var request = CreateDefaultRequest() with
        {
            Metadata = new Dictionary<string, string> { ["noe_managed"] = "false", ["noe_intent_id"] = "other" }
        };
        Task<SandboxCreateOutcome> Create() => provider.CreateAsync(request, "sbx-create-test", default);
        await Assert.ThrowsAsync<HttpRequestException>(Create);
        using var body = JsonDocument.Parse(Assert.Single(handler.Requests).Body!);
        var metadata = body.RootElement.GetProperty("metadata");
        Assert.Equal("true", metadata.GetProperty("noe_managed").GetString());
        Assert.Equal("test", metadata.GetProperty("noe_intent_id").GetString());
        clock.Advance(TimeSpan.FromHours(25));
        if (scenario == "absent")
        {
            Assert.False((await Create()).Replayed);
            Assert.Equal([HttpMethod.Post, HttpMethod.Get, HttpMethod.Post], handler.Requests.Select(r => r.Method));
            Assert.Equal(handler.Requests[0].Body, handler.Requests[2].Body);
        }
        else
        {
            if (scenario == "unavailable")
                await Assert.ThrowsAsync<HttpRequestException>(Create);
            else
                await Assert.ThrowsAsync<InvalidOperationException>(Create);
            Assert.Equal([HttpMethod.Post, HttpMethod.Get], handler.Requests.Select(r => r.Method));
        }
    }

    [Theory]
    [InlineData("agent37_create_409_idempotency_key_reused.json", HttpStatusCode.Conflict, Agent37ErrorCode.IdempotencyKeyReused, false, false)]
    [InlineData("agent37_error_402_insufficient_balance.json", HttpStatusCode.PaymentRequired, Agent37ErrorCode.InsufficientBalance, false, true)]
    [InlineData("agent37_error_409_instance_limit_reached.json", HttpStatusCode.Conflict, Agent37ErrorCode.InstanceLimitReached, false, false)]
    [InlineData("agent37_error_503_no_capacity.json", HttpStatusCode.ServiceUnavailable, Agent37ErrorCode.NoCapacity, true, false)]
    public async Task CreateAsync_MapsManagementNestedErrorFixtures(
        string fixtureName,
        HttpStatusCode expectedStatus,
        Agent37ErrorCode expectedCode,
        bool expectedRetryable,
        bool expectedNeedsYou)
    {
        using var fixture = LoadFixture(fixtureName);
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options);

        var ex = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            provider.CreateAsync(CreateDefaultRequest(), TestIdempotencyKey, CancellationToken.None));

        Assert.Equal(expectedStatus, ex.StatusCode);
        Assert.Equal(expectedCode, ex.Code);
        Assert.Equal(Agent37ErrorPlane.Management, ex.Plane);
        Assert.False(ex.IsFlatEnvelope);
        Assert.Equal(expectedRetryable, ex.IsRetryable);
        Assert.Equal(expectedNeedsYou, ex.RequiresNeedsYou);
    }

    [Fact]
    public async Task StartAsync_409TryAgain_MappedAsRetryable()
    {
        using var fixture = LoadFixture("agent37_error_409_try_again.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options);

        var ex = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            provider.StartAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None));

        Assert.Equal(HttpStatusCode.Conflict, ex.StatusCode);
        Assert.Equal(Agent37ErrorCode.TryAgain, ex.Code);
        Assert.True(ex.IsRetryable);
        Assert.False(ex.IsFlatEnvelope);
    }

    [Fact]
    public async Task StartAsync_200Running_AndMemoryNotRestoredDetectedViaGet()
    {
        using var startFixture = LoadFixture("agent37_start_200.json");
        using var getFixture = LoadFixture("agent37_get_memory_not_restored.json");

        var handler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath.EndsWith("/start", StringComparison.Ordinal))
                return BuildResponseFromFixtureElement(startFixture.RootElement.GetProperty("response"));

            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath.EndsWith($"/instances/{TestInstanceId}", StringComparison.Ordinal))
                return BuildResponseFromFixtureElement(getFixture.RootElement.GetProperty("response"));

            throw new InvalidOperationException($"Unexpected request: {req.Method} {req.RequestUri}");
        });

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var provider = new Agent37SandboxProvider(mgmt, new Agent37GuestClient(new HttpClient(handler), options), options);

        // Direct GetInstanceAsync + ISandboxProvider.GetAsync verify memory_not_restored
        Agent37Instance? wireInstance = await mgmt.GetInstanceAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);
        Assert.NotNull(wireInstance);
        Assert.True(wireInstance.IsMemoryNotRestored);
        Assert.Equal("memory_not_restored", wireInstance.StatusReason!.Code);
        Assert.Equal("wake", wireInstance.StatusReason.Operation);

        SandboxInfo? info = await provider.GetAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);
        Assert.NotNull(info);
        Assert.Equal(SandboxState.Running, info.State);
        Assert.Equal("memory_not_restored", info.Metadata![Agent37MetadataKeys.StatusReasonCode]);
        Assert.Equal("wake", info.Metadata[Agent37MetadataKeys.StatusReasonOperation]);

        // StartAsync returns WakeOutcome flagging MemoryNotRestored + RequiresGuestRebootstrap
        WakeOutcome wake = await provider.StartAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);
        Assert.Equal(SandboxState.Running, wake.CurrentState);
        Assert.True(wake.MemoryNotRestored);
        Assert.True(wake.RequiresGuestRebootstrap);
        Assert.Contains("booted fresh", wake.DiagnosticMessage, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task StartAsync_202Moving_ReturnsStartingWithoutFollowUpGet()
    {
        using var fixture = LoadFixture("agent37_start_202_moving.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var provider = new Agent37SandboxProvider(mgmt, new Agent37GuestClient(new HttpClient(handler), options), options);

        WakeOutcome wake = await provider.StartAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);

        Assert.Equal(SandboxState.Starting, wake.CurrentState);
        Assert.False(wake.MemoryNotRestored);
        Assert.False(wake.RequiresGuestRebootstrap);
        Assert.Single(handler.Requests);
    }

    [Fact]
    public async Task SleepAsync_200And502MemoryNotSaved()
    {
        using var okFixture = LoadFixture("agent37_sleep_200.json");
        using var errFixture = LoadFixture("agent37_sleep_502_memory_not_saved.json");

        int callCount = 0;
        var handler = new FakeHttpMessageHandler(_ =>
            ++callCount == 1
                ? BuildResponseFromFixtureElement(okFixture.RootElement.GetProperty("response"))
                : BuildResponseFromFixtureElement(errFixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options);

        // First call: 200 sleeping
        await provider.SleepAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);

        // Second call: 502 memory_not_saved (instance is left sleeping without memory!)
        var ex = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            provider.SleepAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None));

        Assert.Equal(HttpStatusCode.BadGateway, ex.StatusCode);
        Assert.Equal(Agent37ErrorCode.MemoryNotSaved, ex.Code);
        Assert.False(ex.IsRetryable);
        Assert.True(ex.InstanceLeftSleepingWithoutMemory);
    }

    [Fact]
    public async Task UnsetBootstrapEnvAsync_SendsPatchWithExplicitNullAndRejectsPatchSecrets()
    {
        using var fixture = LoadFixture("agent37_patch_unset_bootstrap_env_200.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var provider = new Agent37SandboxProvider(mgmt, new Agent37GuestClient(new HttpClient(handler), options), options);

        Agent37Instance updated = await provider.UnsetBootstrapEnvAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);

        Assert.Equal(TestInstanceId, updated.Id);
        CapturedRequest captured = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Patch, captured.Method);
        Assert.Equal($"https://api.agent37.com/v1/instances/{TestInstanceId}", captured.Uri!.ToString());
        Assert.Equal($"Bearer {TestApiKey}", captured.Authorization);

        using var sent = JsonDocument.Parse(captured.Body!);
        Assert.True(sent.RootElement.GetProperty("env").TryGetProperty("NOE_BOOTSTRAP_TOKEN", out JsonElement tokenEl));
        Assert.Equal(JsonValueKind.Null, tokenEl.ValueKind);

        // Security guard: PATCH env must NEVER accept non-null secret values
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.PatchInstanceAsync(
                new SandboxExternalId(TestInstanceId),
                new Agent37PatchInstanceRequest(Env: new Dictionary<string, string?> { ["API_SECRET"] = "top-secret" }),
                CancellationToken.None));
    }

    [Fact]
    public async Task DeleteAsync_RefusesEmptyOrUnverifiedReceipt_AndHandles200Plus404Idempotently()
    {
        using var fixture = LoadFixture("agent37_delete_200.json");

        int callCount = 0;
        var handler = new FakeHttpMessageHandler(_ =>
            ++callCount == 1
                ? BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"))
                : BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("repeat_response")));

        var options = CreateOptions();
        var verifier = new StubDeletionReceiptVerifier();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var provider = new Agent37SandboxProvider(mgmt, new Agent37GuestClient(new HttpClient(handler), options), options, verifier);

        var id = new SandboxExternalId(TestInstanceId);

        // 1. Empty/default DeletionReceiptId MUST be refused with zero HTTP calls
        await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
            provider.DeleteAsync(id, default, CancellationToken.None));
        Assert.Empty(handler.Requests);

        // 2. Unverified DeletionReceiptId MUST be refused with zero HTTP calls
        var unverifiedReceipt = new DeletionReceiptId("rcpt-unverified-001");
        await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
            provider.DeleteAsync(id, unverifiedReceipt, CancellationToken.None));
        Assert.Empty(handler.Requests);

        // 3. Verified DeletionReceiptId executes DELETE (200) and repeat DELETE (404 idempotent success)
        var verifiedReceipt = new DeletionReceiptId("rcpt-verified-001");
        verifier.Approve(id, verifiedReceipt);

        await provider.DeleteAsync(id, verifiedReceipt, CancellationToken.None);
        await provider.DeleteAsync(id, verifiedReceipt, CancellationToken.None);

        Assert.Equal(2, handler.Requests.Count);
        Assert.All(handler.Requests, r =>
        {
            Assert.Equal(HttpMethod.Delete, r.Method);
            Assert.Equal($"https://api.agent37.com/v1/instances/{TestInstanceId}", r.Uri!.ToString());
        });
    }

    [Fact]
    public async Task SnapshotAndTemplateReadyFlow_MatchesFixture()
    {
        using var fixture = LoadFixture("agent37_snapshot_201_filesystem.json");
        var handler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath.EndsWith("/snapshot", StringComparison.Ordinal))
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"));

            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath.EndsWith("/templates/noe-golden-default-us-40g", StringComparison.Ordinal))
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("ready_get_response"));

            throw new InvalidOperationException($"Unexpected request: {req.Method} {req.RequestUri}");
        });

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var provider = new Agent37SandboxProvider(mgmt, new Agent37GuestClient(new HttpClient(handler), options), options);

        SnapshotOutcome outcome = await provider.SnapshotAsync(
            new SandboxExternalId(TestInstanceId),
            "noe-golden-default-us-40g",
            "Credential-free golden filesystem snapshot stamp=7f19c2a0",
            SnapshotMode.Filesystem,
            CancellationToken.None);

        Assert.Equal(SnapshotMode.Filesystem, outcome.Mode);
        Assert.False(outcome.CredentialFreeVerified);
        Assert.Equal(new SnapshotId("sn_4c91e7b2a0f5d8312a9e"), outcome.SnapshotId);
        Assert.Equal("sn_4c91e7b2a0f5d8312a9e", outcome.ExternalSnapshotRef);
        Assert.Equal(4831838208L, outcome.StoredBytes);
        Assert.Equal(2, handler.Requests.Count);
        Assert.Equal(HttpMethod.Post, handler.Requests[0].Method);
        Assert.Equal(HttpMethod.Get, handler.Requests[1].Method);

        Agent37Template? ready = await mgmt.GetTemplateAsync("noe-golden-default-us-40g", CancellationToken.None);
        Assert.NotNull(ready);
        Assert.Equal("ready", ready.Status);
        Assert.False(ready.Public);
        Agent37TemplateRevision rev = Assert.Single(ready.Revisions!);
        Assert.Equal("sn_4c91e7b2a0f5d8312a9e", rev.SnapshotId);
        Assert.Equal(4831838208L, rev.SizeBytes);
        Assert.Equal("filesystem", rev.Mode);
    }

    [Fact]
    public async Task SnapshotAsync_PollsSavingUntilReady_AndFailsClosedOnFailureTimeoutMissingSizeOrWrongMode()
    {
        using var fixture = LoadFixture("agent37_snapshot_201_filesystem.json");
        var timeProvider = new FakeTimeProvider(FixedNow);

        // 1. Multi-poll saving -> saving -> ready resolves actual positive size_bytes and snapshot_id with zero real sleep
        int getCount = 0;
        var multiPollHandler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post && req.RequestUri!.AbsolutePath.EndsWith("/snapshot", StringComparison.Ordinal))
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"));

            if (req.Method == HttpMethod.Get && req.RequestUri!.AbsolutePath.EndsWith("/templates/noe-golden-default-us-40g", StringComparison.Ordinal))
            {
                getCount++;
                if (getCount < 3)
                {
                    // Still saving on first 2 polls
                    return new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StringContent(
                            fixture.RootElement.GetProperty("response").GetProperty("body").GetRawText(),
                            Encoding.UTF8,
                            "application/json")
                    };
                }

                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("ready_get_response"));
            }

            throw new InvalidOperationException($"Unexpected request: {req.Method} {req.RequestUri}");
        });

        var fastOptions = CreateOptions();
        fastOptions.SnapshotReadyPollInterval = TimeSpan.Zero;
        fastOptions.SnapshotReadyMaxPollAttempts = 5;

        var multiPollProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(multiPollHandler), fastOptions),
            new Agent37GuestClient(new HttpClient(multiPollHandler), fastOptions, timeProvider),
            fastOptions,
            timeProvider: timeProvider);

        SnapshotOutcome polledOutcome = await multiPollProvider.SnapshotAsync(
            new SandboxExternalId(TestInstanceId),
            "noe-golden-default-us-40g",
            "multi-poll test",
            SnapshotMode.Filesystem,
            CancellationToken.None);

        Assert.Equal(3, getCount);
        Assert.Equal(new SnapshotId("sn_4c91e7b2a0f5d8312a9e"), polledOutcome.SnapshotId);
        Assert.Equal(4831838208L, polledOutcome.StoredBytes);
        Assert.Equal(SnapshotMode.Filesystem, polledOutcome.Mode);

        // 2. Terminal "failed" status fails closed immediately
        var failedHandler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post)
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"));

            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"name":"noe-golden-default-us-40g","status":"failed","revision":1,"public":false,"created":1797612000,"updated":1797612010}""",
                    Encoding.UTF8,
                    "application/json")
            };
        });

        var failedProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(failedHandler), fastOptions),
            new Agent37GuestClient(new HttpClient(failedHandler), fastOptions, timeProvider),
            fastOptions,
            timeProvider: timeProvider);

        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            failedProvider.SnapshotAsync(
                new SandboxExternalId(TestInstanceId),
                "noe-golden-default-us-40g",
                null,
                SnapshotMode.Filesystem,
                CancellationToken.None));

        // 3. Exhausted bounded retries while stuck in "saving" fails closed with TimeoutException
        var stuckSavingHandler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post)
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"));

            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    fixture.RootElement.GetProperty("response").GetProperty("body").GetRawText(),
                    Encoding.UTF8,
                    "application/json")
            };
        });

        var boundedOptions = CreateOptions();
        boundedOptions.SnapshotReadyPollInterval = TimeSpan.Zero;
        boundedOptions.SnapshotReadyMaxPollAttempts = 3;

        var stuckProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(stuckSavingHandler), boundedOptions),
            new Agent37GuestClient(new HttpClient(stuckSavingHandler), boundedOptions, timeProvider),
            boundedOptions,
            timeProvider: timeProvider);

        await Assert.ThrowsAsync<TimeoutException>(() =>
            stuckProvider.SnapshotAsync(
                new SandboxExternalId(TestInstanceId),
                "noe-golden-default-us-40g",
                null,
                SnapshotMode.Filesystem,
                CancellationToken.None));
        Assert.Equal(4, stuckSavingHandler.Requests.Count); // 1 POST + 3 bounded GET polls

        // 4. TimeProvider timeout trips before max attempts when virtual clock advances past SnapshotReadyTimeout
        var clockTime = new FakeTimeProvider(FixedNow);
        var timeoutHandler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post)
                return BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"));

            clockTime.Advance(TimeSpan.FromMinutes(2));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    fixture.RootElement.GetProperty("response").GetProperty("body").GetRawText(),
                    Encoding.UTF8,
                    "application/json")
            };
        });

        var clockOptions = CreateOptions();
        clockOptions.SnapshotReadyPollInterval = TimeSpan.Zero;
        clockOptions.SnapshotReadyMaxPollAttempts = 10;
        clockOptions.SnapshotReadyTimeout = TimeSpan.FromMinutes(3);

        var clockProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(timeoutHandler), clockOptions),
            new Agent37GuestClient(new HttpClient(timeoutHandler), clockOptions, clockTime),
            clockOptions,
            timeProvider: clockTime);

        await Assert.ThrowsAsync<TimeoutException>(() =>
            clockProvider.SnapshotAsync(
                new SandboxExternalId(TestInstanceId),
                "noe-golden-default-us-40g",
                null,
                SnapshotMode.Filesystem,
                CancellationToken.None));
        Assert.Equal(3, timeoutHandler.Requests.Count); // 1 POST + 2 GETs (4 min >= 3 min timeout before 3rd poll)

        // 5. Ready response with missing/zero size_bytes OR wrong mode fails closed
        string[] invalidReadyPayloads =
        [
            """{"name":"noe-golden-default-us-40g","status":"ready","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612045,"revisions":[{"revision":1,"created":1797612000,"snapshot_id":"sn_zero","size_bytes":0,"mode":"filesystem"}]}""",
            """{"name":"noe-golden-default-us-40g","status":"ready","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612045,"revisions":[{"revision":1,"created":1797612000,"snapshot_id":"sn_nullsize","size_bytes":null,"mode":"filesystem"}]}""",
            """{"name":"noe-golden-default-us-40g","status":"ready","revision":1,"mode":"full","public":false,"created":1797612000,"updated":1797612045,"revisions":[{"revision":1,"created":1797612000,"snapshot_id":"sn_wrongmode","size_bytes":4831838208,"mode":"full"}]}"""
        ];

        foreach (string payload in invalidReadyPayloads)
        {
            var badReadyHandler = new FakeHttpMessageHandler(req =>
                req.Method == HttpMethod.Post
                    ? BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"))
                    : new HttpResponseMessage(HttpStatusCode.OK)
                    {
                        Content = new StringContent(payload, Encoding.UTF8, "application/json")
                    });

            var badReadyProvider = new Agent37SandboxProvider(
                new Agent37ManagementClient(new HttpClient(badReadyHandler), fastOptions),
                new Agent37GuestClient(new HttpClient(badReadyHandler), fastOptions, timeProvider),
                fastOptions,
                timeProvider: timeProvider);

            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                badReadyProvider.SnapshotAsync(
                    new SandboxExternalId(TestInstanceId),
                    "noe-golden-default-us-40g",
                    null,
                    SnapshotMode.Filesystem,
                    CancellationToken.None));
        }
    }

    [Fact]
    public async Task TemplateBuildsFlow_CoversCreateUploadStartPollConflictAndFailed200()
    {
        using var fixture = LoadFixture("agent37_template_builds_flow.json");
        JsonElement steps = fixture.RootElement.GetProperty("steps");
        JsonElement errorVariants = fixture.RootElement.GetProperty("error_variants");

        int startCalls = 0;
        var mgmtHandler = new FakeHttpMessageHandler(req =>
        {
            string pathAndQuery = req.RequestUri!.PathAndQuery;
            if (req.Method == HttpMethod.Post && pathAndQuery == "/v1/template-builds")
                return BuildResponseFromFixtureElement(steps[0].GetProperty("response"));

            if (req.Method == HttpMethod.Post && pathAndQuery == "/v1/template-builds/tb_7d3a90b81f264bc2a113/start")
            {
                return ++startCalls == 1
                    ? BuildResponseFromFixtureElement(steps[1].GetProperty("response"))
                    : BuildResponseFromFixtureElement(errorVariants.GetProperty("concurrency_limit_10"));
            }

            if (req.Method == HttpMethod.Get && pathAndQuery == "/v1/template-builds/tb_7d3a90b81f264bc2a113/logs?offset=0")
                return BuildResponseFromFixtureElement(steps[2].GetProperty("response"));

            if (req.Method == HttpMethod.Get && pathAndQuery == "/v1/template-builds/tb_7d3a90b81f264bc2a114")
                return BuildResponseFromFixtureElement(errorVariants.GetProperty("failed_build_200_poll"));

            throw new InvalidOperationException($"Unexpected management request: {req.Method} {pathAndQuery}");
        });

        var uploadHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK));

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(mgmtHandler), options, new HttpClient(uploadHandler));

        // 1. Create build
        Agent37TemplateBuildCreated created = await mgmt.CreateTemplateBuildAsync(
            new Agent37CreateTemplateBuildRequest("noe-sandbox-default", 1048576, 18420, "Noe default gVisor sandbox image"),
            CancellationToken.None);
        Assert.Equal("tb_7d3a90b81f264bc2a113", created.Id);
        Assert.Equal(1000000000L, created.MaxBytes);

        // 2. Upload context to presigned URL: NO auth headers and ExpectContinue == false
        using var tarStream = new MemoryStream(Encoding.UTF8.GetBytes("fake-tar-gz"));
        await mgmt.UploadTemplateBuildContextAsync(new Uri(created.UploadUrl), tarStream, tarStream.Length, CancellationToken.None);
        CapturedRequest uploadReq = Assert.Single(uploadHandler.Requests);
        Assert.Equal(HttpMethod.Put, uploadReq.Method);
        Assert.Null(uploadReq.Authorization);
        Assert.False(uploadReq.HasHeader(Agent37GuestClient.Agent37KeyHeader));
        Assert.False(uploadReq.ExpectContinue);

        // 3. Start build (200 building)
        Agent37TemplateBuildStartAck started = await mgmt.StartTemplateBuildAsync(created.Id, ct: CancellationToken.None);
        Assert.Equal("building", started.Status);

        // 4. Start build hitting concurrency limit (409 build_conflict)
        var conflictEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmt.StartTemplateBuildAsync(created.Id, ct: CancellationToken.None));
        Assert.Equal(HttpStatusCode.Conflict, conflictEx.StatusCode);
        Assert.Equal(Agent37ErrorCode.BuildConflict, conflictEx.Code);
        Assert.True(conflictEx.IsRetryable);

        // 5. Poll logs succeeded
        Agent37TemplateBuildStatus succeeded = await mgmt.GetTemplateBuildLogsAsync(created.Id, offset: 0, CancellationToken.None);
        Assert.Equal("succeeded", succeeded.Status);
        Assert.Equal(1, succeeded.Template!.Revision);
        Assert.Equal(5120, succeeded.Offset);
        Assert.Contains("DONE", succeeded.Data);

        // 6. Poll failed build returning HTTP 200 with error.code == image_too_large
        Agent37TemplateBuildStatus failed = await mgmt.GetTemplateBuildAsync("tb_7d3a90b81f264bc2a114", CancellationToken.None);
        Assert.Equal("failed", failed.Status);
        Assert.Equal("image_too_large", failed.Error!.Code);
    }

    [Fact]
    public async Task GuestClient_409AutoWakeDisabled_FlatErrorAndNoBearerToken()
    {
        using var fixture = LoadFixture("agent37_guest_409_auto_wake_disabled.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var guest = new Agent37GuestClient(new HttpClient(handler), options, new FakeTimeProvider(FixedNow));

        var ex = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            guest.CheckLivezAsync(new SandboxExternalId(TestInstanceId), ct: CancellationToken.None));

        Assert.Equal(HttpStatusCode.Conflict, ex.StatusCode);
        Assert.Equal(Agent37ErrorCode.AutoWakeDisabled, ex.Code);
        Assert.Equal("auto_wake_disabled", ex.RawCode);
        Assert.Equal(Agent37ErrorPlane.GuestTransport, ex.Plane);
        Assert.True(ex.IsFlatEnvelope);
        Assert.False(ex.IsRetryable);

        CapturedRequest captured = Assert.Single(handler.Requests);
        Assert.Equal(HttpMethod.Get, captured.Method);
        Assert.Equal($"https://{TestInstanceId}-18420.agent37.app/_noe/livez", captured.Uri!.ToString());
        Assert.Null(captured.Authorization);
        Assert.Equal(TestApiKey, captured.GetHeader(Agent37GuestClient.Agent37KeyHeader));
        Assert.Equal(TestGuestToken, captured.GetHeader(Agent37GuestClient.NoeTokenHeader));
    }

    [Fact]
    public async Task GuestClient_ExecAndLogs_UseSandboxEdgeWithXAgent37KeyAndNoBearer()
    {
        using var execFixture = LoadFixture("agent37_exec_200.json");
        using var logsFixture = LoadFixture("agent37_logs_200.json");

        var handler = new FakeHttpMessageHandler(req =>
        {
            if (req.Method == HttpMethod.Post && req.RequestUri!.ToString() == $"https://sandbox.agent37.app/v1/instances/{TestInstanceId}/exec")
                return BuildResponseFromFixtureElement(execFixture.RootElement.GetProperty("response"));

            if (req.Method == HttpMethod.Get && req.RequestUri!.ToString() == $"https://sandbox.agent37.app/v1/instances/{TestInstanceId}/logs?tail=200")
                return BuildResponseFromFixtureElement(logsFixture.RootElement.GetProperty("response"));

            throw new InvalidOperationException($"Unexpected guest edge request: {req.Method} {req.RequestUri}");
        });

        var options = CreateOptions();
        var guest = new Agent37GuestClient(new HttpClient(handler), options, new FakeTimeProvider(FixedNow));
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(new FakeHttpMessageHandler(_ => throw new InvalidOperationException())), options),
            guest,
            options,
            timeProvider: new FakeTimeProvider(FixedNow));

        // Direct guest client exec with name idempotency
        Agent37ExecResponse execRes = await guest.RunFixedRecoveryAsync(
            new SandboxExternalId(TestInstanceId),
            FixedRecoveryAction.CollectDiagnostics,
            executionName: "recovery-diag-01947c9e",
            ct: CancellationToken.None);
        Assert.Equal(0, execRes.ExitCode);
        Assert.False(execRes.Truncated);
        Assert.Contains("\"stage\":\"ready\"", execRes.Stdout);

        // Via ISandboxProvider.RunFixedRecoveryAsync
        ExecOutcome outcome = await provider.RunFixedRecoveryAsync(
            new SandboxExternalId(TestInstanceId),
            FixedRecoveryAction.CollectDiagnostics,
            CancellationToken.None);
        Assert.True(outcome.Succeeded);
        Assert.Equal(FixedRecoveryAction.CollectDiagnostics, outcome.Action);

        // Logs (non-waking)
        Agent37LogsResponse logs = await guest.GetLogsAsync(new SandboxExternalId(TestInstanceId), tail: 200, CancellationToken.None);
        Assert.False(logs.Truncated);
        Assert.True(logs.Health!.Running);
        Assert.False(logs.Health.OomSuspected);
        Assert.Equal("healthy", logs.Health.ResourceVerdict!.Overall);

        // Verify auth separation & allowlisted command body
        Assert.Equal(3, handler.Requests.Count);
        Assert.All(handler.Requests, r =>
        {
            Assert.Null(r.Authorization);
            Assert.Equal(TestApiKey, r.GetHeader(Agent37GuestClient.Agent37KeyHeader));
        });

        using var execBody = JsonDocument.Parse(handler.Requests[0].Body!);
        Assert.Equal("/opt/noe/bin/noe-guest-collect-diagnostics", execBody.RootElement.GetProperty("command").GetString());
        Assert.Equal("recovery-diag-01947c9e", execBody.RootElement.GetProperty("name").GetString());
        Assert.False(execBody.RootElement.TryGetProperty("stdin", out _));

        // Undefined enum value rejected (no free-form commands)
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            guest.RunFixedRecoveryAsync(new SandboxExternalId(TestInstanceId), (FixedRecoveryAction)999, ct: CancellationToken.None));
    }

    [Fact]
    public async Task MetricsUsageAndBilling_ParseFixturePayloads()
    {
        using var metricsFixture = LoadFixture("agent37_metrics_200.json");
        using var usageFixture = LoadFixture("agent37_usage_200.json");

        var handler = new FakeHttpMessageHandler(req =>
        {
            return req.RequestUri!.PathAndQuery switch
            {
                "/v1/instances/ab12cd34ef/metrics?hours=24" => BuildResponseFromFixtureElement(metricsFixture.RootElement.GetProperty("response")),
                "/v1/usage?from=2026-12-01&to=2026-12-18" => BuildResponseFromFixtureElement(usageFixture.RootElement.GetProperty("workspace_usage").GetProperty("response")),
                "/v1/instances/ab12cd34ef/usage?month=2026-12" => BuildResponseFromFixtureElement(usageFixture.RootElement.GetProperty("instance_managed_usage").GetProperty("response")),
                "/v1/billing" => BuildResponseFromFixtureElement(usageFixture.RootElement.GetProperty("wallet_billing").GetProperty("response")),
                _ => throw new InvalidOperationException($"Unexpected management URL: {req.RequestUri}")
            };
        });

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);

        Agent37MetricsResponse metrics = await mgmt.GetMetricsAsync(new SandboxExternalId(TestInstanceId), hours: 24, CancellationToken.None);
        Assert.Equal(24, metrics.Hours);
        Assert.Equal(360, metrics.StepSeconds);
        Assert.Equal(2, metrics.Series.CpuCores.Count);
        Assert.Equal(0.42, metrics.Series.CpuCores[0].Value);
        Assert.Equal(17179869184L, metrics.Limits.MemoryBytes);

        Agent37WorkspaceUsage workspaceUsage = await mgmt.GetWorkspaceUsageAsync("2026-12-01", "2026-12-18", ct: CancellationToken.None);
        Assert.Equal(14820000L, workspaceUsage.TotalMicros);
        Assert.Equal(24480L, workspaceUsage.ByIntegration["compute"].AwakeMinutes);
        Assert.Equal(2, workspaceUsage.Instances!.Count);
        Assert.Equal("sn_4c91e7b2a0f5d8312a9e", workspaceUsage.Instances[1].Id);

        Agent37InstanceUsage instanceUsage = await mgmt.GetInstanceUsageAsync(new SandboxExternalId(TestInstanceId), "2026-12", CancellationToken.None);
        Assert.Equal("2026-12", instanceUsage.Period);
        Assert.Equal(0L, instanceUsage.TotalMicros);

        Agent37BillingStatus billing = await mgmt.GetBillingAsync(CancellationToken.None);
        Assert.Equal(42.5m, billing.BalanceUsd);
        Assert.Equal(1, billing.Tier);
        Assert.Equal(40, billing.MemoryLimitGb);
        Assert.True(billing.AutoTopUp!.Enabled);
        Assert.False(billing.PastDue);
    }

    [Fact]
    public async Task WebhookRegistrationAndStandardWebhooksHmacVerification_MatchFixtureVectors()
    {
        using var fixture = LoadFixture("agent37_webhook_instance_status_updated.json");
        JsonElement root = fixture.RootElement;

        // 1. Webhook registration via Agent37ManagementClient
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(root.GetProperty("registration").GetProperty("response")));
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), CreateOptions());

        Agent37WebhookRegistration reg = await mgmt.RegisterWebhookAsync(
            new Uri("https://hooks.noe.example.com/hooks/agent37"),
            CancellationToken.None);
        Assert.Equal("k3m9x2p7qa", reg.Id);
        Assert.Equal(root.GetProperty("test_signing_secret").GetString(), reg.Secret);

        // 2. Verify BOTH cryptographically signed deliveries in the fixture
        string secret = root.GetProperty("test_signing_secret").GetString()!;
        JsonElement deliveries = root.GetProperty("deliveries");

        foreach (JsonElement delivery in deliveries.EnumerateArray())
        {
            string deliveryName = delivery.GetProperty("name").GetString()!;
            JsonElement req = delivery.GetProperty("request");
            JsonElement headers = req.GetProperty("headers");
            string webhookId = headers.GetProperty("webhook-id").GetString()!;
            string webhookTimestamp = headers.GetProperty("webhook-timestamp").GetString()!;
            string webhookSignature = headers.GetProperty("webhook-signature").GetString()!;
            string rawBody = req.GetProperty("raw_body").GetString()!;

            long ts = long.Parse(webhookTimestamp, System.Globalization.CultureInfo.InvariantCulture);
            var verifier = new Agent37WebhookVerifier(new FakeTimeProvider(DateTimeOffset.FromUnixTimeSeconds(ts + 30)));

            // Valid signature passes and parses event
            Agent37WebhookVerificationResult valid = verifier.VerifyAndParse(webhookId, webhookTimestamp, webhookSignature, rawBody, secret);
            Assert.True(valid.IsValid, $"Expected delivery '{deliveryName}' to verify cleanly: {valid.ErrorMessage}");
            Assert.NotNull(valid.Event);
            Assert.Equal("instance.status.updated", valid.Event.Type);
            Assert.Equal(TestInstanceId, valid.Event.Data.Id);

            if (deliveryName == "waking_to_running_memory_not_restored")
                Assert.True(valid.Event.Data.IsMemoryNotRestored);
            else
                Assert.False(valid.Event.Data.IsMemoryNotRestored);

            // Multi-signature header (secret rotation): invalid first sig + valid second sig passes
            string rotatedHeader = "v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA= " + webhookSignature;
            Assert.True(verifier.Verify(webhookId, webhookTimestamp, rotatedHeader, rawBody, secret).IsValid);

            // Tampered body MUST fail
            string tamperedBody = rawBody.Replace("running", "stopped", StringComparison.Ordinal);
            Agent37WebhookVerificationResult tamperedResult = verifier.VerifyAndParse(webhookId, webhookTimestamp, webhookSignature, tamperedBody, secret);
            Assert.False(tamperedResult.IsValid);
            Assert.Equal(Agent37WebhookVerificationFailure.InvalidSignature, tamperedResult.FailureReason);

            // Tampered signature MUST fail
            string tamperedSig = "v1," + Convert.ToBase64String(new byte[32]);
            Agent37WebhookVerificationResult badSigResult = verifier.Verify(webhookId, webhookTimestamp, tamperedSig, rawBody, secret);
            Assert.False(badSigResult.IsValid);
            Assert.Equal(Agent37WebhookVerificationFailure.InvalidSignature, badSigResult.FailureReason);

            // Expired timestamp (> 300 s old) MUST fail
            var expiredVerifier = new Agent37WebhookVerifier(new FakeTimeProvider(DateTimeOffset.FromUnixTimeSeconds(ts + 301)));
            Agent37WebhookVerificationResult expiredResult = expiredVerifier.Verify(webhookId, webhookTimestamp, webhookSignature, rawBody, secret);
            Assert.False(expiredResult.IsValid);
            Assert.Equal(Agent37WebhookVerificationFailure.TimestampOutsideWindow, expiredResult.FailureReason);

            // Future timestamp (> 300 s ahead) MUST fail
            var futureVerifier = new Agent37WebhookVerifier(new FakeTimeProvider(DateTimeOffset.FromUnixTimeSeconds(ts - 301)));
            Agent37WebhookVerificationResult futureResult = futureVerifier.Verify(webhookId, webhookTimestamp, webhookSignature, rawBody, secret);
            Assert.False(futureResult.IsValid);
            Assert.Equal(Agent37WebhookVerificationFailure.TimestampOutsideWindow, futureResult.FailureReason);
        }
    }

    [Theory]
    [InlineData(HttpStatusCode.MovedPermanently)]
    [InlineData(HttpStatusCode.Found)]
    [InlineData(HttpStatusCode.TemporaryRedirect)]
    [InlineData(HttpStatusCode.PermanentRedirect)]
    public async Task Redirects_AreBlockedOnBothManagementAndGuestClients(HttpStatusCode redirectStatus)
    {
        var handler = new FakeHttpMessageHandler(_ =>
        {
            var res = new HttpResponseMessage(redirectStatus);
            res.Headers.Location = new Uri("https://attacker.example/steal-creds");
            return res;
        });

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var guest = new Agent37GuestClient(new HttpClient(handler), options);

        var mgmtEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmt.GetInstanceAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.UnexpectedRedirect, mgmtEx.Code);
        Assert.Equal("https://attacker.example/steal-creds", mgmtEx.RedirectLocation);

        var guestEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            guest.CheckLivezAsync(new SandboxExternalId(TestInstanceId), ct: CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.UnexpectedRedirect, guestEx.Code);
        Assert.Equal("https://attacker.example/steal-creds", guestEx.RedirectLocation);

        // Verify SocketsHttpHandler factory explicitly disables auto-redirects
        using SocketsHttpHandler socketsHandler = Agent37ServiceCollectionExtensions.CreateNoRedirectSocketsHandler();
        Assert.False(socketsHandler.AllowAutoRedirect);
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("AB12CD34EF")]
    [InlineData("ab12-cd34")]
    [InlineData("ab12_cd34")]
    [InlineData("ab12.evil.com")]
    [InlineData("../admin")]
    [InlineData("ab12/exec")]
    [InlineData("ab12?foo=bar")]
    [InlineData("ab12#frag")]
    [InlineData("ab12@evil")]
    public void Validator_RejectsInvalidInstanceIds(string badId)
    {
        Assert.False(Agent37IdValidator.IsValidInstanceId(badId));
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateInstanceId(badId));
    }

    [Fact]
    public void Validator_RejectsOverlongInstanceId_AndAcceptsValid63CharId()
    {
        string valid63 = new('a', 63);
        string invalid64 = new('a', 64);

        Assert.True(Agent37IdValidator.IsValidInstanceId(valid63));
        Assert.False(Agent37IdValidator.IsValidInstanceId(invalid64));
    }

    [Theory]
    [InlineData("sbx-create:01947c9e")]
    [InlineData("sbx:create:1")]
    [InlineData("")]
    [InlineData("has space")]
    [InlineData("has/slash")]
    [InlineData("has.dot")]
    public async Task Validator_AndCreateAsync_RejectColonAndInvalidIdempotencyKeys(string badKey)
    {
        Assert.False(Agent37IdValidator.IsValidIdempotencyKey(badKey));
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateIdempotencyKey(badKey));

        var handler = new FakeHttpMessageHandler(_ => throw new InvalidOperationException("HTTP must not be called for invalid key."));
        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options);

        await Assert.ThrowsAsync<ArgumentException>(() =>
            provider.CreateAsync(CreateDefaultRequest(), badKey, CancellationToken.None));
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public void Validator_FormatsCompliantCreateIdempotencyKey_AndBlocksReservedPathsPortsAndEnvVars()
    {
        string key = Agent37IdValidator.FormatCreateIdempotencyKey(new IntentKey("01947c9e-8b2a"));
        Assert.Equal("sbx-create-01947c9e-8b2a", key);
        Assert.DoesNotContain(':', key);
        Assert.True(Agent37IdValidator.IsValidIdempotencyKey(key));

        // Reserved guest paths & ports
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateGuestPath("/health"));
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateGuestPath("/health/"));
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateGuestPath("/_noe/../health"));
        Assert.Throws<ArgumentOutOfRangeException>(() => Agent37IdValidator.ValidateGuestPort(22022));
        Assert.Throws<ArgumentOutOfRangeException>(() => Agent37IdValidator.ValidateGuestPort(3737));

        // Reserved Agent 37 env vars
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateEnvVarName("AGENT37_INSTANCE_ID"));
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateEnvVarName("OPENCLAW_GATEWAY_PORT"));
        Assert.Equal("NOE_ROLE", Agent37IdValidator.ValidateEnvVarName("NOE_ROLE"));
    }

    [Fact]
    public void GuestClient_RejectsHttpClientWithDefaultAuthorizationHeader()
    {
        var misconfiguredClient = new HttpClient(new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)));
        misconfiguredClient.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", TestApiKey);

        Assert.Throws<InvalidOperationException>(() => new Agent37GuestClient(misconfiguredClient, CreateOptions()));
    }

    [Fact]
    public async Task DynamicApiKeyRotation_UpdatesManagementAndGuestHeadersImmediately()
    {
        string currentKey = "sk_live_key_v1";
        var mgmtHandler = new FakeHttpMessageHandler(_ =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("{\"id\":\"ab12cd34ef\",\"status\":\"sleeping\"}", Encoding.UTF8, "application/json")
            });
        var guestHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK));

        var options = CreateOptions(apiKeyProvider: () => currentKey);
        var mgmt = new Agent37ManagementClient(new HttpClient(mgmtHandler), options);
        var guest = new Agent37GuestClient(new HttpClient(guestHandler), options);

        await mgmt.SleepInstanceAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);
        await guest.CheckLivezAsync(new SandboxExternalId(TestInstanceId), ct: CancellationToken.None);

        currentKey = "sk_live_key_v2_rotated";

        await mgmt.SleepInstanceAsync(new SandboxExternalId(TestInstanceId), CancellationToken.None);
        await guest.CheckLivezAsync(new SandboxExternalId(TestInstanceId), ct: CancellationToken.None);

        Assert.Equal("Bearer sk_live_key_v1", mgmtHandler.Requests[0].Authorization);
        Assert.Equal("Bearer sk_live_key_v2_rotated", mgmtHandler.Requests[1].Authorization);
        Assert.Equal("sk_live_key_v1", guestHandler.Requests[0].GetHeader(Agent37GuestClient.Agent37KeyHeader));
        Assert.Equal("sk_live_key_v2_rotated", guestHandler.Requests[1].GetHeader(Agent37GuestClient.Agent37KeyHeader));
        Assert.All(guestHandler.Requests, r => Assert.Null(r.Authorization));
    }

    [Fact]
    public async Task GetReadinessAsync_ProbesLivezThenReadyzAndReportsFourStages()
    {
        var handler = new FakeHttpMessageHandler(req =>
        {
            if (req.RequestUri!.AbsolutePath == "/_noe/livez")
                return new HttpResponseMessage(HttpStatusCode.OK);

            if (req.RequestUri!.AbsolutePath == "/_noe/readyz")
            {
                return new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new StringContent("{\"stage\":\"ready\"}", Encoding.UTF8, "application/json")
                };
            }

            throw new InvalidOperationException($"Unexpected guest path: {req.RequestUri}");
        });

        var options = CreateOptions();
        var guest = new Agent37GuestClient(new HttpClient(handler), options, new FakeTimeProvider(FixedNow));

        GuestReadiness readiness = await guest.GetReadinessAsync(new SandboxExternalId(TestInstanceId), ct: CancellationToken.None);

        Assert.True(readiness.IsPlacementEligible);
        Assert.Equal(GuestReadinessStage.ExecutionReady, readiness.Stage);
        Assert.True(readiness.LivezOk);
        Assert.True(readiness.BootstrapAuthenticated);
        Assert.True(readiness.StateSynchronized);
        Assert.True(readiness.ExecutionReady);
        Assert.Equal(2, handler.Requests.Count);
        Assert.All(handler.Requests, r => Assert.Null(r.Authorization));
    }

    [Fact]
    public async Task ListByMetadataAsync_FiltersMatchingInstancesAndValidatesIds()
    {
        using var fixture = LoadFixture("agent37_create_201.json");
        string instanceJson = fixture.RootElement.GetProperty("response").GetProperty("body").GetRawText();

        var handler = new FakeHttpMessageHandler(_ =>
            new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent($"[{instanceJson}]", Encoding.UTF8, "application/json")
            });

        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options);

        IReadOnlyList<SandboxInfo> matched = await provider.ListByMetadataAsync(
            new Dictionary<string, string> { ["noe_intent_id"] = "01947c9e-8b2a-7d10-a3f1-000000000001" },
            CancellationToken.None);
        Assert.Single(matched);
        Assert.Equal(TestInstanceId, matched[0].ExternalId.Value);

        IReadOnlyList<SandboxInfo> unmatched = await provider.ListByMetadataAsync(
            new Dictionary<string, string> { ["noe_intent_id"] = "different-intent" },
            CancellationToken.None);
        Assert.Empty(unmatched);
    }

    [Fact]
    public void AddNoeAgent37_RegistersDualClientsVerifierAndSandboxProvider()
    {
        var services = new ServiceCollection();
        services.AddNoeAgent37(opts =>
        {
            opts.ApiKeyProvider = () => TestApiKey;
            opts.GuestTokenProvider = _ => TestGuestToken;
        });

        using ServiceProvider sp = services.BuildServiceProvider();

        ISandboxProvider provider = sp.GetRequiredService<ISandboxProvider>();
        Agent37SandboxProvider concrete = Assert.IsType<Agent37SandboxProvider>(provider);
        Assert.Equal("agent37", concrete.Name);
        Assert.True(concrete.Capabilities.HasFlag(SandboxProviderCapabilities.IdempotentCreate));
        Assert.True(concrete.Capabilities.HasFlag(SandboxProviderCapabilities.FixedRecoveryExec));
        Assert.False(concrete.Capabilities.HasFlag(SandboxProviderCapabilities.UnixUidIsolation));

        Assert.NotNull(sp.GetRequiredService<Agent37ManagementClient>());
        Assert.NotNull(sp.GetRequiredService<Agent37GuestClient>());
        Assert.NotNull(sp.GetRequiredService<Agent37WebhookVerifier>());

        var httpFactory = sp.GetRequiredService<IHttpClientFactory>();
        HttpClient mgmtClient = httpFactory.CreateClient(Agent37ManagementClient.HttpClientName);
        HttpClient guestClient = httpFactory.CreateClient(Agent37GuestClient.HttpClientName);
        Assert.NotSame(mgmtClient, guestClient);
        Assert.Equal("https://api.agent37.com/v1/", mgmtClient.BaseAddress!.ToString());
        Assert.Null(guestClient.BaseAddress);
    }

    [Fact]
    public async Task T19_B2_DeleteAsync_FailsClosedWhenVerifierIsMissingOrNotInDeletingState()
    {
        var handler = new FakeHttpMessageHandler(_ =>
            throw new InvalidOperationException("HTTP DELETE must never be called when verifier is missing or rejects."));
        var options = CreateOptions();
        var id = new SandboxExternalId(TestInstanceId);
        var nonemptyReceipt = new DeletionReceiptId("rcpt-arbitrary-nonempty-001");

        // 1. Direct Agent37SandboxProvider with omitted/null verifier MUST default to RejectAllDeletionReceiptVerifier and fail closed
        var directProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options);

        await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
            directProvider.DeleteAsync(id, nonemptyReceipt, CancellationToken.None));
        Assert.Empty(handler.Requests);

        // 2. DI AddNoeAgent37 without any registered IDeletionReceiptVerifier MUST fail closed
        var services = new ServiceCollection();
        services.AddNoeAgent37(opts =>
        {
            opts.ApiKeyProvider = () => TestApiKey;
            opts.GuestTokenProvider = _ => TestGuestToken;
        });
        await using (ServiceProvider sp = services.BuildServiceProvider())
        {
            ISandboxProvider diProvider = sp.GetRequiredService<ISandboxProvider>();
            await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
                diProvider.DeleteAsync(id, nonemptyReceipt, CancellationToken.None));
        }

        // 3. Generation-bound verifier returning wrong state (Running instead of Deleting) or mismatched ExternalId MUST fail closed
        var badStateVerifier = new StubGenerationBoundVerifier(
            DeletionReceiptVerification.Verified(
                new SandboxId("sbx-1"),
                id,
                new JournalGeneration(2),
                SandboxState.Running));
        var badStateProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options,
            badStateVerifier);

        await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
            badStateProvider.DeleteAsync(id, nonemptyReceipt, CancellationToken.None));
        Assert.Empty(handler.Requests);

        var mismatchedIdVerifier = new StubGenerationBoundVerifier(
            DeletionReceiptVerification.Verified(
                new SandboxId("sbx-1"),
                new SandboxExternalId("zz99yy88xx"),
                new JournalGeneration(2),
                SandboxState.Deleting));
        var mismatchedProvider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options,
            mismatchedIdVerifier);

        await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
            mismatchedProvider.DeleteAsync(id, nonemptyReceipt, CancellationToken.None));
        Assert.Empty(handler.Requests);
    }

    [Fact]
    public async Task T19_H11_DeleteAndSleepAcks_FailClosedOnDeletedFalseMissingFlagNonSleepingStatusOrMismatchedId()
    {
        var options = CreateOptions();
        var id = new SandboxExternalId(TestInstanceId);

        // 1. DELETE with deleted: false -> UncertainOutcome
        var deleteFalseHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent($$"""{"id":"{{TestInstanceId}}","deleted":false}""", Encoding.UTF8, "application/json")
        });
        var mgmtFalse = new Agent37ManagementClient(new HttpClient(deleteFalseHandler), options);
        var deleteFalseEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmtFalse.DeleteInstanceAsync(id, CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.UncertainOutcome, deleteFalseEx.Code);
        Assert.Equal("delete_not_confirmed", deleteFalseEx.RawCode);

        // 2. DELETE missing 'deleted' flag -> ProtocolError
        var deleteMissingFlagHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent($$"""{"id":"{{TestInstanceId}}"}""", Encoding.UTF8, "application/json")
        });
        var mgmtMissing = new Agent37ManagementClient(new HttpClient(deleteMissingFlagHandler), options);
        var deleteMissingEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmtMissing.DeleteInstanceAsync(id, CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.ProtocolError, deleteMissingEx.Code);
        Assert.Equal("missing_deleted_flag", deleteMissingEx.RawCode);

        // 3. DELETE returning mismatched instance ID -> ProtocolError
        var deleteMismatchHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"id":"other99999","deleted":true}""", Encoding.UTF8, "application/json")
        });
        var mgmtDeleteMismatch = new Agent37ManagementClient(new HttpClient(deleteMismatchHandler), options);
        var deleteMismatchEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmtDeleteMismatch.DeleteInstanceAsync(id, CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.ProtocolError, deleteMismatchEx.Code);
        Assert.Equal("instance_id_mismatch", deleteMismatchEx.RawCode);

        // 4. SLEEP returning mismatched instance ID -> ProtocolError
        var sleepMismatchHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent("""{"id":"other99999","status":"sleeping"}""", Encoding.UTF8, "application/json")
        });
        var mgmtSleepMismatch = new Agent37ManagementClient(new HttpClient(sleepMismatchHandler), options);
        var sleepMismatchEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmtSleepMismatch.SleepInstanceAsync(id, CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.ProtocolError, sleepMismatchEx.Code);
        Assert.Equal("instance_id_mismatch", sleepMismatchEx.RawCode);

        // 5. SLEEP returning non-sleeping status ("running") -> UncertainOutcome
        var sleepRunningHandler = new FakeHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent($$"""{"id":"{{TestInstanceId}}","status":"running"}""", Encoding.UTF8, "application/json")
        });
        var mgmtSleepRunning = new Agent37ManagementClient(new HttpClient(sleepRunningHandler), options);
        var sleepRunningEx = await Assert.ThrowsAsync<Agent37ApiException>(() =>
            mgmtSleepRunning.SleepInstanceAsync(id, CancellationToken.None));
        Assert.Equal(Agent37ErrorCode.UncertainOutcome, sleepRunningEx.Code);
        Assert.Equal("sleep_not_confirmed", sleepRunningEx.RawCode);
    }

    [Fact]
    public async Task T19_M12_CreateAsync_TransmitsAllowlistedBuilderEnvWithoutBootstrapToken_AndRejectsForbiddenSecrets()
    {
        using var fixture = LoadFixture("agent37_create_201.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(handler), options),
            new Agent37GuestClient(new HttpClient(handler), options),
            options,
            timeProvider: new FakeTimeProvider(FixedNow));

        // 1. Builder request with BootstrapEnrollmentToken == null MUST still transmit NOE_BUILDER_MODE=1, NOE_ROLE=builder, and allowlisted env in wire 'env'
        var builderReq = CreateDefaultRequest(bootstrapToken: null) with
        {
            Metadata = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["NOE_BUILDER_MODE"] = "1",
                ["NOE_ROLE"] = "builder",
                ["noe_mesh_enrollment"] = "disabled",
                ["env.DOTNET_CLI_TELEMETRY_OPTOUT"] = "1",
                ["env.DEBIAN_FRONTEND"] = "noninteractive"
            }
        };

        await provider.CreateAsync(builderReq, TestIdempotencyKey, CancellationToken.None);

        CapturedRequest captured = Assert.Single(handler.Requests);
        using var body = JsonDocument.Parse(captured.Body!);
        JsonElement envEl = body.RootElement.GetProperty("env");
        Assert.Equal("1", envEl.GetProperty("NOE_BUILDER_MODE").GetString());
        Assert.Equal("builder", envEl.GetProperty("NOE_ROLE").GetString());
        Assert.Equal("1", envEl.GetProperty("DOTNET_CLI_TELEMETRY_OPTOUT").GetString());
        Assert.Equal("noninteractive", envEl.GetProperty("DEBIAN_FRONTEND").GetString());
        Assert.False(envEl.TryGetProperty("NOE_BOOTSTRAP_TOKEN", out _));

        // 2. Forbidden secrets or Agent 37 reserved env vars MUST be rejected with zero HTTP calls
        var forbiddenSecretReq = CreateDefaultRequest(bootstrapToken: null) with
        {
            Metadata = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["NOE_BUILDER_MODE"] = "1",
                ["env.OPENAI_API_KEY"] = "sk-forbidden-secret"
            }
        };
        await Assert.ThrowsAsync<ArgumentException>(() =>
            provider.CreateAsync(forbiddenSecretReq, TestIdempotencyKey, CancellationToken.None));

        var reservedVarReq = CreateDefaultRequest(bootstrapToken: null) with
        {
            Metadata = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["NOE_BUILDER_MODE"] = "1",
                ["env.AGENT37_INSTANCE_ID"] = "spoofed"
            }
        };
        await Assert.ThrowsAsync<ArgumentException>(() =>
            provider.CreateAsync(reservedVarReq, TestIdempotencyKey, CancellationToken.None));

        // 3. Combining builder mode with a non-null bootstrap token MUST fail closed
        var tokenInBuilderReq = CreateDefaultRequest(bootstrapToken: "noe_boot_forbidden_in_builder") with
        {
            Metadata = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["NOE_BUILDER_MODE"] = "1",
                ["NOE_ROLE"] = "builder"
            }
        };
        await Assert.ThrowsAsync<ArgumentException>(() =>
            provider.CreateAsync(tokenInBuilderReq, TestIdempotencyKey, CancellationToken.None));

        Assert.Single(handler.Requests);
    }

    [Theory]
    [InlineData("/health")]
    [InlineData("/health/")]
    [InlineData("/health//")]
    [InlineData("/health?foo")]
    [InlineData("/health?x=1")]
    [InlineData("/health/?x=1")]
    [InlineData("/health#bar")]
    [InlineData("/health/#y")]
    [InlineData("/HEALTH?foo=1#bar")]
    [InlineData("/%68ealth?foo=1")]
    public void T19_L1_ValidateGuestPath_RejectsHealthWithQueryFragmentSlashesOrEncoding(string reservedPath)
    {
        Assert.Throws<ArgumentException>(() => Agent37IdValidator.ValidateGuestPath(reservedPath));
    }

    [Theory]
    [InlineData("/_noe/livez")]
    [InlineData("/_noe/readyz?verbose=1")]
    [InlineData("/_noe/health")]
    [InlineData("/healthz")]
    public void T19_L1_ValidateGuestPath_PermitsNonReservedPathsWithQuery(string allowedPath)
    {
        Assert.Equal(allowedPath, Agent37IdValidator.ValidateGuestPath(allowedPath));
    }

    [Fact]
    public async Task R_REVPN_M18_SnapshotReadinessPoll_CancelsInFlightHttpSendAndBodyReadAtDeadline()
    {
        // Case 1: In-flight GET /v1/templates/{name} hangs past SnapshotReadyTimeout -> linked CTS cancels it & throws TimeoutException
        var time1 = new FakeTimeProvider(FixedNow);
        var pollStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        bool pollTokenCancelled = false;

        var hangingSendHandler = new AsyncFakeHttpMessageHandler(async (req, ct) =>
        {
            string path = req.RequestUri!.AbsolutePath;
            if (req.Method == HttpMethod.Post && path.EndsWith("/snapshot", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.Created)
                {
                    Content = new StringContent(
                        """{"name":"noe-snap-m18-send","scope":"workspace","status":"saving","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612000}""",
                        Encoding.UTF8,
                        "application/json")
                };
            }

            if (req.Method == HttpMethod.Get && path.EndsWith("/templates/noe-snap-m18-send", StringComparison.Ordinal))
            {
                pollStarted.TrySetResult();
                try
                {
                    await Task.Delay(Timeout.InfiniteTimeSpan, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    pollTokenCancelled = true;
                    throw;
                }
            }

            throw new InvalidOperationException($"Unexpected request: {req.Method} {req.RequestUri}");
        });

        var options1 = CreateOptions();
        options1.SnapshotReadyTimeout = TimeSpan.FromSeconds(5);
        options1.SnapshotReadyPollInterval = TimeSpan.Zero;
        options1.SnapshotReadyMaxPollAttempts = 5;

        var provider1 = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(hangingSendHandler), options1),
            new Agent37GuestClient(new HttpClient(hangingSendHandler), options1, time1),
            options1,
            timeProvider: time1);

        Task<SnapshotOutcome> sendTask = provider1.SnapshotAsync(
            new SandboxExternalId(TestInstanceId),
            "noe-snap-m18-send",
            description: null,
            SnapshotMode.Filesystem,
            CancellationToken.None);

        await pollStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        time1.Advance(TimeSpan.FromSeconds(5));

        await Assert.ThrowsAsync<TimeoutException>(() => sendTask);
        Assert.True(pollTokenCancelled);

        // Case 2: HTTP 200 headers arrive immediately, but response body read hangs past SnapshotReadyTimeout -> cancelled & throws TimeoutException
        var time2 = new FakeTimeProvider(FixedNow);
        var bodyReadStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        bool bodyTokenCancelled = false;

        var hangingBodyHandler = new AsyncFakeHttpMessageHandler((req, _) =>
        {
            string path = req.RequestUri!.AbsolutePath;
            if (req.Method == HttpMethod.Post && path.EndsWith("/snapshot", StringComparison.Ordinal))
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.Created)
                {
                    Content = new StringContent(
                        """{"name":"noe-snap-m18-body","scope":"workspace","status":"saving","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612000}""",
                        Encoding.UTF8,
                        "application/json")
                });
            }

            if (req.Method == HttpMethod.Get && path.EndsWith("/templates/noe-snap-m18-body", StringComparison.Ordinal))
            {
                return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK)
                {
                    Content = new HangingReadHttpContent(bodyReadStarted, () => bodyTokenCancelled = true)
                });
            }

            throw new InvalidOperationException($"Unexpected request: {req.Method} {req.RequestUri}");
        });

        var options2 = CreateOptions();
        options2.SnapshotReadyTimeout = TimeSpan.FromSeconds(5);
        options2.SnapshotReadyPollInterval = TimeSpan.Zero;
        options2.SnapshotReadyMaxPollAttempts = 5;

        var provider2 = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(hangingBodyHandler), options2),
            new Agent37GuestClient(new HttpClient(hangingBodyHandler), options2, time2),
            options2,
            timeProvider: time2);

        Task<SnapshotOutcome> bodyTask = provider2.SnapshotAsync(
            new SandboxExternalId(TestInstanceId),
            "noe-snap-m18-body",
            description: null,
            SnapshotMode.Filesystem,
            CancellationToken.None);

        await bodyReadStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        time2.Advance(TimeSpan.FromSeconds(5));

        await Assert.ThrowsAsync<TimeoutException>(() => bodyTask);
        Assert.True(bodyTokenCancelled);

        // Case 3: Ready response returned after deadline already elapsed -> rejected with TimeoutException
        var time3 = new FakeTimeProvider(FixedNow);
        var lateReadyHandler = new FakeHttpMessageHandler(req =>
        {
            string path = req.RequestUri!.AbsolutePath;
            if (req.Method == HttpMethod.Post && path.EndsWith("/snapshot", StringComparison.Ordinal))
            {
                return new HttpResponseMessage(HttpStatusCode.Created)
                {
                    Content = new StringContent(
                        """{"name":"noe-snap-m18-late","scope":"workspace","status":"saving","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612000}""",
                        Encoding.UTF8,
                        "application/json")
                };
            }

            time3.Advance(TimeSpan.FromSeconds(6));
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(
                    """{"name":"noe-snap-m18-late","scope":"workspace","status":"ready","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612006,"revisions":[{"revision":1,"created":1797612000,"snapshot_id":"sn_late_ready","size_bytes":4000000000,"mode":"filesystem"}]}""",
                    Encoding.UTF8,
                    "application/json")
            };
        });

        var options3 = CreateOptions();
        options3.SnapshotReadyTimeout = TimeSpan.FromSeconds(5);
        options3.SnapshotReadyPollInterval = TimeSpan.Zero;
        var provider3 = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(lateReadyHandler), options3),
            new Agent37GuestClient(new HttpClient(lateReadyHandler), options3, time3),
            options3,
            timeProvider: time3);

        await Assert.ThrowsAsync<TimeoutException>(() =>
            provider3.SnapshotAsync(
                new SandboxExternalId(TestInstanceId),
                "noe-snap-m18-late",
                description: null,
                SnapshotMode.Filesystem,
                CancellationToken.None));
    }

    [Fact]
    public async Task T19_M4_CreateAndPatch_EnforceLockedManagedInstanceSleepPolicy()
    {
        using var patchFixture = LoadFixture("agent37_patch_unset_bootstrap_env_200.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(patchFixture.RootElement.GetProperty("response")));

        var options = CreateOptions();
        var mgmt = new Agent37ManagementClient(new HttpClient(handler), options);
        var provider = new Agent37SandboxProvider(mgmt, new Agent37GuestClient(new HttpClient(handler), options), options);
        var id = new SandboxExternalId(TestInstanceId);

        // 1. CreateInstanceAsync rejects idle_timeout_seconds < 3600, auto_sleep=false, auto_wake=true, auto_delete_seconds!=null
        var baseCreate = new Agent37CreateInstanceRequest(
            Template: "noe-sandbox-default@1",
            Type: "default",
            Region: "us",
            Resources: new Agent37Resources(4, 16, 40),
            Name: "noe-sbx-policy",
            Metadata: null,
            Env: null,
            AutoSleep: true,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null);

        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            mgmt.CreateInstanceAsync(baseCreate with { IdleTimeoutSeconds = 3599 }, TestIdempotencyKey, CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            mgmt.CreateInstanceAsync(baseCreate with { IdleTimeoutSeconds = 600 }, TestIdempotencyKey, CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.CreateInstanceAsync(baseCreate with { AutoSleep = false }, TestIdempotencyKey, CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.CreateInstanceAsync(baseCreate with { AutoWake = true }, TestIdempotencyKey, CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.CreateInstanceAsync(baseCreate with { AutoDeleteSeconds = 3600 }, TestIdempotencyKey, CancellationToken.None));

        // Provider CreateAsync also rejects idle_timeout_seconds < 3600 with zero HTTP calls
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            provider.CreateAsync(CreateDefaultRequest() with { IdleTimeoutSeconds = 1200 }, TestIdempotencyKey, CancellationToken.None));
        Assert.Empty(handler.Requests);

        // 2. PATCH rejects disabling auto_sleep, lowering idle_timeout_seconds < 3600, enabling auto_wake, or setting auto_delete_seconds
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.PatchInstanceAsync(id, new Agent37PatchInstanceRequest(AutoSleep: false), CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            mgmt.PatchInstanceAsync(id, new Agent37PatchInstanceRequest(IdleTimeoutSeconds: 1800), CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentOutOfRangeException>(() =>
            mgmt.PatchInstanceAsync(id, new Agent37PatchInstanceRequest(IdleTimeoutSeconds: 3599), CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.PatchInstanceAsync(id, new Agent37PatchInstanceRequest(AutoWake: true), CancellationToken.None));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            mgmt.PatchInstanceAsync(id, new Agent37PatchInstanceRequest(AutoDeleteSeconds: 60), CancellationToken.None));
        Assert.Empty(handler.Requests);

        // 3. Valid PATCH keeping auto_sleep=true and idle_timeout_seconds >= 3600 succeeds
        Agent37Instance patched = await mgmt.PatchInstanceAsync(
            id,
            new Agent37PatchInstanceRequest(AutoSleep: true, IdleTimeoutSeconds: 3600),
            CancellationToken.None);
        Assert.Equal(TestInstanceId, patched.Id);
        Assert.Single(handler.Requests);

        // 4. Options validation also rejects disabled NativeAutoSleep or NativeIdleTimeoutSeconds < 3600
        Agent37ClientOptions badAutoSleepOpts = CreateOptions();
        badAutoSleepOpts.Provider = new Agent37ProviderOptions(NativeAutoSleep: false);
        Assert.False(badAutoSleepOpts.Validate().IsSuccess);

        Agent37ClientOptions lowTimeoutOpts = CreateOptions();
        lowTimeoutOpts.Provider = new Agent37ProviderOptions(NativeIdleTimeoutSeconds: 600);
        Assert.False(lowTimeoutOpts.Validate().IsSuccess);
    }

    [Fact]
    public async Task DeleteAsync_TransientVerifierResolutionFailure_IsNotPermanentlyCached()
    {
        using var fixture = LoadFixture("agent37_delete_200.json");
        int httpCallCount = 0;
        var handler = new FakeHttpMessageHandler(_ =>
            ++httpCallCount == 1
                ? BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response"))
                : BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("repeat_response")));

        var id = new SandboxExternalId(TestInstanceId);
        var receipt = new DeletionReceiptId("rcpt-verified-retry-001");
        var stubVerifier = new StubDeletionReceiptVerifier();
        stubVerifier.Approve(id, receipt);

        int resolutionAttempts = 0;
        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(new FakeTimeProvider(FixedNow));
        services.AddNoeAgent37(CreateOptions());
        services.AddHttpClient(Agent37ManagementClient.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(() => handler);
        services.AddSingleton<IDeletionReceiptVerifier>(_ =>
        {
            if (Interlocked.Increment(ref resolutionAttempts) == 1)
                throw new InvalidOperationException("Transient deletion verifier initialization failure.");

            return stubVerifier;
        });

        await using ServiceProvider sp = services.BuildServiceProvider();
        ISandboxProvider provider = sp.GetRequiredService<ISandboxProvider>();

        // First attempt throws during lazy verifier resolution; zero HTTP calls made.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            provider.DeleteAsync(id, receipt, CancellationToken.None));
        Assert.Equal(1, Volatile.Read(ref resolutionAttempts));
        Assert.Empty(handler.Requests);

        // Second attempt retries verifier resolution (LazyThreadSafetyMode.PublicationOnly) and succeeds.
        await provider.DeleteAsync(id, receipt, CancellationToken.None);
        Assert.Equal(2, Volatile.Read(ref resolutionAttempts));
        Assert.Single(handler.Requests);

        // Third attempt reuses the published verifier instance without invoking the factory again.
        await provider.DeleteAsync(id, receipt, CancellationToken.None);
        Assert.Equal(2, Volatile.Read(ref resolutionAttempts));
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task CreateAsync_CreateIntentsTable_IsStrictAndSchemaDdlRunsOncePostCommit()
    {
        using var fixture = LoadFixture("agent37_create_201.json");
        var handler = new FakeHttpMessageHandler(_ =>
            BuildResponseFromFixtureElement(fixture.RootElement.GetProperty("response")));

        await using var connection = new SqliteConnection("Data Source=:memory:");
        await connection.OpenAsync();
        var writer = new FailFirstCommitSqliteWriteExecutor(connection);

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(new FakeTimeProvider(FixedNow));
        services.AddSingleton<ISqliteWriteExecutor>(writer);
        services.AddNoeAgent37(CreateOptions());
        services.AddHttpClient(Agent37ManagementClient.HttpClientName)
            .ConfigurePrimaryHttpMessageHandler(() => handler);

        await using ServiceProvider sp = services.BuildServiceProvider();
        ISandboxProvider provider = sp.GetRequiredService<ISandboxProvider>();

        // 1. First CreateAsync rolls back before commit -> schema must NOT be marked ready.
        await Assert.ThrowsAsync<IOException>(() =>
            provider.CreateAsync(CreateDefaultRequest(), "sbx-create-strict-1", CancellationToken.None));
        Assert.Empty(handler.Requests);
        Assert.Null(await QueryTableSqlAsync(connection, "agent37_create_intents"));

        // 2. Second CreateAsync commits -> DDL runs with STRICT and commits.
        SandboxCreateOutcome created1 = await provider.CreateAsync(
            CreateDefaultRequest(), "sbx-create-strict-1", CancellationToken.None);
        Assert.Equal(SandboxCreateStatus.Created, created1.Status);

        string? tableSql = await QueryTableSqlAsync(connection, "agent37_create_intents");
        Assert.NotNull(tableSql);
        Assert.Contains("STRICT", tableSql, StringComparison.OrdinalIgnoreCase);

        // Verify SQLite actually enforces STRICT column typing on the created table.
        await using (SqliteCommand badTypeCmd = connection.CreateCommand())
        {
            badTypeCmd.CommandText = """
                INSERT INTO agent37_create_intents (intent_id, first_dispatched_at_ms, dispatch_digest)
                VALUES ('bad-type', 'not-an-integer', 'abc');
                """;
            await Assert.ThrowsAsync<SqliteException>(() => badTypeCmd.ExecuteNonQueryAsync());
        }

        // 3. Subsequent CreateAsync succeeds normally with DDL gated off post-commit.
        SandboxCreateOutcome created2 = await provider.CreateAsync(
            CreateDefaultRequest(), "sbx-create-strict-2", CancellationToken.None);
        Assert.Equal(SandboxCreateStatus.Created, created2.Status);

        // 4. Proves DDL is truly skipped after post-commit flag is set: dropping the table causes INSERT to fail instead of recreating it.
        await using (SqliteCommand dropCmd = connection.CreateCommand())
        {
            dropCmd.CommandText = "DROP TABLE agent37_create_intents;";
            await dropCmd.ExecuteNonQueryAsync();
        }

        await Assert.ThrowsAsync<SqliteException>(() =>
            provider.CreateAsync(CreateDefaultRequest(), "sbx-create-strict-3", CancellationToken.None));
    }

    private static async Task<string?> QueryTableSqlAsync(SqliteConnection connection, string tableName)
    {
        await using SqliteCommand cmd = connection.CreateCommand();
        cmd.CommandText = "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = $name;";
        cmd.Parameters.AddWithValue("$name", tableName);
        object? result = await cmd.ExecuteScalarAsync();
        return result is null || result == DBNull.Value ? null : Convert.ToString(result, System.Globalization.CultureInfo.InvariantCulture);
    }

    private sealed class FailFirstCommitSqliteWriteExecutor(SqliteConnection connection) : ISqliteWriteExecutor
    {
        private int _calls;

        public async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default)
        {
            int call = Interlocked.Increment(ref _calls);
            await using DbTransaction tx = await connection.BeginTransactionAsync(ct);
            var unit = new SimpleWriteUnit(connection, tx);
            T result = await operation(unit, ct);
            if (call == 1)
            {
                await tx.RollbackAsync(ct);
                throw new IOException("Simulated commit failure before transaction commit.");
            }

            await tx.CommitAsync(ct);
            return result;
        }

        private sealed class SimpleWriteUnit(DbConnection connection, DbTransaction transaction) : IWriteUnit
        {
            public DbConnection Connection { get; } = connection;
            public DbTransaction Transaction { get; } = transaction;
            public long PostCommitCommitSeq { get; set; }
            public void RegisterPostCommitTopic(TopicKey topic) { }
        }
    }

    private sealed class AsyncFakeHttpMessageHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> responder)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            responder(request, cancellationToken);
    }

    private sealed class HangingReadHttpContent(TaskCompletionSource readStarted, Action onCancelled) : HttpContent
    {
        protected override Task SerializeToStreamAsync(Stream stream, TransportContext? context) =>
            Task.CompletedTask;

        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context, CancellationToken cancellationToken)
        {
            readStarted.TrySetResult();
            try
            {
                await Task.Delay(Timeout.InfiniteTimeSpan, cancellationToken).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                onCancelled();
                throw;
            }
        }

        protected override bool TryComputeLength(out long length)
        {
            length = 0;
            return false;
        }
    }

    private sealed record CapturedRequest(
        HttpMethod Method,
        Uri? Uri,
        string? Authorization,
        bool? ExpectContinue,
        IReadOnlyDictionary<string, string[]> Headers,
        string? Body)
    {
        public bool HasHeader(string name) => Headers.ContainsKey(name);

        public string? GetHeader(string name) =>
            Headers.TryGetValue(name, out string[]? values) ? string.Join(",", values) : null;
    }

    private sealed class FakeHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        private readonly List<CapturedRequest> _requests = [];
        public IReadOnlyList<CapturedRequest> Requests => _requests;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            string? body = request.Content is not null
                ? await request.Content.ReadAsStringAsync(cancellationToken).ConfigureAwait(false)
                : null;

            var headers = new Dictionary<string, string[]>(StringComparer.OrdinalIgnoreCase);
            foreach (var h in request.Headers)
                headers[h.Key] = h.Value.ToArray();

            _requests.Add(new CapturedRequest(
                request.Method,
                request.RequestUri,
                request.Headers.Authorization?.ToString(),
                request.Headers.ExpectContinue,
                headers,
                body));

            return responder(request);
        }
    }

    private sealed class StubDeletionReceiptVerifier : IDeletionReceiptVerifier
    {
        private readonly HashSet<(string ExternalId, string ReceiptId)> _approved = [];

        public void Approve(SandboxExternalId id, DeletionReceiptId receiptId) =>
            _approved.Add((id.Value, receiptId.Value));

        public Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct) =>
            Task.FromResult(_approved.Contains((id.Value, receiptId.Value)));
    }

    private sealed class StubGenerationBoundVerifier(DeletionReceiptVerification response) : IGenerationBoundDeletionReceiptVerifier
    {
        public Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct) =>
            Task.FromResult(response.IsVerified && response.ExternalId == id && response.State == SandboxState.Deleting);

        public Task<DeletionReceiptVerification> VerifyAuthorizationAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct) =>
            Task.FromResult(response);
    }
}
