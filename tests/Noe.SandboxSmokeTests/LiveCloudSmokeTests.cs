using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Engine;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.Snapshots;
using Noe.Vpn;

namespace Noe.SandboxSmokeTests;

/// <summary>
/// Always-run offline contract smoke checks plus opt-in live Agent 37 and NetBird cloud smoke tests (plan §25, T12).
/// Live tests are gated via <see cref="LiveEnvFactAttribute"/> so missing credentials report honestly as <c>Skipped</c>
/// rather than fake-passing. All live mutations clean up in <c>finally</c> blocks with retries and bounded timeouts.
/// </summary>
public sealed class LiveCloudSmokeTests
{
    private const string DefaultAgent37Region = "us";
    private static readonly TimeSpan LiveOperationTimeout = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan StatePollInterval = TimeSpan.FromSeconds(2);
    private static readonly TimeSpan CleanupTotalTimeout = TimeSpan.FromSeconds(60);
    private static readonly TimeSpan CleanupPerAttemptTimeout = TimeSpan.FromSeconds(15);

    // -------------------------------------------------------------------------
    // Always-run offline contract smoke tests (regular [Fact])
    // -------------------------------------------------------------------------

    [Fact]
    public void LiveEnvFactAttribute_SetsSkipReason_WhenRequiredEnvVarIsMissing()
    {
        const string missingVar = "NOE_LIVE_SMOKE_NONEXISTENT_TEST_VAR";

        var attribute = new LiveEnvFactAttribute(missingVar);
        Assert.False(string.IsNullOrWhiteSpace(attribute.Skip));
        Assert.Contains("Skipped live cloud smoke test:", attribute.Skip, StringComparison.Ordinal);
        Assert.Contains(missingVar, attribute.Skip, StringComparison.Ordinal);
        Assert.Contains($"{LiveEnvFactAttribute.LiveSmokeOptInEnvVar}=1", attribute.Skip, StringComparison.Ordinal);

        attribute.RequireSnapshotOptIn = true;
        Assert.Contains($"{LiveEnvFactAttribute.LiveSnapshotSmokeOptInEnvVar}=1", attribute.Skip, StringComparison.Ordinal);

        string? skipWhenOptInFalse = LiveEnvFactAttribute.EvaluateSkipReason(
            [LiveEnvFactAttribute.Agent37ApiKeyEnvVar],
            requireLiveOptIn: true,
            requireSnapshotOptIn: false,
            requireNetBirdCli: false,
            getEnvironmentVariable: name => name switch
            {
                LiveEnvFactAttribute.LiveSmokeOptInEnvVar => "0",
                LiveEnvFactAttribute.Agent37ApiKeyEnvVar => "canary-key-present",
                _ => null
            });
        Assert.NotNull(skipWhenOptInFalse);
        Assert.Contains($"{LiveEnvFactAttribute.LiveSmokeOptInEnvVar}=1", skipWhenOptInFalse, StringComparison.Ordinal);

        string? skipWhenWhitespaceSecret = LiveEnvFactAttribute.EvaluateSkipReason(
            [LiveEnvFactAttribute.NetBirdApiTokenEnvVar],
            requireLiveOptIn: true,
            requireSnapshotOptIn: false,
            requireNetBirdCli: false,
            getEnvironmentVariable: name => name switch
            {
                LiveEnvFactAttribute.LiveSmokeOptInEnvVar => "1",
                LiveEnvFactAttribute.NetBirdApiTokenEnvVar => "   ",
                _ => null
            });
        Assert.NotNull(skipWhenWhitespaceSecret);
        Assert.Contains(LiveEnvFactAttribute.NetBirdApiTokenEnvVar, skipWhenWhitespaceSecret, StringComparison.Ordinal);

        string? skipWhenCliMissing = LiveEnvFactAttribute.EvaluateSkipReason(
            [LiveEnvFactAttribute.NetBirdApiTokenEnvVar],
            requireLiveOptIn: true,
            requireSnapshotOptIn: false,
            requireNetBirdCli: true,
            getEnvironmentVariable: name => name switch
            {
                LiveEnvFactAttribute.LiveSmokeOptInEnvVar => "1",
                LiveEnvFactAttribute.NetBirdApiTokenEnvVar => "canary-token-present",
                _ => null
            },
            isNetBirdCliAvailable: () => false);
        Assert.NotNull(skipWhenCliMissing);
        Assert.Contains("netbird", skipWhenCliMissing, StringComparison.OrdinalIgnoreCase);

        string? noSkipWhenAllSatisfied = LiveEnvFactAttribute.EvaluateSkipReason(
            [LiveEnvFactAttribute.Agent37ApiKeyEnvVar],
            requireLiveOptIn: true,
            requireSnapshotOptIn: true,
            requireNetBirdCli: true,
            getEnvironmentVariable: name => name switch
            {
                LiveEnvFactAttribute.LiveSmokeOptInEnvVar => "1",
                LiveEnvFactAttribute.LiveSnapshotSmokeOptInEnvVar => "1",
                LiveEnvFactAttribute.Agent37ApiKeyEnvVar => "canary-key-present",
                _ => null
            },
            isNetBirdCliAvailable: () => true);
        Assert.Null(noSkipWhenAllSatisfied);
    }

    [Fact]
    public void ProviderDefaults_EnforceSafetyPricingAndSecretRedactionContracts()
    {
        const string canaryAgent37Key = "sk_live_canary_agent37_never_expose_987654";
        const string canaryNetBirdToken = "nbp_canary_netbird_never_expose_123456";
        const string canarySetupKey = "NB-SETUP-CANARY-NEVER-EXPOSE-ABCDEF";
        const string canaryBootstrapToken = "noe_boot_canary_never_expose_xyz123";

        // Platform disk, pricing, and lifecycle safety defaults (§10.2, §24.1)
        Assert.Equal(40, SandboxDefaults.DefaultDiskGb);
        Assert.Equal(0.08m, SandboxDefaults.DiskUsdPerGbMonth);
        Assert.Equal(0.08m, SandboxDefaults.SnapshotUsdPerGbMonth);
        Assert.True(SandboxDefaults.NativeAutoSleep);
        Assert.False(SandboxDefaults.NativeAutoWake);
        Assert.Null(SandboxDefaults.NativeAutoDeleteSeconds);

        // Agent 37 option defaults, idempotency key formatting, and provider construction
        var agent37Options = new Agent37ClientOptions
        {
            ApiKeyProvider = () => canaryAgent37Key
        };

        Assert.Equal(SandboxDefaults.DefaultApiBase, agent37Options.Provider.ApiBase);
        Assert.Equal(SandboxDefaults.DefaultGuestPort, agent37Options.Provider.GuestPort);
        Assert.True(agent37Options.Provider.NativeAutoSleep);
        Assert.False(agent37Options.Provider.NativeAutoWake);
        Assert.Null(agent37Options.Provider.NativeAutoDeleteSeconds);
        Assert.True(agent37Options.Validate().IsSuccess);

        string formattedKey = Agent37IdValidator.FormatCreateIdempotencyKey("smoke-intent-01");
        Assert.Equal("sbx-create-smoke-intent-01", formattedKey);
        Assert.DoesNotContain(':', formattedKey);
        Assert.True(Agent37IdValidator.IsValidIdempotencyKey(formattedKey));
        Assert.False(Agent37IdValidator.IsValidIdempotencyKey("sbx-create:forbidden-colon"));

        using var agent37Harness = Agent37LiveHarness.Create(agent37Options);
        Assert.Equal(Agent37SandboxProvider.ProviderName, agent37Harness.Provider.Name);
        Assert.True(agent37Harness.Provider.Capabilities.HasFlag(SandboxProviderCapabilities.Sleep));
        Assert.True(agent37Harness.Provider.Capabilities.HasFlag(SandboxProviderCapabilities.SnapshotFilesystem));
        Assert.True(agent37Harness.Provider.Capabilities.HasFlag(SandboxProviderCapabilities.IdempotentCreate));

        // NetBird option defaults, setup-key contract, and provider construction
        var netBirdOptions = new NetBirdOptions
        {
            AdminTokenProvider = _ => ValueTask.FromResult<string?>(canaryNetBirdToken)
        };

        Assert.Equal(new Uri(NetBirdOptions.DefaultManagementUrl), netBirdOptions.ManagementUrl);
        Assert.True(NetBirdApiClient.MinSetupKeyExpiresInSeconds >= 86400);
        Assert.Equal(86400, NetBirdApiClient.MinSetupKeyExpiresInSeconds);
        Assert.Equal("one-off", NetBirdApiClient.OneOffSetupKeyType);
        Assert.True(netBirdOptions.Client.UseNetstackMode);

        using var netBirdHarness = NetBirdLiveHarness.CreateOfflineForCapabilityCheck(netBirdOptions);
        Assert.Equal("netbird", netBirdHarness.Provider.Name);
        Assert.True(netBirdHarness.Provider.Capabilities.HasFlag(MeshCapabilities.BoundedSetupKeys));
        Assert.True(netBirdHarness.Provider.Capabilities.HasFlag(MeshCapabilities.PeerDelete));
        Assert.True(netBirdHarness.Provider.Capabilities.HasFlag(MeshCapabilities.UserspaceNetstack));

        // Secret redaction in ToString() diagnostics across options, enrollment, and bootstrap tokens
        var sandboxId = SandboxId.New();
        var enrollmentRequest = new EnrollmentRequest(sandboxId, SandboxGeneration: 1, TimeSpan.FromMinutes(30));
        var meshEnrollment = new MeshEnrollment(
            enrollmentRequest,
            new SecretId("netbird-setup-key:2531583362"),
            DateTimeOffset.UtcNow);
        var issuedEnrollment = new NetBirdIssuedEnrollment(
            meshEnrollment,
            SetupKeyId: "2531583362",
            PlaintextKey: canarySetupKey,
            ActiveRevokeDeadline: DateTimeOffset.UtcNow.AddMinutes(30),
            AutoGroups: []);
        var bootstrapIssuance = new BootstrapTokenIssuance(
            SandboxId: sandboxId,
            ExternalId: new SandboxExternalId("ab12cd34ef"),
            PeerId: PeerId.New(),
            Generation: JournalGeneration.New(),
            TokenHash: Sha256Digest.Compute(canaryBootstrapToken),
            RawToken: canaryBootstrapToken,
            IssuedAtUtc: DateTimeOffset.UtcNow,
            ExpiresAtUtc: DateTimeOffset.UtcNow.AddMinutes(15));

        Assert.False(
            (agent37Options.ToString() ?? string.Empty).Contains(canaryAgent37Key, StringComparison.Ordinal),
            "Agent37ClientOptions.ToString() must never expose API key material.");
        Assert.False(
            (netBirdOptions.ToString() ?? string.Empty).Contains(canaryNetBirdToken, StringComparison.Ordinal),
            "NetBirdOptions.ToString() must never expose API token material.");
        Assert.False(
            meshEnrollment.ToString().Contains(canarySetupKey, StringComparison.Ordinal),
            "MeshEnrollment.ToString() must never expose plaintext setup key material.");
        Assert.False(
            issuedEnrollment.ToString().Contains(canarySetupKey, StringComparison.Ordinal),
            "NetBirdIssuedEnrollment.ToString() must redact plaintext setup key material.");
        Assert.False(
            bootstrapIssuance.ToString().Contains(canaryBootstrapToken, StringComparison.Ordinal),
            "BootstrapTokenIssuance.ToString() must redact raw bootstrap token material.");
    }

    // -------------------------------------------------------------------------
    // Live Agent 37 cloud smoke tests (AGENT37_API_KEY + NOE_RUN_LIVE_SMOKE=1)
    // -------------------------------------------------------------------------

    [LiveEnvFact(LiveEnvFactAttribute.Agent37ApiKeyEnvVar)]
    public async Task Agent37_ListSandboxes_AndValidateHealth_Succeeds()
    {
        using var timeoutCts = new CancellationTokenSource(LiveOperationTimeout);
        using var harness = Agent37LiveHarness.FromEnvironment();

        IReadOnlyList<Agent37Instance> instances = await harness.ManagementClient
            .ListInstancesAsync(timeoutCts.Token)
            .ConfigureAwait(false);

        Assert.NotNull(instances);
        foreach (Agent37Instance instance in instances)
        {
            Assert.True(Agent37IdValidator.IsValidInstanceId(instance.Id));
            Assert.False(string.IsNullOrWhiteSpace(instance.Status));
            Assert.False(string.IsNullOrWhiteSpace(instance.Region));
        }

        IReadOnlyList<SandboxInfo> projected = await harness.Provider
            .ListByMetadataAsync(new Dictionary<string, string>(StringComparer.Ordinal), timeoutCts.Token)
            .ConfigureAwait(false);

        Assert.NotNull(projected);
        Assert.Equal(instances.Count, projected.Count);
    }

    [LiveEnvFact(LiveEnvFactAttribute.Agent37ApiKeyEnvVar)]
    public async Task Agent37_Create_Wake_Sleep_Delete_Lifecycle_Succeeds()
    {
        using var timeoutCts = new CancellationTokenSource(LiveOperationTimeout);
        using var harness = Agent37LiveHarness.FromEnvironment();

        var sandboxId = SandboxId.New();
        string intentId = Guid.NewGuid().ToString("N");
        string idempotencyKey = Agent37IdValidator.FormatCreateIdempotencyKey(intentId);
        Assert.DoesNotContain(':', idempotencyKey);
        Assert.True(Agent37IdValidator.IsValidIdempotencyKey(idempotencyKey));

        string bootstrapTokenPlaceholder = $"noe_smoke_boot_{Guid.NewGuid():N}";
        string region = GetAgent37Region();
        SandboxShape shape = SandboxShape.Small4x16;

        var createRequest = new SandboxCreateRequest(
            SandboxId: sandboxId,
            PoolName: "default",
            RuntimeType: SandboxPoolType.Default,
            Region: region,
            Shape: shape,
            DiskGb: SandboxDefaults.DefaultDiskGb,
            FromSnapshotId: null,
            AutoSleep: true,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: SandboxDefaults.DefaultGuestPort,
            BootstrapEnrollmentToken: bootstrapTokenPlaceholder,
            Metadata: new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["noe_smoke_test"] = "true",
                ["noe_smoke_suite"] = "T12",
                [Agent37MetadataKeys.IntentId] = intentId,
                [Agent37MetadataKeys.Name] = $"noe-smoke-{intentId[..12]}"
            });

        SandboxExternalId? createdExternalId = null;
        Exception? testFailure = null;

        try
        {
            SandboxCreateOutcome created = await harness.Provider
                .CreateAsync(createRequest, idempotencyKey, timeoutCts.Token)
                .ConfigureAwait(false);

            createdExternalId = created.Sandbox.ExternalId;
            Assert.False(created.Replayed);
            Assert.True(Agent37IdValidator.IsValidInstanceId(createdExternalId.Value.Value));
            Assert.False(created.Sandbox.AutoWake);
            Assert.Null(created.Sandbox.AutoDeleteSeconds);
            Assert.Equal(SandboxDefaults.DefaultDiskGb, created.Sandbox.DiskGb);

            // Wait for instance to finish provisioning and reach Running
            SandboxInfo running = await WaitForInstanceStateAsync(
                harness.Provider,
                createdExternalId.Value,
                SandboxState.Running,
                timeoutCts.Token).ConfigureAwait(false);
            Assert.Equal(SandboxState.Running, running.State);

            // Unset NOE_BOOTSTRAP_TOKEN via PATCH {"env":{"NOE_BOOTSTRAP_TOKEN":null}}
            Agent37Instance patched = await harness.Provider
                .UnsetBootstrapEnvAsync(createdExternalId.Value, timeoutCts.Token)
                .ConfigureAwait(false);
            Assert.Equal(createdExternalId.Value.Value, patched.Id);
            Assert.False(patched.AutoWake);
            Assert.Null(patched.AutoDeleteSeconds);

            // Sleep instance (tolerate 502 memory_not_saved which still leaves instance sleeping)
            try
            {
                await harness.Provider
                    .SleepAsync(createdExternalId.Value, timeoutCts.Token)
                    .ConfigureAwait(false);
            }
            catch (Agent37ApiException ex) when (ex.InstanceLeftSleepingWithoutMemory)
            {
                // Agent 37 leaves the instance sleeping without memory snapshot; wake still applies.
            }

            SandboxInfo sleeping = await WaitForInstanceStateAsync(
                harness.Provider,
                createdExternalId.Value,
                SandboxState.Sleeping,
                timeoutCts.Token).ConfigureAwait(false);
            Assert.Equal(SandboxState.Sleeping, sleeping.State);

            // Explicitly wake instance and verify Running
            WakeOutcome wake = await harness.Provider
                .StartAsync(createdExternalId.Value, timeoutCts.Token)
                .ConfigureAwait(false);
            Assert.Equal(createdExternalId.Value, wake.ExternalId);

            if (wake.CurrentState != SandboxState.Running)
            {
                SandboxInfo woke = await WaitForInstanceStateAsync(
                    harness.Provider,
                    createdExternalId.Value,
                    SandboxState.Running,
                    timeoutCts.Token).ConfigureAwait(false);
                Assert.Equal(SandboxState.Running, woke.State);
            }
        }
        catch (Exception ex)
        {
            testFailure = ex;
            throw;
        }
        finally
        {
            if (createdExternalId is { } externalId)
            {
                await CleanupInstanceSafelyAsync(
                    harness.Provider,
                    sandboxId,
                    externalId,
                    suppressFailure: testFailure is not null).ConfigureAwait(false);
            }
        }
    }

    [LiveEnvFact(LiveEnvFactAttribute.Agent37ApiKeyEnvVar, RequireSnapshotOptIn = true)]
    public async Task Agent37_BuilderSnapshot_Hygiene_UsesFilesystemMode()
    {
        using var timeoutCts = new CancellationTokenSource(LiveOperationTimeout);
        using var harness = Agent37LiveHarness.FromEnvironment();

        string runSuffix = Guid.NewGuid().ToString("N")[..12];
        string region = GetAgent37Region();
        var builderSandboxId = SandboxId.New();
        string snapshotName = Agent37IdValidator.ValidateResourceId($"noe-smoke-snap-{runSuffix}");

        var stamp = new SnapshotStamp(
            TemplateDigest: Sha256Digest.Compute($"noe-smoke-template-{runSuffix}"),
            SetupScriptDigest: Sha256Digest.Compute("noe-smoke-setup-v1"),
            NoeVersion: "0.1.0-smoke",
            CliVersions: new Dictionary<string, string>(StringComparer.Ordinal) { ["noe"] = "0.1.0-smoke" },
            Region: region,
            RuntimeType: SandboxPoolType.Default,
            DiskGb: SandboxDefaults.DefaultDiskGb,
            Architecture: SnapshotPipelineOptions.DefaultArchitecture);

        var buildRequest = new SnapshotBuildRequest(
            PoolName: "default",
            Stamp: stamp,
            Mode: SnapshotMode.Filesystem,
            VerifyTwoChildHygiene: false);

        var builderEnv = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            [BuilderCredentialGuard.BuilderModeEnvKey] = BuilderCredentialGuard.BuilderModeEnabledValue,
            [BuilderCredentialGuard.RoleEnvKey] = SnapshotPipelineOptions.DefaultBuilderRole
        };

        NoeResult<bool> guardResult = BuilderCredentialGuard.ValidateBuildRequest(buildRequest, builderEnv);
        Assert.True(guardResult.IsSuccess, guardResult.IsSuccess ? string.Empty : guardResult.Error.Message);

        NoeResult<IReadOnlyDictionary<string, string>> metadataResult =
            BuilderCredentialGuard.BuildSanitizedBuilderMetadata(
                buildRequest,
                stamp.ComputeDigest(),
                defaultBuilderEnvironment: null,
                perBuildEnvironment: builderEnv,
                baseTemplateRef: harness.Options.DefaultTemplate);
        Assert.True(metadataResult.IsSuccess, metadataResult.IsSuccess ? string.Empty : metadataResult.Error.Message);

        var metadata = new Dictionary<string, string>(metadataResult.Value, StringComparer.Ordinal)
        {
            ["noe_smoke_test"] = "true",
            ["noe_smoke_suite"] = "T12",
            [Agent37MetadataKeys.SandboxId] = builderSandboxId.Value
        };

        var wireEnv = new Dictionary<string, string?>(StringComparer.Ordinal)
        {
            [BuilderCredentialGuard.BuilderModeEnvKey] = BuilderCredentialGuard.BuilderModeEnabledValue,
            [BuilderCredentialGuard.RoleEnvKey] = SnapshotPipelineOptions.DefaultBuilderRole
        };

        string idempotencyKey = Agent37IdValidator.FormatCreateIdempotencyKey($"builder-{runSuffix}");
        var wireCreate = new Agent37CreateInstanceRequest(
            Template: harness.Options.DefaultTemplate,
            Type: "default",
            Region: region,
            Resources: new Agent37Resources(
                SandboxShape.Small4x16.VCpus,
                SandboxShape.Small4x16.MemoryGb,
                SandboxDefaults.DefaultDiskGb),
            Name: $"noe-smoke-builder-{runSuffix}",
            Metadata: metadata,
            Env: wireEnv,
            AutoSleep: true,
            IdleTimeoutSeconds: SandboxDefaults.NativeIdleTimeoutSeconds,
            AutoWake: false,
            AutoDeleteSeconds: null,
            Network: harness.Options.DefaultNetwork);

        SandboxExternalId? builderExternalId = null;
        bool snapshotCreated = false;
        Exception? testFailure = null;

        try
        {
            Agent37CreateInstanceResponse created = await harness.ManagementClient
                .CreateInstanceAsync(wireCreate, idempotencyKey, timeoutCts.Token)
                .ConfigureAwait(false);

            builderExternalId = new SandboxExternalId(created.Instance.Id);
            Assert.False(created.Instance.AutoWake);
            Assert.Null(created.Instance.AutoDeleteSeconds);

            SandboxInfo running = await WaitForInstanceStateAsync(
                harness.Provider,
                builderExternalId.Value,
                SandboxState.Running,
                timeoutCts.Token).ConfigureAwait(false);
            Assert.Equal(SandboxState.Running, running.State);

            SnapshotOutcome snapshot = await harness.Provider
                .SnapshotAsync(
                    builderExternalId.Value,
                    snapshotName,
                    description: $"T12 live smoke credential-free filesystem snapshot ({runSuffix})",
                    SnapshotMode.Filesystem,
                    timeoutCts.Token)
                .ConfigureAwait(false);
            snapshotCreated = true;

            Assert.Equal(SnapshotMode.Filesystem, snapshot.Mode);
            Assert.False(string.IsNullOrWhiteSpace(snapshot.SnapshotId.Value));
            Assert.True(snapshot.StoredBytes >= 0);
            Assert.True(snapshot.StoredBytes < SnapshotSizeBudgetEvaluator.DefaultHardCapBytes);

            Agent37Template? template = await harness.ManagementClient
                .GetTemplateAsync(snapshotName, timeoutCts.Token)
                .ConfigureAwait(false);
            if (template is not null)
            {
                Assert.False(template.Public);
                if (!string.IsNullOrWhiteSpace(template.Mode))
                    Assert.Equal("filesystem", template.Mode, ignoreCase: true);
            }
        }
        catch (Exception ex)
        {
            testFailure = ex;
            throw;
        }
        finally
        {
            var cleanupErrors = new List<Exception>();

            if (builderExternalId is { } externalId)
            {
                try
                {
                    await DeleteInstanceWithRetryAsync(harness.Provider, builderSandboxId, externalId)
                        .ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    cleanupErrors.Add(ex);
                }
            }

            if (snapshotCreated)
            {
                try
                {
                    await DeleteTemplateWithRetryAsync(harness, snapshotName).ConfigureAwait(false);
                }
                catch (Exception ex)
                {
                    cleanupErrors.Add(ex);
                }
            }

            if (cleanupErrors.Count > 0 && testFailure is null)
            {
                throw new AggregateException(
                    "Live Agent 37 builder/snapshot smoke test succeeded, but resource cleanup failed.",
                    cleanupErrors);
            }
        }
    }

    // -------------------------------------------------------------------------
    // Live NetBird cloud smoke tests (NETBIRD_API_TOKEN + NOE_RUN_LIVE_SMOKE=1)
    // -------------------------------------------------------------------------

    [LiveEnvFact(LiveEnvFactAttribute.NetBirdApiTokenEnvVar)]
    public async Task NetBird_ListPeers_Succeeds()
    {
        using var timeoutCts = new CancellationTokenSource(LiveOperationTimeout);
        await using var harness = await NetBirdLiveHarness.FromEnvironmentWithQueueAsync(timeoutCts.Token);

        IReadOnlyList<MeshPeer> peers = await harness.Provider
            .ListPeersAsync(timeoutCts.Token)
            .ConfigureAwait(false);

        Assert.NotNull(peers);
        foreach (MeshPeer peer in peers)
        {
            Assert.False(string.IsNullOrWhiteSpace(peer.Identity.ExternalPeerId));
            Assert.False(string.IsNullOrWhiteSpace(peer.Identity.MeshAddress));
        }
    }

    [LiveEnvFact(LiveEnvFactAttribute.NetBirdApiTokenEnvVar)]
    public async Task NetBird_CreateAndImmediatelyRevokeOneOffSetupKey_Succeeds()
    {
        using var timeoutCts = new CancellationTokenSource(LiveOperationTimeout);
        await using var harness = await NetBirdLiveHarness.FromEnvironmentWithQueueAsync(timeoutCts.Token);

        var enrollmentRequest = new EnrollmentRequest(
            SandboxId: SandboxId.New(),
            SandboxGeneration: 1,
            ExpiresIn: TimeSpan.FromMinutes(15),
            UsageLimit: 1,
            Ephemeral: false);

        NetBirdIssuedEnrollment? issued = null;
        NetBirdSetupKeyRevocationResult? revocation = null;
        Exception? testFailure = null;

        try
        {
            issued = await harness.Provider
                .CreateEnrollmentDetailedAsync(enrollmentRequest, timeoutCts.Token)
                .ConfigureAwait(false);

            Assert.False(string.IsNullOrWhiteSpace(issued.SetupKeyId));
            Assert.False(
                string.IsNullOrWhiteSpace(issued.PlaintextKey),
                "Expected NetBird to return a non-empty setup key.");
            Assert.Equal(1, issued.Enrollment.Request.UsageLimit);
            Assert.False(issued.Enrollment.Request.Ephemeral);
            Assert.StartsWith("netbird-setup-key:", issued.Enrollment.SetupKeyRef.Value, StringComparison.Ordinal);
            Assert.False(
                issued.ToString().Contains(issued.PlaintextKey, StringComparison.Ordinal),
                "NetBirdIssuedEnrollment.ToString() must never expose plaintext setup key material.");
        }
        catch (Exception ex)
        {
            testFailure = ex;
            throw;
        }
        finally
        {
            if (issued is not null)
            {
                try
                {
                    revocation = await RevokeSetupKeyWithRetryAsync(
                        harness.Provider,
                        issued.SetupKeyId,
                        issued.AutoGroups).ConfigureAwait(false);
                }
                catch when (testFailure is not null)
                {
                    // Preserve primary test failure while still having attempted bounded retries.
                }
            }
        }

        Assert.NotNull(revocation);
        Assert.Equal(issued.SetupKeyId, revocation.SetupKeyId);
        Assert.True(revocation.Revoked);
    }

    // -------------------------------------------------------------------------
    // Helpers (bounded polling, guaranteed cleanup with retries, harness wiring)
    // -------------------------------------------------------------------------

    private static string GetAgent37Region()
    {
        string? region = Environment.GetEnvironmentVariable(LiveEnvFactAttribute.Agent37RegionEnvVar);
        return string.IsNullOrWhiteSpace(region) ? DefaultAgent37Region : region.Trim();
    }

    private static async Task<SandboxInfo> WaitForInstanceStateAsync(
        Agent37SandboxProvider provider,
        SandboxExternalId externalId,
        SandboxState targetState,
        CancellationToken ct)
    {
        SandboxState? lastState = null;

        try
        {
            while (true)
            {
                ct.ThrowIfCancellationRequested();

                SandboxInfo? info = await provider.GetAsync(externalId, ct).ConfigureAwait(false);
                if (info is null)
                {
                    throw new InvalidOperationException(
                        $"Agent 37 instance '{externalId.Value}' disappeared while waiting for state '{targetState}'.");
                }

                lastState = info.State;
                if (info.State == targetState)
                    return info;

                if (targetState != SandboxState.Deleted &&
                    info.State is SandboxState.Failed or SandboxState.Deleted or SandboxState.Deleting)
                {
                    throw new InvalidOperationException(
                        $"Agent 37 instance '{externalId.Value}' entered terminal state '{info.State}' while waiting for '{targetState}'.");
                }

                await Task.Delay(StatePollInterval, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException ex) when (ct.IsCancellationRequested)
        {
            throw new TimeoutException(
                $"Timed out waiting for Agent 37 instance '{externalId.Value}' to reach state '{targetState}' (last observed state: {lastState?.ToString() ?? "unknown"}).",
                ex);
        }
    }

    private static async Task CleanupInstanceSafelyAsync(
        Agent37SandboxProvider provider,
        SandboxId sandboxId,
        SandboxExternalId externalId,
        bool suppressFailure)
    {
        try
        {
            await DeleteInstanceWithRetryAsync(provider, sandboxId, externalId).ConfigureAwait(false);
        }
        catch when (suppressFailure)
        {
            // Do not mask the primary test exception after exhausting cleanup retries.
        }
    }

    private static async Task DeleteInstanceWithRetryAsync(
        Agent37SandboxProvider provider,
        SandboxId sandboxId,
        SandboxExternalId externalId)
    {
        const int maxAttempts = 4;
        var receipt = new DeletionReceiptId($"smoke-cleanup-{sandboxId.Value}");
        using var totalCts = new CancellationTokenSource(CleanupTotalTimeout);
        Exception? lastError = null;

        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                using var attemptCts = CancellationTokenSource.CreateLinkedTokenSource(totalCts.Token);
                attemptCts.CancelAfter(CleanupPerAttemptTimeout);

                await provider.DeleteAsync(externalId, receipt, attemptCts.Token).ConfigureAwait(false);
                return;
            }
            catch (Agent37ApiException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
            {
                return;
            }
            catch (Exception ex) when (attempt < maxAttempts && !totalCts.IsCancellationRequested)
            {
                lastError = ex;
                await Task.Delay(TimeSpan.FromSeconds(attempt * 2), totalCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                lastError = ex;
                break;
            }
        }

        throw new InvalidOperationException(
            $"Failed to delete Agent 37 smoke test sandbox '{externalId.Value}' after {maxAttempts} attempts.",
            lastError);
    }

    private static async Task DeleteTemplateWithRetryAsync(Agent37LiveHarness harness, string templateName)
    {
        const int maxAttempts = 4;
        string validName = Agent37IdValidator.ValidateResourceId(templateName, nameof(templateName));
        using var totalCts = new CancellationTokenSource(CleanupTotalTimeout);
        Exception? lastError = null;

        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                using var attemptCts = CancellationTokenSource.CreateLinkedTokenSource(totalCts.Token);
                attemptCts.CancelAfter(CleanupPerAttemptTimeout);

                var uri = new Uri(
                    new Uri(harness.Options.Provider.ApiBase.TrimEnd('/') + "/", UriKind.Absolute),
                    $"templates/{validName}");
                using var request = new HttpRequestMessage(HttpMethod.Delete, uri);
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", harness.Options.RequireApiKey());

                using HttpResponseMessage response = await harness.ManagementHttpClient
                    .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, attemptCts.Token)
                    .ConfigureAwait(false);

                if (response.StatusCode is HttpStatusCode.OK or HttpStatusCode.Accepted or HttpStatusCode.NoContent or HttpStatusCode.NotFound)
                    return;

                throw await Agent37ErrorMapper
                    .CreateExceptionAsync(response, Agent37ErrorPlane.Management, attemptCts.Token)
                    .ConfigureAwait(false);
            }
            catch (Exception ex) when (attempt < maxAttempts && !totalCts.IsCancellationRequested)
            {
                lastError = ex;
                await Task.Delay(TimeSpan.FromSeconds(attempt * 2), totalCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                lastError = ex;
                break;
            }
        }

        throw new InvalidOperationException(
            string.Create(
                CultureInfo.InvariantCulture,
                $"Failed to delete Agent 37 smoke test snapshot template '{validName}' after {maxAttempts} attempts."),
            lastError);
    }

    private static async Task<NetBirdSetupKeyRevocationResult> RevokeSetupKeyWithRetryAsync(
        NetBirdMeshProvider provider,
        string setupKeyId,
        IReadOnlyList<string> autoGroups)
    {
        const int maxAttempts = 4;
        using var totalCts = new CancellationTokenSource(CleanupTotalTimeout);
        Exception? lastError = null;

        for (int attempt = 1; attempt <= maxAttempts; attempt++)
        {
            try
            {
                using var attemptCts = CancellationTokenSource.CreateLinkedTokenSource(totalCts.Token);
                attemptCts.CancelAfter(CleanupPerAttemptTimeout);

                return await provider
                    .RevokeEnrollmentAsync(setupKeyId, autoGroups, attemptCts.Token)
                    .ConfigureAwait(false);
            }
            catch (Exception ex) when (attempt < maxAttempts && !totalCts.IsCancellationRequested)
            {
                lastError = ex;
                await Task.Delay(TimeSpan.FromSeconds(attempt * 2), totalCts.Token).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                lastError = ex;
                break;
            }
        }

        throw new InvalidOperationException(
            $"Failed to revoke NetBird smoke test setup key '{setupKeyId}' after {maxAttempts} attempts.",
            lastError);
    }

    private sealed class Agent37LiveHarness : IDisposable
    {
        private readonly SocketsHttpHandler _managementHandler;
        private readonly SocketsHttpHandler _guestHandler;
        private readonly HttpClient _guestHttpClient;

        private Agent37LiveHarness(
            Agent37ClientOptions options,
            SocketsHttpHandler managementHandler,
            HttpClient managementHttpClient,
            SocketsHttpHandler guestHandler,
            HttpClient guestHttpClient)
        {
            Options = options;
            _managementHandler = managementHandler;
            ManagementHttpClient = managementHttpClient;
            _guestHandler = guestHandler;
            _guestHttpClient = guestHttpClient;
            ManagementClient = new Agent37ManagementClient(managementHttpClient, options);
            GuestClient = new Agent37GuestClient(guestHttpClient, options);
            Provider = new Agent37SandboxProvider(ManagementClient, GuestClient, options);
        }

        public Agent37ClientOptions Options { get; }
        public HttpClient ManagementHttpClient { get; }
        public Agent37ManagementClient ManagementClient { get; }
        public Agent37GuestClient GuestClient { get; }
        public Agent37SandboxProvider Provider { get; }

        public static Agent37LiveHarness FromEnvironment()
        {
            string? baseUrlOverride = Environment.GetEnvironmentVariable(LiveEnvFactAttribute.Agent37BaseUrlEnvVar);
            string? templateOverride = Environment.GetEnvironmentVariable(LiveEnvFactAttribute.Agent37TemplateEnvVar);

            var providerOptions = string.IsNullOrWhiteSpace(baseUrlOverride)
                ? new Agent37ProviderOptions()
                : new Agent37ProviderOptions(ApiBase: baseUrlOverride.Trim());

            var options = new Agent37ClientOptions
            {
                Provider = providerOptions,
                DefaultTemplate = string.IsNullOrWhiteSpace(templateOverride) ? null : templateOverride.Trim(),
                ApiKeyProvider = () => Environment.GetEnvironmentVariable(LiveEnvFactAttribute.Agent37ApiKeyEnvVar)?.Trim() ?? string.Empty
            };

            return Create(options);
        }

        public static Agent37LiveHarness Create(Agent37ClientOptions options)
        {
            SocketsHttpHandler managementHandler = Agent37ServiceCollectionExtensions.CreateNoRedirectSocketsHandler();
            var managementClient = new HttpClient(managementHandler, disposeHandler: false)
            {
                Timeout = TimeSpan.FromSeconds(60)
            };

            SocketsHttpHandler guestHandler = Agent37ServiceCollectionExtensions.CreateNoRedirectSocketsHandler();
            var guestClient = new HttpClient(guestHandler, disposeHandler: false)
            {
                Timeout = TimeSpan.FromSeconds(30)
            };

            return new Agent37LiveHarness(options, managementHandler, managementClient, guestHandler, guestClient);
        }

        public void Dispose()
        {
            ManagementHttpClient.Dispose();
            _managementHandler.Dispose();
            _guestHttpClient.Dispose();
            _guestHandler.Dispose();
        }
    }

    private sealed class NetBirdLiveHarness : IDisposable, IAsyncDisposable
    {
        private readonly SocketsHttpHandler _handler;
        private readonly HttpClient _httpClient;
        private readonly MainSqliteWriterActor? _writer;
        private readonly DeadlineScheduler? _scheduler;
        private readonly SqliteQueueEngine? _queue;
        private readonly string? _tempDataDir;

        private NetBirdLiveHarness(
            NetBirdOptions options,
            SocketsHttpHandler handler,
            HttpClient httpClient,
            INoeQueue? queue = null,
            MainSqliteWriterActor? writer = null,
            DeadlineScheduler? scheduler = null,
            SqliteQueueEngine? sqliteQueue = null,
            string? tempDataDir = null)
        {
            Options = options;
            _handler = handler;
            _httpClient = httpClient;
            _writer = writer;
            _scheduler = scheduler;
            _queue = sqliteQueue;
            _tempDataDir = tempDataDir;
            ApiClient = new NetBirdApiClient(httpClient, options);
            Provider = new NetBirdMeshProvider(ApiClient, new ProcessNetBirdCliRunner(options.Client), options, queue: queue);
        }

        public NetBirdOptions Options { get; }
        public NetBirdApiClient ApiClient { get; }
        public NetBirdMeshProvider Provider { get; }

        public static async Task<NetBirdLiveHarness> FromEnvironmentWithQueueAsync(CancellationToken ct = default)
        {
            return await CreateWithQueueAsync(BuildOptionsFromEnvironment(), ct).ConfigureAwait(false);
        }

        private static NetBirdOptions BuildOptionsFromEnvironment()
        {
            string? urlOverride = Environment.GetEnvironmentVariable(LiveEnvFactAttribute.NetBirdApiUrlEnvVar);
            string? rawAutoGroups = Environment.GetEnvironmentVariable(LiveEnvFactAttribute.NetBirdAutoGroupsEnvVar);

            IReadOnlyList<string> autoGroups = string.IsNullOrWhiteSpace(rawAutoGroups)
                ? []
                : rawAutoGroups.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);

            return new NetBirdOptions
            {
                ManagementUrl = string.IsNullOrWhiteSpace(urlOverride)
                    ? new Uri(NetBirdOptions.DefaultManagementUrl)
                    : new Uri(urlOverride.Trim(), UriKind.Absolute),
                AutoGroups = autoGroups,
                AdminTokenProvider = _ => ValueTask.FromResult(
                    Environment.GetEnvironmentVariable(LiveEnvFactAttribute.NetBirdApiTokenEnvVar)?.Trim())
            };
        }

        public static NetBirdLiveHarness CreateOfflineForCapabilityCheck(NetBirdOptions options)
        {
            string? tempDir = null;
            if (string.IsNullOrWhiteSpace(options.DataDirectory))
            {
                tempDir = Path.Combine(Path.GetTempPath(), $"noe-netbird-smoke-{Guid.NewGuid():N}");
                Directory.CreateDirectory(tempDir);
                options.DataDirectory = tempDir;
            }

            SocketsHttpHandler handler = NetBirdApiClient.CreatePrimaryHandler();
            var httpClient = new HttpClient(handler, disposeHandler: false)
            {
                Timeout = TimeSpan.FromSeconds(45)
            };

            return new NetBirdLiveHarness(options, handler, httpClient, tempDataDir: tempDir);
        }

        public static async Task<NetBirdLiveHarness> CreateWithQueueAsync(NetBirdOptions options, CancellationToken ct = default)
        {
            string tempDir = Path.Combine(Path.GetTempPath(), $"noe-netbird-smoke-{Guid.NewGuid():N}");
            Directory.CreateDirectory(tempDir);
            options.DataDirectory ??= tempDir;

            MainSqliteWriterActor? writer = null;
            DeadlineScheduler? scheduler = null;
            SqliteQueueEngine? queue = null;
            SocketsHttpHandler? handler = null;
            HttpClient? httpClient = null;
            try
            {
                var notifier = new CommitNotifier();
                var dbPath = Path.Combine(tempDir, "noe.db");
                writer = new MainSqliteWriterActor(dbPath, notifier);
                scheduler = new DeadlineScheduler(options.TimeProvider);
                queue = new SqliteQueueEngine(writer, notifier, scheduler, new QueueEngineOptions(), options.TimeProvider);
                await writer.RunWithBarrierAsync(
                    (connection, token) => QueueSchemaInitializer.InitializeAsync(connection, token),
                    ct).ConfigureAwait(false);

                handler = NetBirdApiClient.CreatePrimaryHandler();
                httpClient = new HttpClient(handler, disposeHandler: false)
                {
                    Timeout = TimeSpan.FromSeconds(45)
                };

                return new NetBirdLiveHarness(options, handler, httpClient, queue, writer, scheduler, queue, tempDir);
            }
            catch
            {
                httpClient?.Dispose();
                handler?.Dispose();
                queue?.Dispose();
                if (scheduler is not null)
                    await scheduler.DisposeAsync().ConfigureAwait(false);
                if (writer is not null)
                    await writer.DisposeAsync().ConfigureAwait(false);
                if (Directory.Exists(tempDir))
                {
                    try { Directory.Delete(tempDir, recursive: true); } catch (IOException) { }
                }
                throw;
            }
        }

        public void Dispose()
        {
            Provider.Dispose();
            _httpClient.Dispose();
            _handler.Dispose();
            _queue?.Dispose();
            if (_scheduler is not null)
                _scheduler.DisposeAsync().AsTask().GetAwaiter().GetResult();
            if (_writer is not null)
                _writer.DisposeAsync().AsTask().GetAwaiter().GetResult();
            if (_tempDataDir is not null && Directory.Exists(_tempDataDir))
            {
                try { Directory.Delete(_tempDataDir, recursive: true); } catch (IOException) { }
            }
        }

        public async ValueTask DisposeAsync()
        {
            Provider.Dispose();
            _httpClient.Dispose();
            _handler.Dispose();
            _queue?.Dispose();
            if (_scheduler is not null)
                await _scheduler.DisposeAsync().ConfigureAwait(false);
            if (_writer is not null)
                await _writer.DisposeAsync().ConfigureAwait(false);
            if (_tempDataDir is not null && Directory.Exists(_tempDataDir))
            {
                try { Directory.Delete(_tempDataDir, recursive: true); } catch (IOException) { }
            }
        }
    }
}
