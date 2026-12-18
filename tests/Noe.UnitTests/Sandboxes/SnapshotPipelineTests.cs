using System.Collections.Concurrent;
using System.Net;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Snapshots;

namespace Noe.UnitTests.Sandboxes;

public sealed class SnapshotPipelineTests
{
    private static readonly DateTimeOffset BaseUtc = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
    private static readonly string SampleBaseOciDigest = "sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d";
    private static readonly string SampleNoeBinaryDigest = Sha256Digest.Compute("noe-linux-x64-r2r-v1.0.0").Value;
    private static readonly string SampleDockerfile = "FROM debian:trixie-slim@sha256:ab3b3c8c5159eebfca4376430132d53c4d425f869c765ecbe47177a030da575d\nRUN echo ok\n";
    private static readonly string SampleEntrypoint = "#!/usr/bin/env bash\nset -euo pipefail\nexec /opt/noe/bin/noe \"$@\"\n";

    private const string FullyPinnedLockJson = """
        {
          "manifestVersion": 1,
          "targetPlatform": { "os": "linux", "arch": "amd64", "libc": "gnu" },
          "agent37Limits": {
            "imageCapBytesDecimal": 15000000000,
            "ciWarningBytesDecimal": 12000000000
          },
          "toolchains": {
            "node": {
              "version": "24.24.0",
              "sha256": "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17"
            },
            "go": {
              "version": "1.27.5",
              "sha256": "174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91"
            }
          },
          "vendorClis": {
            "codex": {
              "version": "0.179.0",
              "sha256": "d30846a4ec4cf6176887936b204af7cf2125c06869958194856a4cc5d08e4810"
            }
          }
        }
        """;

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
                return dir.FullName;
            dir = dir.Parent;
        }

        throw new InvalidOperationException("Could not locate Noe repository root containing Noe.slnx.");
    }

    private static SnapshotStamp BuildValidStamp(
        SandboxPoolType runtimeType = SandboxPoolType.Default,
        string region = "us",
        int diskGb = SandboxDefaults.DefaultDiskGb,
        string? lockJson = null,
        string? dockerfile = null,
        string? entrypoint = null,
        string migrationVersion = "2026.12.01",
        string noeVersion = "1.0.0",
        string? noeBinaryDigest = null,
        IReadOnlyDictionary<string, string>? extraSettings = null)
    {
        SnapshotStampBuilder builder = new SnapshotStampBuilder()
            .WithRuntimeType(runtimeType)
            .WithRegion(region)
            .WithArchitecture("linux/amd64")
            .WithDiskGb(diskGb)
            .WithBaseOciImageDigest(SampleBaseOciDigest)
            .WithToolchainLockJson(lockJson ?? FullyPinnedLockJson)
            .WithDockerfileContent(dockerfile ?? SampleDockerfile)
            .WithEntrypointContent(entrypoint ?? SampleEntrypoint)
            .WithMigrationScriptVersion(migrationVersion)
            .WithNoeVersion(noeVersion)
            .WithNoeBinaryDigest(noeBinaryDigest ?? SampleNoeBinaryDigest)
            .WithStrictPinning(true);

        if (extraSettings is not null)
        {
            foreach ((string key, string value) in extraSettings)
                builder.WithTemplateSetting(key, value);
        }

        NoeResult<SnapshotStampBuildResult> result = builder.Build();
        Assert.True(result.IsSuccess, result.Error?.Message);
        return result.Value.Stamp;
    }

    private static ChildHygieneProbeResult CleanProbe(
        SandboxExternalId externalId,
        string suffix,
        IReadOnlyList<string>? extraPaths = null,
        IReadOnlyDictionary<string, string>? observedEnv = null,
        string? overrideMachineId = null,
        string? overridePeerId = null,
        string? overrideSshKey = null,
        string? overrideNetBirdId = null,
        bool hasPreExistingNetBird = false,
        bool homeCleanlyInitialized = true,
        bool independentStorage = true,
        IReadOnlyList<string>? presentToolchains = null)
    {
        return new ChildHygieneProbeResult(
            ChildExternalId: externalId,
            MachineId: overrideMachineId ?? $"machine-id-{suffix}",
            NoePeerId: overridePeerId ?? $"noe-peer-{suffix}",
            NetBirdIdentity: overrideNetBirdId,
            SshHostKeyFingerprint: overrideSshKey ?? $"SHA256:ssh-host-key-{suffix}",
            DiscoveredPaths: extraPaths ?? ["/home/node/.noe/cache/nuget", "/opt/noe/defaults/bashrc"],
            ObservedEnvironment: observedEnv ?? new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["DOTNET_ROOT"] = "/opt/dotnet",
                ["GOROOT"] = "/opt/go",
                ["PLAYWRIGHT_BROWSERS_PATH"] = "/home/node/.noe/cache/ms-playwright"
            },
            PresentToolchains: presentToolchains ?? SnapshotHygieneOptions.DefaultRequiredToolchains,
            HomeCleanlyInitialized: homeCleanlyInitialized,
            IndependentStorageVerified: independentStorage,
            StorageMountIdentifier: $"vol-{suffix}",
            HasPreExistingNetBirdIdentity: hasPreExistingNetBird);
    }

    // -------------------------------------------------------------------------
    // 1. SnapshotStampBuilder determinism, validation & toolchain.lock.json
    // -------------------------------------------------------------------------

    [Fact]
    public void SnapshotStampBuilder_IsDeterministic_AndOneByteLockChangeChangesStamp()
    {
        SnapshotStamp stampA = BuildValidStamp(lockJson: FullyPinnedLockJson);
        SnapshotStamp stampB = BuildValidStamp(lockJson: FullyPinnedLockJson);

        Assert.Equal(stampA.ComputeDigest(), stampB.ComputeDigest());

        // Change a single byte in toolchain.lock.json (bump node patch 24.24.0 -> 24.24.1)
        string bumpedLock = FullyPinnedLockJson.Replace("24.24.0", "24.24.1", StringComparison.Ordinal);
        SnapshotStamp stampBumped = BuildValidStamp(lockJson: bumpedLock);

        Assert.NotEqual(stampA.ComputeDigest(), stampBumped.ComputeDigest());

        // Changing any other expanded dimension also changes the stamp digest
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(dockerfile: SampleDockerfile + "\n").ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(entrypoint: SampleEntrypoint + " ").ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(migrationVersion: "2026.12.02").ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(noeVersion: "1.0.1").ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(noeBinaryDigest: Sha256Digest.Compute("noe-v2").Value).ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(runtimeType: SandboxPoolType.Vm).ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(runtimeType: SandboxPoolType.Performance).ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(region: "eu").ComputeDigest());
        Assert.NotEqual(stampA.ComputeDigest(), BuildValidStamp(diskGb: 60).ComputeDigest());
    }

    [Fact]
    public void SnapshotStampBuilder_RejectsEmptyOrInvalidDigests()
    {
        var missingOci = new SnapshotStampBuilder()
            .WithBaseOciImageDigest("")
            .WithToolchainLockJson(FullyPinnedLockJson)
            .WithDockerfileContent(SampleDockerfile)
            .WithEntrypointContent(SampleEntrypoint)
            .WithMigrationScriptVersion("v1")
            .WithNoeVersion("1.0.0")
            .WithNoeBinaryDigest(SampleNoeBinaryDigest)
            .Build();
        Assert.False(missingOci.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, missingOci.Error.Code);

        var missingEntrypoint = new SnapshotStampBuilder()
            .WithBaseOciImageDigest(SampleBaseOciDigest)
            .WithToolchainLockJson(FullyPinnedLockJson)
            .WithDockerfileContent(SampleDockerfile)
            .WithEntrypointDigest("")
            .WithMigrationScriptVersion("v1")
            .WithNoeVersion("1.0.0")
            .WithNoeBinaryDigest(SampleNoeBinaryDigest)
            .Build();
        Assert.False(missingEntrypoint.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, missingEntrypoint.Error.Code);

        var missingNoeBinary = new SnapshotStampBuilder()
            .WithBaseOciImageDigest(SampleBaseOciDigest)
            .WithToolchainLockJson(FullyPinnedLockJson)
            .WithDockerfileContent(SampleDockerfile)
            .WithEntrypointContent(SampleEntrypoint)
            .WithMigrationScriptVersion("v1")
            .WithNoeVersion("1.0.0")
            .WithNoeBinaryDigest("not-a-valid-sha256")
            .Build();
        Assert.False(missingNoeBinary.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, missingNoeBinary.Error.Code);
    }

    [Fact]
    public void SnapshotStampBuilder_ParsesRealToolchainLockJson_DetectsToPinInCiInStrictAndDevModes()
    {
        string lockPath = Path.Combine(FindRepoRoot(), "docker", "manifest", "toolchain.lock.json");
        Assert.True(File.Exists(lockPath), $"Expected real lockfile at {lockPath}");

        // Strict production mode MUST reject remaining TO_PIN_IN_CI placeholders
        NoeResult<SnapshotStampBuildResult> strictResult = new SnapshotStampBuilder()
            .WithRuntimeType(SandboxPoolType.Default)
            .WithRegion("us")
            .WithDiskGb(SandboxDefaults.DefaultDiskGb)
            .WithBaseOciImageDigest(SampleBaseOciDigest)
            .WithToolchainLockFile(lockPath)
            .WithDockerfileContent(SampleDockerfile)
            .WithEntrypointContent(SampleEntrypoint)
            .WithMigrationScriptVersion("2026.12.01")
            .WithNoeVersion("1.0.0")
            .WithNoeBinaryDigest(SampleNoeBinaryDigest)
            .WithStrictPinning(true)
            .Build();

        Assert.False(strictResult.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, strictResult.Error.Code);
        Assert.Contains(ToolchainLockInspector.PlaceholderToken, strictResult.Error.Message, StringComparison.Ordinal);
        Assert.Contains("toolchains.dotnet-sdk", strictResult.Error.Message, StringComparison.Ordinal);

        // Dev mode MUST succeed while surfacing warnings for all unpinned entries
        NoeResult<SnapshotStampBuildResult> devResult = new SnapshotStampBuilder()
            .WithRuntimeType(SandboxPoolType.Default)
            .WithRegion("us")
            .WithDiskGb(SandboxDefaults.DefaultDiskGb)
            .WithBaseOciImageDigest(SampleBaseOciDigest)
            .WithToolchainLockFile(lockPath)
            .WithDockerfileContent(SampleDockerfile)
            .WithEntrypointContent(SampleEntrypoint)
            .WithMigrationScriptVersion("2026.12.01")
            .WithNoeVersion("1.0.0")
            .WithNoeBinaryDigest(SampleNoeBinaryDigest)
            .WithStrictPinning(false)
            .Build();

        Assert.True(devResult.IsSuccess, devResult.Error?.Message);
        Assert.True(devResult.Value.HasWarnings);
        Assert.NotEmpty(devResult.Value.UnpinnedEntries);
        Assert.Contains(devResult.Value.UnpinnedEntries, e => e.ArtifactPath == "toolchains.dotnet-sdk");
        Assert.Contains(devResult.Value.UnpinnedEntries, e => e.ArtifactPath == "vendorClis.claude-code");
        Assert.Contains(devResult.Value.UnpinnedEntries, e => e.ArtifactPath == "vmExtras.docker-static");
        Assert.Equal("linux/amd64", devResult.Value.Stamp.Architecture);
        Assert.Equal("24.24.0", devResult.Value.Stamp.CliVersions["node"]);
        Assert.Equal("11.0.100", devResult.Value.Stamp.CliVersions["dotnet-sdk"]);
    }

    // -------------------------------------------------------------------------
    // 2. Credential-free builder mode, mandatory filesystem mode & cleanup
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("NB_SETUP_KEY", "nb-setup-secret")]
    [InlineData("AGENT37_API_KEY", "a37_secret")]
    [InlineData("NOE_BOOTSTRAP_TOKEN", "boot-secret")]
    [InlineData("OPENAI_API_KEY", "sk-openai-secret")]
    [InlineData("ANTHROPIC_API_KEY", "sk-ant-secret")]
    [InlineData("DEEPSEEK_API_KEY", "sk-ds-secret")]
    [InlineData("NOE_VAULT_KEY", "vault-secret")]
    [InlineData("GITHUB_TOKEN", "ghp_secret")]
    public async Task BuildGoldenSnapshot_RefusesForbiddenEnvVars_InTemplateSettingsAndBuildOptions(
        string forbiddenKey,
        string secretValue)
    {
        var provider = new FakeSandboxProvider();
        var pipeline = CreatePipeline(provider);

        // Case A: passed via SnapshotBuildRequest.Stamp.TemplateSettings
        SnapshotStamp baseStamp = BuildValidStamp();
        var poisonedSettings = new Dictionary<string, string>(baseStamp.TemplateSettings!, StringComparer.Ordinal)
        {
            [forbiddenKey] = secretValue
        };
        var poisonedRequest = new SnapshotBuildRequest("default", baseStamp with { TemplateSettings = poisonedSettings });

        NoeResult<SnapshotOutcome> resultFromSettings = await pipeline.BuildGoldenSnapshotAsync(poisonedRequest, CancellationToken.None);
        Assert.False(resultFromSettings.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, resultFromSettings.Error.Code);
        Assert.Empty(provider.CreateRequests);

        // Case B: passed via SnapshotBuildOptions.BuilderEnvironment
        var cleanRequest = new SnapshotBuildRequest("default", baseStamp);
        var poisonedOptions = new SnapshotBuildOptions(
            BuilderEnvironment: new Dictionary<string, string>(StringComparer.Ordinal)
            {
                [forbiddenKey] = secretValue
            });

        NoeResult<SnapshotOutcome> resultFromOptions = await pipeline.BuildGoldenSnapshotAsync(
            cleanRequest,
            poisonedOptions,
            CancellationToken.None);
        Assert.False(resultFromOptions.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, resultFromOptions.Error.Code);
        Assert.Empty(provider.CreateRequests);
    }

    [Fact]
    public async Task BuildGoldenSnapshot_EnforcesBuilderModeFilesystemSnapshot_AndCleansUpOnFailure()
    {
        var provider = new FakeSandboxProvider { NextSnapshotSizeBytes = 4_500_000_000L };
        var pipeline = CreatePipeline(provider);
        SnapshotStamp stamp = BuildValidStamp(diskGb: 40);

        // Refuses SnapshotMode.Full immediately without provisioning a builder
        NoeResult<SnapshotOutcome> fullModeResult = await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp, Mode: SnapshotMode.Full),
            CancellationToken.None);
        Assert.False(fullModeResult.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, fullModeResult.Error.Code);
        Assert.Empty(provider.CreateRequests);

        // Valid filesystem build sets NOE_BUILDER_MODE=1, auto_wake=false, auto_delete_seconds=null, explicit disk_gb, zero tokens
        NoeResult<SnapshotOutcome> okResult = await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp, Mode: SnapshotMode.Filesystem, VerifyTwoChildHygiene: true),
            CancellationToken.None);

        Assert.True(okResult.IsSuccess, okResult.Error?.Message);
        Assert.Equal(SnapshotMode.Filesystem, okResult.Value.Mode);
        Assert.True(okResult.Value.CredentialFreeVerified);

        // First CreateRequest is the builder sandbox; next two are child A and child B for hygiene
        Assert.Equal(3, provider.CreateRequests.Count);
        SandboxCreateRequest builderReq = provider.CreateRequests[0];
        Assert.Equal(40, builderReq.DiskGb);
        Assert.False(builderReq.AutoWake);
        Assert.Null(builderReq.AutoDeleteSeconds);
        Assert.Null(builderReq.BootstrapEnrollmentToken);
        Assert.NotNull(builderReq.Metadata);
        Assert.Equal("1", builderReq.Metadata![BuilderCredentialGuard.BuilderModeEnvKey]);
        Assert.Equal("builder", builderReq.Metadata[BuilderCredentialGuard.RoleEnvKey]);
        Assert.Equal("disabled", builderReq.Metadata[BuilderCredentialGuard.MeshEnrollmentMetaKey]);

        // SnapshotAsync called strictly with SnapshotMode.Filesystem
        Assert.Single(provider.SnapshotCalls);
        Assert.Equal(SnapshotMode.Filesystem, provider.SnapshotCalls[0].Mode);

        // SyncFilesystem called on builder before snapshot
        Assert.Contains(provider.RecoveryCalls, c => c.Action == FixedRecoveryAction.SyncFilesystem);

        // Builder + both hygiene children were all deleted with non-empty receipts
        Assert.Equal(3, provider.DeletedCalls.Count);
        Assert.All(provider.DeletedCalls, d => Assert.False(string.IsNullOrWhiteSpace(d.Receipt.Value)));

        // Failure case: SnapshotAsync throws -> builder sandbox MUST still be cleaned up in finally with verified ephemeral receipt
        var failingProvider = new FakeSandboxProvider { ThrowOnSnapshot = new InvalidOperationException("Simulated snapshot failure") };
        var failingRegistry = new InMemoryEphemeralSandboxRegistry();
        var failingVerifier = new EphemeralDeletionReceiptVerifier(failingRegistry);
        var failingPipeline = CreatePipeline(failingProvider, ephemeralRegistry: failingRegistry, receiptIssuer: failingVerifier);

        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await failingPipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", stamp),
                CancellationToken.None));

        Assert.Single(failingProvider.CreateRequests);
        Assert.Single(failingProvider.DeletedCalls);
        Assert.StartsWith("ephemeral-golden-snapshot-builder-", failingProvider.DeletedCalls[0].Receipt.Value, StringComparison.Ordinal);
        EphemeralSandboxRecord? cleanedBuilder = await failingRegistry.GetByExternalIdAsync(failingProvider.DeletedCalls[0].ExternalId);
        Assert.NotNull(cleanedBuilder);
        Assert.Equal(EphemeralSandboxState.Deleted, cleanedBuilder!.State);
        Assert.Equal(failingProvider.DeletedCalls[0].Receipt, cleanedBuilder.IssuedReceiptId);
    }

    // -------------------------------------------------------------------------
    // 3. Size cap enforcement (11 GB OK, 13 GB warning, 15.1 GB rejected)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BuildGoldenSnapshot_EnforcesSizeBudgetCaps_11GbOk_13GbWarn_15Point1GbRejected()
    {
        var warningSink = new RecordingWarningSink();

        // 11 GB -> OK, zero warnings
        var provider11 = new FakeSandboxProvider { NextSnapshotSizeBytes = 11_000_000_000L };
        var pipeline11 = CreatePipeline(provider11, warningSink: warningSink);
        SnapshotStamp stamp11 = BuildValidStamp(noeVersion: "1.0.11");

        NoeResult<SnapshotOutcome> res11 = await pipeline11.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp11),
            CancellationToken.None);
        Assert.True(res11.IsSuccess, res11.Error?.Message);
        Assert.Empty(warningSink.Warnings);

        // 13 GB -> Promoted, emits CI warning
        var provider13 = new FakeSandboxProvider { NextSnapshotSizeBytes = 13_000_000_000L };
        var pipeline13 = CreatePipeline(provider13, warningSink: warningSink);
        SnapshotStamp stamp13 = BuildValidStamp(noeVersion: "1.0.13");

        NoeResult<SnapshotOutcome> res13 = await pipeline13.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp13),
            CancellationToken.None);
        Assert.True(res13.IsSuccess, res13.Error?.Message);
        Assert.Single(warningSink.Warnings);
        Assert.Equal(13_000_000_000L, warningSink.Warnings[0].StoredBytes);
        BaseSnapshotRecord? rec13 = await pipeline13.GetRecordAsync(res13.Value.SnapshotId);
        Assert.NotNull(rec13);
        Assert.Equal(BaseSnapshotState.Active, rec13!.State);
        Assert.NotNull(rec13.Warnings);
        Assert.NotEmpty(rec13.Warnings!);

        // 15.1 GB -> Refused (>= 15 GB decimal hard cap), NOT promoted, hygiene children not even booted
        var provider15 = new FakeSandboxProvider { NextSnapshotSizeBytes = 15_100_000_000L };
        var pipeline15 = CreatePipeline(provider15, warningSink: warningSink);
        SnapshotStamp stamp15 = BuildValidStamp(noeVersion: "1.0.15");

        NoeResult<SnapshotOutcome> res15 = await pipeline15.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp15),
            CancellationToken.None);
        Assert.False(res15.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, res15.Error.Code);
        Assert.Contains("15", res15.Error.Message, StringComparison.Ordinal);
        Assert.Null(await pipeline15.FindByStampAsync(stamp15.ComputeDigest(), CancellationToken.None));
        // Only the builder sandbox was created & cleaned up; zero hygiene children spawned
        Assert.Single(provider15.CreateRequests);
        Assert.Single(provider15.DeletedCalls);

        // Exact boundary: 15.0 GB (15,000,000,000 bytes) is also refused (>= 15 GB)
        SnapshotSizeBudgetEvaluation boundary = SnapshotSizeBudgetEvaluator.Evaluate(15_000_000_000L);
        Assert.Equal(SnapshotSizeBudgetStatus.HardCapExceeded, boundary.Status);
        Assert.False(boundary.IsAllowed);
    }

    // -------------------------------------------------------------------------
    // 4. Two-child hygiene verification (pass + failure modes block promotion)
    // -------------------------------------------------------------------------

    [Fact]
    public async Task TwoChildHygiene_PassesWhenDistinctAndClean_BlocksPromotionOnDuplicatePeerIdOrLeaks()
    {
        SnapshotStamp stamp = BuildValidStamp();

        // Case 1: Clean A & B with distinct machine-id and noe-peer-id -> PASS
        var cleanProvider = new FakeSandboxProvider();
        var cleanPipeline = CreatePipeline(cleanProvider, probeRunner: new DelegateHygieneProbeRunner((child, _, label) =>
            CleanProbe(child.ExternalId, label)));

        NoeResult<SnapshotOutcome> passResult = await cleanPipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp),
            CancellationToken.None);
        Assert.True(passResult.IsSuccess, passResult.Error?.Message);
        Assert.NotNull(await cleanPipeline.FindByStampAsync(stamp.ComputeDigest(), CancellationToken.None));

        // Case 2: Duplicate noe-peer-id across child A and child B -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(child.ExternalId, label, overridePeerId: "shared-leaked-peer-id"),
            expectedFailureFragment: "Duplicate noe-peer-id");

        // Case 3: Leaked /etc/netbird/config.json -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(
                child.ExternalId,
                label,
                extraPaths: label == "child-a" ? ["/etc/netbird/config.json"] : []),
            expectedFailureFragment: "/etc/netbird/config.json");

        // Case 4: Leaked /home/node/.claude credentials -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(
                child.ExternalId,
                label,
                extraPaths: ["/home/node/.claude/.credentials.json"]),
            expectedFailureFragment: "/home/node/.claude");

        // Case 5: Leaked antigravity-acp state (Astra H11) -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(
                child.ExternalId,
                label,
                extraPaths: ["/home/node/.t3/userdata/providers/antigravity/antigravity-acp/brain/session.db"]),
            expectedFailureFragment: "antigravity-acp");

        // Case 6: Leaked *.pem key or NB_SETUP_KEY env var -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(
                child.ExternalId,
                label,
                extraPaths: ["/home/node/private.pem"],
                observedEnv: new Dictionary<string, string>(StringComparer.Ordinal) { ["NB_SETUP_KEY"] = "leaked" }),
            expectedFailureFragment: "NB_SETUP_KEY");

        // Case 7: Duplicate machine-id or SSH host key reuse -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(
                child.ExternalId,
                label,
                overrideMachineId: "same-machine-id",
                overrideSshKey: "SHA256:shared-ssh-host-key"),
            expectedFailureFragment: "Duplicate machine-id");

        // Case 8: Missing baked /opt toolchain or uninitialized /home/node -> FAIL & block promotion
        await AssertHygieneFailureBlocksPromotionAsync(
            stamp,
            (child, _, label) => CleanProbe(
                child.ExternalId,
                label,
                homeCleanlyInitialized: false,
                presentToolchains: ["/opt/node"]),
            expectedFailureFragment: "missing required baked toolchain");
    }

    [Fact]
    public async Task ReapOrphanedSnapshots_RespectsSevenDayGracePeriodBeforeReaping()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 3_000_000_000L };
        // T19-M7: Supply a registered artifact cleaner so confirmed external deletion marks snapshots Reaped.
        var cleaner = new RecordingArtifactCleaner();
        var pipeline = CreatePipeline(provider, timeProvider: time, artifactCleaner: cleaner);

        // Build 3 snapshots on Day 0, Day 1, Day 2 so S1 is outside KeepLatestPerPool=2,
        // retired on Day 1.
        SnapshotOutcome s1 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.1")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.2")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.3")), CancellationToken.None)).Value;

        // Day 5 (S1 retired 4 days ago < 7 day grace period) -> MUST NOT reap S1
        time.Advance(TimeSpan.FromDays(3));
        SnapshotReapReport tooEarly = await pipeline.ReapOrphanedSnapshotsAsync("default");
        Assert.Empty(tooEarly.Reaped);
        Assert.Contains(tooEarly.Skipped, s => s.SnapshotId == s1.SnapshotId && s.Reason == SnapshotReapSkipReason.WithinGracePeriod);

        // Day 9 (S1 retired 8 days ago >= 7 day grace period) -> S1 reaped (3 GB = $0.24/mo)
        time.Advance(TimeSpan.FromDays(4));
        SnapshotReapReport afterGrace = await pipeline.ReapOrphanedSnapshotsAsync("default");
        Assert.Single(afterGrace.Reaped);
        Assert.Equal(s1.SnapshotId, afterGrace.Reaped[0].SnapshotId);
        Assert.Equal(3m, afterGrace.TotalReclaimedGb);
        Assert.Equal(0.24m, afterGrace.EstimatedMonthlySavingsUsd);
    }

    private static async Task AssertHygieneFailureBlocksPromotionAsync(
        SnapshotStamp stamp,
        Func<SandboxInfo, SnapshotOutcome, string, ChildHygieneProbeResult> probeFactory,
        string expectedFailureFragment)
    {
        var provider = new FakeSandboxProvider();
        var store = new InMemoryBaseSnapshotStore();
        var pipeline = CreatePipeline(provider, store: store, probeRunner: new DelegateHygieneProbeRunner(probeFactory));

        NoeResult<SnapshotOutcome> result = await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp),
            CancellationToken.None);

        Assert.False(result.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, result.Error.Code);
        Assert.Contains(expectedFailureFragment, result.Error.Message, StringComparison.OrdinalIgnoreCase);

        // Candidate MUST NOT be promoted to Active
        Assert.Null(await pipeline.FindByStampAsync(stamp.ComputeDigest(), CancellationToken.None));

        // Stored record MUST be marked FailedHygiene
        IReadOnlyList<BaseSnapshotRecord> all = await pipeline.ListRecordsAsync("default", includeReaped: true);
        Assert.Single(all);
        Assert.Equal(BaseSnapshotState.FailedHygiene, all[0].State);
        Assert.False(all[0].HygienePassed);
        Assert.False(all[0].Outcome.CredentialFreeVerified);

        // Builder + both hygiene children MUST be torn down
        Assert.Equal(3, provider.CreateRequests.Count);
        Assert.Equal(3, provider.DeletedCalls.Count);
    }

    // -------------------------------------------------------------------------
    // 5. Content-addressed reuse skips rebuild when matching stamp is active
    // -------------------------------------------------------------------------

    [Fact]
    public async Task BuildGoldenSnapshot_ReusesActiveSnapshotForMatchingStamp_AndRebuildsAfterDeprecation()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider();
        var pipeline = CreatePipeline(provider, timeProvider: time);
        SnapshotStamp stamp = BuildValidStamp();
        var request = new SnapshotBuildRequest("default", stamp);

        // First build provisions builder + 2 hygiene children
        NoeResult<SnapshotOutcome> first = await pipeline.BuildGoldenSnapshotAsync(request, CancellationToken.None);
        Assert.True(first.IsSuccess, first.Error?.Message);
        Assert.Equal(3, provider.CreateRequests.Count);
        Assert.Single(provider.SnapshotCalls);

        // Second build with identical stamp MUST reuse active snapshot without creating any sandbox
        NoeResult<SnapshotOutcome> second = await pipeline.BuildGoldenSnapshotAsync(request, CancellationToken.None);
        Assert.True(second.IsSuccess, second.Error?.Message);
        Assert.Equal(first.Value.SnapshotId, second.Value.SnapshotId);
        Assert.Equal(3, provider.CreateRequests.Count);
        Assert.Single(provider.SnapshotCalls);

        // Mark deprecated -> FindByStampAsync returns null and next build rebuilds
        await pipeline.MarkDeprecatedAsync(first.Value.SnapshotId);
        Assert.Null(await pipeline.FindByStampAsync(stamp.ComputeDigest(), CancellationToken.None));

        time.Advance(TimeSpan.FromHours(1));
        NoeResult<SnapshotOutcome> rebuilt = await pipeline.BuildGoldenSnapshotAsync(request, CancellationToken.None);
        Assert.True(rebuilt.IsSuccess, rebuilt.Error?.Message);
        Assert.NotEqual(first.Value.SnapshotId, rebuilt.Value.SnapshotId);
        Assert.Equal(6, provider.CreateRequests.Count);
        Assert.Equal(2, provider.SnapshotCalls.Count);
    }

    // -------------------------------------------------------------------------
    // 6. Orphan base reaping: active, KeepLatestPerPool, grace, dependencies, $0.08/GB-mo
    // -------------------------------------------------------------------------

    [Fact]
    public async Task ReapOrphanedSnapshots_ProtectsActiveKeepLatestGraceAndDependencies_ReapsUnreferencedAndReportsSavings()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider(time);
        var store = new InMemoryBaseSnapshotStore();
        var cleaner = new RecordingArtifactCleaner();
        var pipeline = CreatePipeline(provider, store: store, timeProvider: time, artifactCleaner: cleaner);

        // Build 5 successive snapshots over time in pool "default":
        // Day 0:  S1 (5 GB) -> old, unreferenced -> WILL BE REAPED
        // Day 1:  S2 (10 GB) -> old, HAS active sandbox dependency -> MUST BE KEPT
        // Day 2:  S3 (4 GB) -> old, had dependency that was RELEASED -> WILL BE REAPED
        // Day 25: S4 (4 GB) -> superseded, within KeepLatestPerPool=2 -> MUST BE KEPT
        // Day 26: S5 (4 GB) -> currently Active -> MUST BE KEPT
        provider.NextSnapshotSizeBytes = 5_000_000_000L;
        SnapshotOutcome s1 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.1")), CancellationToken.None)).Value;

        time.Advance(TimeSpan.FromDays(1));
        provider.NextSnapshotSizeBytes = 10_000_000_000L;
        SnapshotOutcome s2 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.2")), CancellationToken.None)).Value;

        time.Advance(TimeSpan.FromDays(1));
        provider.NextSnapshotSizeBytes = 4_000_000_000L;
        SnapshotOutcome s3 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.3")), CancellationToken.None)).Value;

        time.Advance(TimeSpan.FromDays(23)); // Day 25
        provider.NextSnapshotSizeBytes = 4_000_000_000L;
        SnapshotOutcome s4 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.4")), CancellationToken.None)).Value;

        time.Advance(TimeSpan.FromDays(1)); // Day 26 (s4 retired on Day 26 -> both within KeepLatestPerPool=2 and GracePeriodDays=7)
        provider.NextSnapshotSizeBytes = 4_000_000_000L;
        SnapshotOutcome s5 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "1.0.5")), CancellationToken.None)).Value;

        // Register active dependency on S2 (sleeping sandbox still descended from S2)
        SandboxId liveSandbox = SandboxId.New();
        await pipeline.RegisterDependencyAsync(s2.SnapshotId, liveSandbox);

        // Register and then release dependency on S3
        SandboxId deletedSandbox = SandboxId.New();
        await pipeline.RegisterDependencyAsync(s3.SnapshotId, deletedSandbox);
        bool released = await pipeline.ReleaseDependencyAsync(s3.SnapshotId, deletedSandbox);
        Assert.True(released);

        // Advance to Day 35 so S1, S2, S3 are all well past GracePeriodDays=7 (and even S4 is past 7 days,
        // proving S4 is protected by KeepLatestPerPool=2!)
        time.Advance(TimeSpan.FromDays(9));

        SnapshotReapReport report = await pipeline.ReapOrphanedSnapshotsAsync("default");

        // S1 (5 GB) + S3 (4 GB) = 9 GB reaped -> 9 * $0.08 = $0.72/mo saved!
        Assert.Equal(2, report.Reaped.Count);
        Assert.Contains(report.Reaped, r => r.SnapshotId == s1.SnapshotId && r.ReclaimedGb == 5m && r.ReclaimedMonthlyUsd == 0.40m);
        Assert.Contains(report.Reaped, r => r.SnapshotId == s3.SnapshotId && r.ReclaimedGb == 4m && r.ReclaimedMonthlyUsd == 0.32m);
        Assert.Equal(9_000_000_000L, report.TotalReclaimedBytes);
        Assert.Equal(9m, report.TotalReclaimedGb);
        Assert.Equal(0.72m, report.EstimatedMonthlySavingsUsd);

        // Cleaner invoked strictly for S1 and S3
        Assert.Equal(2, cleaner.DeletedIds.Count);
        Assert.Contains(s1.SnapshotId, cleaner.DeletedIds);
        Assert.Contains(s3.SnapshotId, cleaner.DeletedIds);

        // S5 (Active), S4 (KeepLatestPerPool=2), S2 (HasActiveDependencies) are ALL skipped with exact reasons
        Assert.Contains(report.Skipped, s => s.SnapshotId == s5.SnapshotId && s.Reason == SnapshotReapSkipReason.ActiveSnapshot);
        Assert.Contains(report.Skipped, s => s.SnapshotId == s4.SnapshotId && s.Reason == SnapshotReapSkipReason.WithinKeepLatestWindow);
        Assert.Contains(report.Skipped, s => s.SnapshotId == s2.SnapshotId && s.Reason == SnapshotReapSkipReason.HasActiveDependencies);

        // Once S2's sandbox dependency is released, a subsequent reap reclaims S2 (10 GB = $0.80/mo)
        Assert.True(await pipeline.ReleaseDependencyAsync(s2.SnapshotId, liveSandbox));
        SnapshotReapReport secondReport = await pipeline.ReapOrphanedSnapshotsAsync("default");
        Assert.Single(secondReport.Reaped);
        Assert.Equal(s2.SnapshotId, secondReport.Reaped[0].SnapshotId);
        Assert.Equal(10m, secondReport.TotalReclaimedGb);
        Assert.Equal(0.80m, secondReport.EstimatedMonthlySavingsUsd);
    }

    // -------------------------------------------------------------------------
    // 7. SQLite store persistence & DI registration
    // -------------------------------------------------------------------------

    [Fact]
    public async Task SqliteBaseSnapshotStore_AndServiceCollectionExtensions_PersistAndResolveCleanly()
    {
        string dbPath = Path.Combine(Path.GetTempPath(), $"noe-snap-test-{Guid.NewGuid():N}.db");
        try
        {
            var time = new FakeTimeProvider(BaseUtc);
            var provider = new FakeSandboxProvider { NextSnapshotSizeBytes = 6_000_000_000L };

            var services = new ServiceCollection();
            services.AddSingleton<TimeProvider>(time);
            services.AddSingleton<ISandboxProvider>(provider);
            services.AddSingleton<IHygieneProbeRunner>(new DelegateHygieneProbeRunner((child, _, label) =>
                CleanProbe(child.ExternalId, label)));
            services.AddNoeSandboxSnapshotsSqlite(dbPath, opts =>
            {
                opts.Retention = new SnapshotRetentionPolicy(KeepLatestPerPool: 2, GracePeriodDays: 7);
            });

            SnapshotId persistedId;
            Sha256Digest stampDigest;

            await using (ServiceProvider sp = services.BuildServiceProvider())
            {
                ISandboxSnapshotPipeline pipeline = sp.GetRequiredService<ISandboxSnapshotPipeline>();
                SnapshotStamp stamp = BuildValidStamp(noeVersion: "2.0.0");
                stampDigest = stamp.ComputeDigest();

                NoeResult<SnapshotOutcome> built = await pipeline.BuildGoldenSnapshotAsync(
                    new SnapshotBuildRequest("default", stamp),
                    CancellationToken.None);
                Assert.True(built.IsSuccess, built.Error?.Message);
                persistedId = built.Value.SnapshotId;

                var concrete = sp.GetRequiredService<SandboxSnapshotPipeline>();
                await concrete.RegisterDependencyAsync(persistedId, SandboxId.New());
            }

            // Re-open the same SQLite DB in a fresh store instance and verify persistence
            await using var reopenedStore = new SqliteBaseSnapshotStore(dbPath);
            BaseSnapshotRecord? found = await reopenedStore.FindActiveByStampAsync(stampDigest, CancellationToken.None);
            Assert.NotNull(found);
            Assert.Equal(persistedId, found!.Outcome.SnapshotId);
            Assert.Equal(BaseSnapshotState.Active, found.State);
            Assert.True(found.HygienePassed);
            Assert.True(found.Outcome.CredentialFreeVerified);

            IReadOnlyList<SnapshotDependency> deps = await reopenedStore.GetActiveDependenciesAsync(persistedId, CancellationToken.None);
            Assert.Single(deps);
        }
        finally
        {
            TryDeleteFile(dbPath);
            TryDeleteFile(dbPath + "-wal");
            TryDeleteFile(dbPath + "-shm");
        }
    }

    [Fact]
    public async Task BuildGoldenSnapshot_RejectsZeroSizeSnapshot_AndEnforces15GbCapAfterAgent37ReadyPoll()
    {
        // 1. Direct provider returning StoredBytes == 0 fails closed with ValidationFailed (never promoted)
        var zeroProvider = new FakeSandboxProvider { NextSnapshotSizeBytes = 0L };
        var zeroPipeline = CreatePipeline(zeroProvider);
        SnapshotStamp zeroStamp = BuildValidStamp(noeVersion: "2.1.0");

        NoeResult<SnapshotOutcome> zeroRes = await zeroPipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", zeroStamp),
            CancellationToken.None);
        Assert.False(zeroRes.IsSuccess);
        Assert.Equal(NoeErrorCode.ValidationFailed, zeroRes.Error.Code);
        Assert.Null(await zeroPipeline.FindByStampAsync(zeroStamp.ComputeDigest(), CancellationToken.None));

        // 2. End-to-end Agent37SandboxProvider: saving (unknown size) -> ready (15.2 GB) triggers F04 15 GB hard cap!
        int templatePolls = 0;
        var fakeHttp = new InlineHttpHandler(req =>
        {
            string path = req.RequestUri!.AbsolutePath;
            if (req.Method == HttpMethod.Post && path == "/v1/instances")
            {
                return JsonResponse(HttpStatusCode.Created,
                    """{"id":"ab12cd34ef","status":"running","type":"default","region":"us","resources":{"cpu":4,"memory":16,"disk":40},"auto_sleep":true,"idle_timeout_seconds":3600,"auto_wake":false,"auto_delete_seconds":null,"network":"allow-all","past_due":false,"created":1797612000}""");
            }

            if (req.Method == HttpMethod.Post && path == "/v1/instances/ab12cd34ef/exec")
            {
                return JsonResponse(HttpStatusCode.OK,
                    """{"exit_code":0,"stdout":"synced","stderr":"","truncated":false}""");
            }

            if (req.Method == HttpMethod.Post && path == "/v1/instances/ab12cd34ef/snapshot")
            {
                return JsonResponse(HttpStatusCode.Created,
                    """{"name":"noe-snap-ab12cd34ef-filesystem","scope":"workspace","status":"saving","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612000}""");
            }

            if (req.Method == HttpMethod.Get && path == "/v1/templates/noe-snap-ab12cd34ef-filesystem")
            {
                templatePolls++;
                if (templatePolls == 1)
                {
                    return JsonResponse(HttpStatusCode.OK,
                        """{"name":"noe-snap-ab12cd34ef-filesystem","scope":"workspace","status":"saving","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612010}""");
                }

                return JsonResponse(HttpStatusCode.OK,
                    """{"name":"noe-snap-ab12cd34ef-filesystem","scope":"workspace","status":"ready","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612045,"revisions":[{"revision":1,"created":1797612000,"snapshot_id":"sn_oversized_15gb","size_bytes":15200000000,"mode":"filesystem"}]}""");
            }

            if (req.Method == HttpMethod.Delete && path == "/v1/instances/ab12cd34ef")
            {
                return JsonResponse(HttpStatusCode.OK, """{"id":"ab12cd34ef","deleted":true}""");
            }

            throw new InvalidOperationException($"Unexpected HTTP request: {req.Method} {req.RequestUri}");
        });

        var time = new FakeTimeProvider(BaseUtc);
        var a37Options = new Agent37ClientOptions
        {
            ApiKeyProvider = () => "sk_live_test_redacted",
            GuestTokenProvider = _ => "guest-token",
            SnapshotReadyPollInterval = TimeSpan.Zero,
            SnapshotReadyMaxPollAttempts = 5
        };
        var ephemeralRegistry = new InMemoryEphemeralSandboxRegistry();
        var ephemeralVerifier = new EphemeralDeletionReceiptVerifier(ephemeralRegistry, time);
        var a37Provider = new Agent37SandboxProvider(
            new Agent37ManagementClient(new HttpClient(fakeHttp), a37Options),
            new Agent37GuestClient(new HttpClient(fakeHttp), a37Options, time),
            a37Options,
            deletionReceiptVerifier: ephemeralVerifier,
            timeProvider: time);

        var a37Pipeline = CreatePipeline(
            a37Provider,
            timeProvider: time,
            ephemeralRegistry: ephemeralRegistry,
            receiptIssuer: ephemeralVerifier);
        SnapshotStamp bigStamp = BuildValidStamp(noeVersion: "2.2.0");

        NoeResult<SnapshotOutcome> bigResult = await a37Pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", bigStamp),
            CancellationToken.None);

        Assert.Equal(2, templatePolls);
        Assert.False(bigResult.IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied, bigResult.Error.Code);
        Assert.Contains("15", bigResult.Error.Message, StringComparison.Ordinal);
        Assert.Null(await a37Pipeline.FindByStampAsync(bigStamp.ComputeDigest(), CancellationToken.None));

        BaseSnapshotRecord? quarantined = await a37Pipeline.GetRecordAsync(new SnapshotId("sn_oversized_15gb"));
        Assert.NotNull(quarantined);
        Assert.Equal(BaseSnapshotState.Quarantined, quarantined!.State);
        Assert.Equal(15_200_000_000L, quarantined.Outcome.StoredBytes);
        EphemeralSandboxRecord? builderRec = await ephemeralRegistry.GetByExternalIdAsync(new SandboxExternalId("ab12cd34ef"));
        Assert.NotNull(builderRec);
        Assert.Equal(EphemeralSandboxState.Deleted, builderRec!.State);
    }

    [Fact]
    public async Task T19_H10_EphemeralDeletionVerifier_AcceptsRegisteredBuilderRejectsProductionSandbox_AndTracksFailedDeleteForRetry()
    {
        var time = new FakeTimeProvider(BaseUtc);
        string dbPath = Path.Combine(Path.GetTempPath(), $"noe-ephemeral-h10-{Guid.NewGuid():N}.db");

        try
        {
            await using var registry = new SqliteEphemeralSandboxRegistry(dbPath);
            var ephemeralVerifier = new EphemeralDeletionReceiptVerifier(registry, time);
            var productionVerifier = new RejectAllDeletionReceiptVerifier();
            var compositeVerifier = new CompositeDeletionReceiptVerifier(productionVerifier, ephemeralVerifier);

            bool failFirstDelete = true;
            int deleteCalls = 0;
            string? capturedCreateBody = null;

            var fakeHttp = new InlineHttpHandler(req =>
            {
                string path = req.RequestUri!.AbsolutePath;
                if (req.Method == HttpMethod.Post && path == "/v1/instances")
                {
                    capturedCreateBody = req.Content!.ReadAsStringAsync().GetAwaiter().GetResult();
                    return JsonResponse(HttpStatusCode.Created,
                        """{"id":"ephem12345","status":"running","type":"default","region":"us","resources":{"cpu":4,"memory":16,"disk":40},"auto_sleep":true,"idle_timeout_seconds":3600,"auto_wake":false,"auto_delete_seconds":null,"network":"allow-all","past_due":false,"created":1797612000}""");
                }

                if (req.Method == HttpMethod.Post && path == "/v1/instances/ephem12345/exec")
                {
                    return JsonResponse(HttpStatusCode.OK,
                        """{"exit_code":0,"stdout":"synced","stderr":"","truncated":false}""");
                }

                if (req.Method == HttpMethod.Post && path == "/v1/instances/ephem12345/snapshot")
                {
                    return JsonResponse(HttpStatusCode.Created,
                        """{"name":"noe-snap-ephem12345-filesystem","scope":"workspace","status":"ready","revision":1,"mode":"filesystem","public":false,"created":1797612000,"updated":1797612000,"revisions":[{"revision":1,"created":1797612000,"snapshot_id":"sn_ephem_ok","size_bytes":4000000000,"mode":"filesystem"}]}""");
                }

                if (req.Method == HttpMethod.Delete && path == "/v1/instances/ephem12345")
                {
                    deleteCalls++;
                    if (failFirstDelete)
                    {
                        failFirstDelete = false;
                        return JsonResponse(HttpStatusCode.ServiceUnavailable,
                            """{"error":{"code":"no_capacity","message":"Transient outage during cleanup"}}""");
                    }

                    return JsonResponse(HttpStatusCode.OK, """{"id":"ephem12345","deleted":true}""");
                }

                throw new InvalidOperationException($"Unexpected HTTP request: {req.Method} {req.RequestUri}");
            });

            var a37Options = new Agent37ClientOptions
            {
                ApiKeyProvider = () => "sk_live_test_redacted",
                GuestTokenProvider = _ => "guest-token"
            };
            var a37Provider = new Agent37SandboxProvider(
                new Agent37ManagementClient(new HttpClient(fakeHttp), a37Options),
                new Agent37GuestClient(new HttpClient(fakeHttp), a37Options, time),
                a37Options,
                deletionReceiptVerifier: compositeVerifier,
                timeProvider: time);

            // 1. Unregistered production sandbox MUST be rejected by EphemeralDeletionReceiptVerifier and Agent37SandboxProvider
            var prodExternalId = new SandboxExternalId("prod999999");
            Assert.False(await ephemeralVerifier.IsVerifiedAsync(prodExternalId, new DeletionReceiptId("ephemeral-forged"), CancellationToken.None));
            await Assert.ThrowsAsync<Agent37DeletionRefusedException>(async () =>
                await ephemeralVerifier.IssueEphemeralReceiptAsync(SandboxId.New(), prodExternalId, EphemeralSandboxPurposes.GoldenSnapshotBuilder, CancellationToken.None));
            await Assert.ThrowsAsync<Agent37DeletionRefusedException>(() =>
                a37Provider.DeleteAsync(prodExternalId, new DeletionReceiptId("builder-ephemeral-forged"), CancellationToken.None));
            Assert.Equal(0, deleteCalls);

            // 2. Build a golden snapshot (skipping two-child hygiene so only the builder runs against our single-ID HTTP handler):
            //    - Verifies T19-M12 end-to-end: NOE_BUILDER_MODE=1 and NOE_ROLE=builder transmitted in POST /v1/instances 'env'
            //    - First delete fails with 503 -> recorded as DeleteFailedPendingRetry in SQLite registry (never silently dropped!)
            var pipeline = CreatePipeline(
                a37Provider,
                timeProvider: time,
                ephemeralRegistry: registry,
                receiptIssuer: ephemeralVerifier);

            SnapshotStamp stamp = BuildValidStamp(noeVersion: "3.1.0");
            NoeResult<SnapshotOutcome> buildRes = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", stamp, Mode: SnapshotMode.Filesystem, VerifyTwoChildHygiene: false),
                CancellationToken.None);
            Assert.True(buildRes.IsSuccess, buildRes.Error?.Message);
            // R-REVPN H6: Skipping two-child hygiene keeps CredentialFreeVerified == false and does NOT promote to Active.
            Assert.False(buildRes.Value.CredentialFreeVerified);
            BaseSnapshotRecord? unverifiedRec = await pipeline.GetRecordAsync(buildRes.Value.SnapshotId);
            Assert.NotNull(unverifiedRec);
            Assert.Equal(BaseSnapshotState.Building, unverifiedRec!.State);
            Assert.False(unverifiedRec.IsReusableActive);

            // Verify M12: wire request body contains env.NOE_BUILDER_MODE="1" and env.NOE_ROLE="builder" with no bootstrap token
            Assert.NotNull(capturedCreateBody);
            using (var createDoc = System.Text.Json.JsonDocument.Parse(capturedCreateBody!))
            {
                var env = createDoc.RootElement.GetProperty("env");
                Assert.Equal("1", env.GetProperty("NOE_BUILDER_MODE").GetString());
                Assert.Equal("builder", env.GetProperty("NOE_ROLE").GetString());
                Assert.False(env.TryGetProperty("NOE_BOOTSTRAP_TOKEN", out _));
            }

            // Failed delete is durably tracked for retry across reopen!
            Assert.Equal(1, deleteCalls);
            IReadOnlyList<EphemeralSandboxRecord> pending = await pipeline.ListPendingEphemeralCleanupsAsync(CancellationToken.None);
            EphemeralSandboxRecord pendingRec = Assert.Single(pending);
            Assert.Equal(new SandboxExternalId("ephem12345"), pendingRec.ExternalId);
            Assert.Equal(EphemeralSandboxState.DeleteFailedPendingRetry, pendingRec.State);
            Assert.Equal(1, pendingRec.FailedDeleteAttempts);
            Assert.False(string.IsNullOrWhiteSpace(pendingRec.LastDeleteError));

            // 3. Retry pending ephemeral cleanups succeeds through CompositeDeletionReceiptVerifier -> Agent37 DELETE!
            int retried = await pipeline.RetryPendingEphemeralCleanupsAsync(CancellationToken.None);
            Assert.Equal(1, retried);
            Assert.Equal(2, deleteCalls);
            Assert.Empty(await pipeline.ListPendingEphemeralCleanupsAsync(CancellationToken.None));

            EphemeralSandboxRecord? afterRetry = await registry.GetByExternalIdAsync(new SandboxExternalId("ephem12345"));
            Assert.NotNull(afterRetry);
            Assert.Equal(EphemeralSandboxState.Deleted, afterRetry!.State);
        }
        finally
        {
            TryDeleteFile(dbPath);
            TryDeleteFile(dbPath + "-wal");
            TryDeleteFile(dbPath + "-shm");
        }
    }

    [Fact]
    public async Task SqliteBaseSnapshotStore_FailedRebuildLeavesOriginalActiveSnapshotFindableByExactStampDigest()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-snap-m10-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(BaseUtc);
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            await using var store = new SqliteBaseSnapshotStore(dbPath);
            var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 5_000_000_000L };

            bool failHygiene = false;
            var pipeline = CreatePipeline(
                provider,
                store: store,
                timeProvider: time,
                probeRunner: new DelegateHygieneProbeRunner((child, _, label) =>
                    failHygiene
                        ? CleanProbe(child.ExternalId, label, overridePeerId: "duplicate-leaked-peer")
                        : CleanProbe(child.ExternalId, label)));

            SnapshotStamp stamp = BuildValidStamp(noeVersion: "3.0.0");
            Sha256Digest exactDigest = stamp.ComputeDigest();

            // 1. Build and promote healthy active snapshot S1
            NoeResult<SnapshotOutcome> s1Res = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", stamp),
                CancellationToken.None);
            Assert.True(s1Res.IsSuccess, s1Res.Error?.Message);
            SnapshotId s1Id = s1Res.Value.SnapshotId;

            // 2. Trigger a ForceRebuild that fails two-child hygiene (S2 -> FailedHygiene)
            time.Advance(TimeSpan.FromMinutes(5));
            failHygiene = true;
            NoeResult<SnapshotOutcome> s2Res = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", stamp),
                new SnapshotBuildOptions(ForceRebuild: true),
                CancellationToken.None);
            Assert.False(s2Res.IsSuccess);
            Assert.Equal(NoeErrorCode.PolicyDenied, s2Res.Error.Code);

            // Original active snapshot S1 MUST still be immediately findable by exact stamp_digest!
            SnapshotOutcome? activeAfterHygieneFail = await pipeline.FindByStampAsync(exactDigest, CancellationToken.None);
            Assert.NotNull(activeAfterHygieneFail);
            Assert.Equal(s1Id, activeAfterHygieneFail!.SnapshotId);
            Assert.Equal(exactDigest.Value, await QueryRawStampDigestAsync(dbPath, s1Id));

            // 3. Trigger a ForceRebuild that fails the 15 GB size hard cap (S3 -> Quarantined)
            time.Advance(TimeSpan.FromMinutes(5));
            failHygiene = false;
            provider.NextSnapshotSizeBytes = 15_500_000_000L;
            NoeResult<SnapshotOutcome> s3Res = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", stamp),
                new SnapshotBuildOptions(ForceRebuild: true),
                CancellationToken.None);
            Assert.False(s3Res.IsSuccess);
            Assert.Equal(NoeErrorCode.PolicyDenied, s3Res.Error.Code);

            // Original active snapshot S1 MUST STILL own the exact canonical stamp_digest untouched!
            SnapshotOutcome? activeAfterSizeFail = await pipeline.FindByStampAsync(exactDigest, CancellationToken.None);
            Assert.NotNull(activeAfterSizeFail);
            Assert.Equal(s1Id, activeAfterSizeFail!.SnapshotId);
            Assert.Equal(exactDigest.Value, await QueryRawStampDigestAsync(dbPath, s1Id));

            // 4. Subsequent clean ForceRebuild (S4) atomically promotes S4 and supersedes S1
            time.Advance(TimeSpan.FromMinutes(5));
            provider.NextSnapshotSizeBytes = 4_800_000_000L;
            NoeResult<SnapshotOutcome> s4Res = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", stamp),
                new SnapshotBuildOptions(ForceRebuild: true),
                CancellationToken.None);
            Assert.True(s4Res.IsSuccess, s4Res.Error?.Message);
            SnapshotId s4Id = s4Res.Value.SnapshotId;
            Assert.NotEqual(s1Id, s4Id);

            SnapshotOutcome? activeAfterSuccess = await pipeline.FindByStampAsync(exactDigest, CancellationToken.None);
            Assert.NotNull(activeAfterSuccess);
            Assert.Equal(s4Id, activeAfterSuccess!.SnapshotId);
            Assert.Equal(exactDigest.Value, await QueryRawStampDigestAsync(dbPath, s4Id));

            BaseSnapshotRecord? supersededS1 = await store.GetByIdAsync(s1Id, CancellationToken.None);
            Assert.NotNull(supersededS1);
            Assert.Equal(BaseSnapshotState.Superseded, supersededS1!.State);
            Assert.Equal(exactDigest, supersededS1.Outcome.StampDigest);
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task R_REVPN_H6_SkippedTwoChildHygiene_NeverMarksVerifiedNeverPromotesAndIsNotReused()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 4_000_000_000L };
        var store = new InMemoryBaseSnapshotStore();
        var pipeline = CreatePipeline(provider, store: store, timeProvider: time);

        // 1. Build and promote a verified active snapshot S1
        SnapshotStamp stamp1 = BuildValidStamp(noeVersion: "4.0.0");
        NoeResult<SnapshotOutcome> s1Res = await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp1, VerifyTwoChildHygiene: true),
            CancellationToken.None);
        Assert.True(s1Res.IsSuccess, s1Res.Error?.Message);
        Assert.True(s1Res.Value.CredentialFreeVerified);

        // 2. Build S2 with VerifyTwoChildHygiene: false -> MUST stay CredentialFreeVerified=false, Building, NOT Active, NOT reusable!
        time.Advance(TimeSpan.FromMinutes(5));
        SnapshotStamp stamp2 = BuildValidStamp(noeVersion: "4.1.0");
        NoeResult<SnapshotOutcome> s2Res = await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp2, VerifyTwoChildHygiene: false),
            CancellationToken.None);
        Assert.True(s2Res.IsSuccess, s2Res.Error?.Message);
        Assert.False(s2Res.Value.CredentialFreeVerified);

        BaseSnapshotRecord? s2Record = await pipeline.GetRecordAsync(s2Res.Value.SnapshotId);
        Assert.NotNull(s2Record);
        Assert.Equal(BaseSnapshotState.Building, s2Record!.State);
        Assert.False(s2Record.HygienePassed);
        Assert.False(s2Record.Outcome.CredentialFreeVerified);
        Assert.False(s2Record.IsReusableActive);

        // S1 MUST remain Active (unverified S2 did not supersede it)
        BaseSnapshotRecord? s1Record = await pipeline.GetRecordAsync(s1Res.Value.SnapshotId);
        Assert.Equal(BaseSnapshotState.Active, s1Record!.State);
        Assert.True(s1Record.IsReusableActive);

        // Reuse lookup MUST NOT return unverified S2
        Assert.Null(await pipeline.FindByStampAsync("default", stamp2.ComputeDigest(), CancellationToken.None));
        Assert.Null(await pipeline.FindByStampAsync(stamp2.ComputeDigest(), CancellationToken.None));

        // Direct store promotion of an unverified snapshot MUST fail closed
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            store.PromoteActiveAsync(s2Record with { State = BaseSnapshotState.Active }, time.GetUtcNow(), CancellationToken.None).AsTask());

        // Subsequent build for stamp2 WITH VerifyTwoChildHygiene: true MUST rebuild (not reuse S2) and promote verified S3
        time.Advance(TimeSpan.FromMinutes(5));
        NoeResult<SnapshotOutcome> s3Res = await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", stamp2, VerifyTwoChildHygiene: true),
            CancellationToken.None);
        Assert.True(s3Res.IsSuccess, s3Res.Error?.Message);
        Assert.NotEqual(s2Res.Value.SnapshotId, s3Res.Value.SnapshotId);
        Assert.True(s3Res.Value.CredentialFreeVerified);
        Assert.Equal(s3Res.Value.SnapshotId, (await pipeline.FindByStampAsync("default", stamp2.ComputeDigest(), CancellationToken.None))!.SnapshotId);
    }

    [Fact]
    public async Task R_REVPN_M16_SqliteBaseSnapshotStore_PromotesSameStampInDefaultAndPublicPoolsIndependently()
    {
        string tempDir = Path.Combine(Path.GetTempPath(), $"noe-snap-m16-{Guid.NewGuid():N}");
        string dbPath = Path.Combine(tempDir, "noe.db");
        string backupDir = Path.Combine(tempDir, "backups");
        Directory.CreateDirectory(tempDir);

        try
        {
            var time = new FakeTimeProvider(BaseUtc);
            // Initialize with NoeDbInitializer (which creates the legacy global ux_base_snapshots_stamp_digest index)
            await new NoeDbInitializer(timeProvider: time).InitializeAsync(dbPath, backupDir, CancellationToken.None);

            await using var store = new SqliteBaseSnapshotStore(dbPath);
            var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 4_500_000_000L };
            var pipeline = CreatePipeline(provider, store: store, timeProvider: time);

            SnapshotStamp sharedStamp = BuildValidStamp(noeVersion: "4.2.0");
            Sha256Digest sharedDigest = sharedStamp.ComputeDigest();

            // Promote identical stamp into "default" AND "public" pools -> must NOT throw unique constraint failure!
            NoeResult<SnapshotOutcome> defaultRes = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", sharedStamp),
                CancellationToken.None);
            Assert.True(defaultRes.IsSuccess, defaultRes.Error?.Message);

            time.Advance(TimeSpan.FromMinutes(5));
            NoeResult<SnapshotOutcome> publicRes = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("public", sharedStamp),
                CancellationToken.None);
            Assert.True(publicRes.IsSuccess, publicRes.Error?.Message);
            Assert.NotEqual(defaultRes.Value.SnapshotId, publicRes.Value.SnapshotId);

            // Pool-scoped lookups return each pool's own verified active snapshot
            SnapshotOutcome? foundDefault = await pipeline.FindByStampAsync("default", sharedDigest, CancellationToken.None);
            SnapshotOutcome? foundPublic = await pipeline.FindByStampAsync("public", sharedDigest, CancellationToken.None);
            Assert.NotNull(foundDefault);
            Assert.NotNull(foundPublic);
            Assert.Equal(defaultRes.Value.SnapshotId, foundDefault!.SnapshotId);
            Assert.Equal(publicRes.Value.SnapshotId, foundPublic!.SnapshotId);

            // Rebuilding "default" reuses "default"'s snapshot without provisioning new sandboxes
            int createsBeforeReuse = provider.CreateRequests.Count;
            NoeResult<SnapshotOutcome> reusedDefault = await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", sharedStamp),
                CancellationToken.None);
            Assert.True(reusedDefault.IsSuccess);
            Assert.Equal(defaultRes.Value.SnapshotId, reusedDefault.Value.SnapshotId);
            Assert.Equal(createsBeforeReuse, provider.CreateRequests.Count);
        }
        finally
        {
            if (Directory.Exists(tempDir))
                Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public async Task R_REVPN_M17_LateHygieneVerification_DoesNotResurrectConcurrentlySupersededSnapshot()
    {
        string dbPath = Path.Combine(Path.GetTempPath(), $"noe-snap-m17-{Guid.NewGuid():N}.db");
        try
        {
            var time = new FakeTimeProvider(BaseUtc);
            var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 4_000_000_000L };
            await using var store = new SqliteBaseSnapshotStore(dbPath);

            var probeEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseLateProbe = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            SnapshotId? pauseTargetSnapshot = null;

            var pausingRunner = new AsyncDelegateHygieneProbeRunner(async (child, candidate, label, ct) =>
            {
                if (pauseTargetSnapshot is { } target && candidate.SnapshotId == target && label == "child-a")
                {
                    probeEntered.TrySetResult();
                    await releaseLateProbe.Task.WaitAsync(ct).ConfigureAwait(false);
                }

                return CleanProbe(child.ExternalId, label);
            });

            var pipeline = CreatePipeline(provider, store: store, probeRunner: pausingRunner, timeProvider: time);

            // 1. Build and promote S1 (Active)
            SnapshotOutcome s1 = (await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "5.0.0")),
                CancellationToken.None)).Value;

            // 2. Start VerifyTwoChildHygieneAsync(S1) which reads S1 as Active and pauses during async probe
            pauseTargetSnapshot = s1.SnapshotId;
            Task<NoeResult<SnapshotHygieneReport>> lateVerifyTask = pipeline
                .VerifyTwoChildHygieneAsync(s1.SnapshotId, CancellationToken.None)
                .AsTask();
            await probeEntered.Task.WaitAsync(TimeSpan.FromSeconds(5));

            // 3. Concurrently build and promote S2 -> S1 becomes Superseded, S2 becomes Active
            time.Advance(TimeSpan.FromMinutes(10));
            SnapshotOutcome s2 = (await pipeline.BuildGoldenSnapshotAsync(
                new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "5.1.0")),
                CancellationToken.None)).Value;

            // 4. Release S1's late hygiene check to complete as Passed
            releaseLateProbe.TrySetResult();
            NoeResult<SnapshotHygieneReport> lateVerifyResult = await lateVerifyTask;
            Assert.True(lateVerifyResult.IsSuccess);
            Assert.True(lateVerifyResult.Value.Passed);

            // S1 MUST remain Superseded (NEVER resurrected to Active!), and strictly 1 Active row (S2) exists in the pool
            BaseSnapshotRecord? s1After = await store.GetByIdAsync(s1.SnapshotId, CancellationToken.None);
            BaseSnapshotRecord? s2After = await store.GetByIdAsync(s2.SnapshotId, CancellationToken.None);
            Assert.Equal(BaseSnapshotState.Superseded, s1After!.State);
            Assert.Equal(BaseSnapshotState.Active, s2After!.State);

            IReadOnlyList<BaseSnapshotRecord> allInPool = await store.ListAsync("default", includeReaped: true, CancellationToken.None);
            BaseSnapshotRecord onlyActive = Assert.Single(allInPool, r => r.State == BaseSnapshotState.Active);
            Assert.Equal(s2.SnapshotId, onlyActive.Outcome.SnapshotId);
        }
        finally
        {
            TryDeleteFile(dbPath);
            TryDeleteFile(dbPath + "-wal");
            TryDeleteFile(dbPath + "-shm");
        }
    }

    [Fact]
    public async Task T19_M7_ReapWithoutArtifactCleanerOrUnconfirmedDelete_KeepsReapPendingWithZeroSavings()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 5_000_000_000L };
        var store = new InMemoryBaseSnapshotStore();

        // Pipeline WITHOUT any ISnapshotArtifactCleaner registered
        var pipelineWithoutCleaner = CreatePipeline(provider, store: store, timeProvider: time, artifactCleaner: null);

        SnapshotOutcome s1 = (await pipelineWithoutCleaner.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "6.0.1")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipelineWithoutCleaner.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "6.0.2")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipelineWithoutCleaner.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "6.0.3")), CancellationToken.None)).Value;

        // Advance well past 7-day grace period
        time.Advance(TimeSpan.FromDays(10));

        // 1. Missing cleaner -> S1 transitions to ReapPending, Reaped is empty, savings == $0
        SnapshotReapReport noCleanerReport = await pipelineWithoutCleaner.ReapOrphanedSnapshotsAsync("default");
        Assert.Empty(noCleanerReport.Reaped);
        Assert.Equal(0L, noCleanerReport.TotalReclaimedBytes);
        Assert.Equal(0m, noCleanerReport.TotalReclaimedGb);
        Assert.Equal(0m, noCleanerReport.EstimatedMonthlySavingsUsd);
        Assert.Contains(noCleanerReport.Skipped, s => s.SnapshotId == s1.SnapshotId && s.Reason == SnapshotReapSkipReason.CleanerNotConfigured);
        Assert.Equal(BaseSnapshotState.ReapPending, (await store.GetByIdAsync(s1.SnapshotId, CancellationToken.None))!.State);

        // 2. Cleaner returning Unconfirmed -> S1 stays ReapPending, savings == $0
        var unconfirmedCleaner = new StubConfirmedArtifactCleaner(SnapshotArtifactDeletionStatus.Unconfirmed);
        var pipelineUnconfirmed = CreatePipeline(provider, store: store, timeProvider: time, artifactCleaner: unconfirmedCleaner);
        SnapshotReapReport unconfirmedReport = await pipelineUnconfirmed.ReapOrphanedSnapshotsAsync("default");
        Assert.Empty(unconfirmedReport.Reaped);
        Assert.Equal(0m, unconfirmedReport.EstimatedMonthlySavingsUsd);
        Assert.Contains(unconfirmedReport.Skipped, s => s.SnapshotId == s1.SnapshotId && s.Reason == SnapshotReapSkipReason.ExternalCleanupUnconfirmed);
        Assert.Equal(BaseSnapshotState.ReapPending, (await store.GetByIdAsync(s1.SnapshotId, CancellationToken.None))!.State);

        // 3. Cleaner confirming AlreadyAbsent (404) -> S1 transitions ReapPending -> Reaped and claims $0.40/mo (5 GB * $0.08)
        var absentCleaner = new StubConfirmedArtifactCleaner(SnapshotArtifactDeletionStatus.AlreadyAbsent);
        var pipelineConfirmed = CreatePipeline(provider, store: store, timeProvider: time, artifactCleaner: absentCleaner);
        SnapshotReapReport confirmedReport = await pipelineConfirmed.ReapOrphanedSnapshotsAsync("default");
        ReapedSnapshotEntry reapedEntry = Assert.Single(confirmedReport.Reaped);
        Assert.Equal(s1.SnapshotId, reapedEntry.SnapshotId);
        Assert.Equal(5m, confirmedReport.TotalReclaimedGb);
        Assert.Equal(0.40m, confirmedReport.EstimatedMonthlySavingsUsd);
        Assert.Equal(BaseSnapshotState.Reaped, (await store.GetByIdAsync(s1.SnapshotId, CancellationToken.None))!.State);
    }

    [Fact]
    public async Task R_RESBX3_Low1_ReapOrphanedSnapshots_PropagatesCancellationInsteadOfSwallowingAsCleanupFailure()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 5_000_000_000L };
        var store = new InMemoryBaseSnapshotStore();

        using var cts = new CancellationTokenSource();
        var cancellingCleaner = new DelegateConfirmedArtifactCleaner((_, ct) =>
        {
            cts.Cancel();
            ct.ThrowIfCancellationRequested();
            return ValueTask.FromResult(SnapshotArtifactDeletionStatus.Deleted);
        });

        var pipeline = CreatePipeline(provider, store: store, timeProvider: time, artifactCleaner: cancellingCleaner);

        SnapshotOutcome s1 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "7.0.1")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "7.0.2")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "7.0.3")), CancellationToken.None)).Value;

        time.Advance(TimeSpan.FromDays(10));

        // Put S1 into ReapPending first, then cancel during retry cleanup -> must propagate OperationCanceledException!
        await store.UpdateStateAsync(s1.SnapshotId, BaseSnapshotState.ReapPending, time.GetUtcNow(), ct: CancellationToken.None);

        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            pipeline.ReapOrphanedSnapshotsAsync("default", ct: cts.Token).AsTask());

        Assert.Single(cancellingCleaner.AttemptedIds, s1.SnapshotId);
        Assert.Equal(BaseSnapshotState.ReapPending, (await store.GetByIdAsync(s1.SnapshotId, CancellationToken.None))!.State);

        // Pre-cancelled token must also throw immediately in the candidate loop before invoking the cleaner.
        var neverCalledCleaner = new StubConfirmedArtifactCleaner(SnapshotArtifactDeletionStatus.Deleted);
        var preCancelledPipeline = CreatePipeline(provider, store: store, timeProvider: time, artifactCleaner: neverCalledCleaner);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            preCancelledPipeline.ReapOrphanedSnapshotsAsync("default", ct: cts.Token).AsTask());
        Assert.Empty(neverCalledCleaner.AttemptedIds);
    }

    [Fact]
    public async Task R_RESBX3_Low2_AddNoeSandboxSnapshots_ResolvesConfirmedCleanerRegisteredOnlyAsConfirmedInterface()
    {
        var time = new FakeTimeProvider(BaseUtc);
        var provider = new FakeSandboxProvider(time) { NextSnapshotSizeBytes = 5_000_000_000L };
        var confirmedCleaner = new StubConfirmedArtifactCleaner(SnapshotArtifactDeletionStatus.Deleted);

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(time);
        services.AddSingleton<ISandboxProvider>(provider);
        services.AddSingleton<IHygieneProbeRunner>(new DelegateHygieneProbeRunner((child, _, label) =>
            CleanProbe(child.ExternalId, label)));
        // Host registers ONLY IConfirmedSnapshotArtifactCleaner (not ISnapshotArtifactCleaner).
        services.AddSingleton<IConfirmedSnapshotArtifactCleaner>(confirmedCleaner);
        services.AddNoeSandboxSnapshots(opts =>
        {
            opts.Retention = new SnapshotRetentionPolicy(KeepLatestPerPool: 2, GracePeriodDays: 7);
        });

        await using ServiceProvider sp = services.BuildServiceProvider();
        SandboxSnapshotPipeline pipeline = sp.GetRequiredService<SandboxSnapshotPipeline>();

        SnapshotOutcome s1 = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "8.0.1")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "8.0.2")), CancellationToken.None)).Value;
        time.Advance(TimeSpan.FromDays(1));
        _ = (await pipeline.BuildGoldenSnapshotAsync(
            new SnapshotBuildRequest("default", BuildValidStamp(noeVersion: "8.0.3")), CancellationToken.None)).Value;

        time.Advance(TimeSpan.FromDays(10));

        SnapshotReapReport report = await pipeline.ReapOrphanedSnapshotsAsync("default", ct: CancellationToken.None);
        ReapedSnapshotEntry reaped = Assert.Single(report.Reaped);
        Assert.Equal(s1.SnapshotId, reaped.SnapshotId);
        Assert.Contains(s1.SnapshotId, confirmedCleaner.AttemptedIds);
        Assert.DoesNotContain(report.Skipped, s => s.Reason == SnapshotReapSkipReason.CleanerNotConfigured);
    }

    private sealed class DelegateConfirmedArtifactCleaner(
        Func<SnapshotOutcome, CancellationToken, ValueTask<SnapshotArtifactDeletionStatus>> handler)
        : IConfirmedSnapshotArtifactCleaner
    {
        public List<SnapshotId> AttemptedIds { get; } = [];

        public async ValueTask DeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct)
        {
            _ = await TryDeleteSnapshotArtifactAsync(snapshot, ct).ConfigureAwait(false);
        }

        public ValueTask<SnapshotArtifactDeletionStatus> TryDeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct)
        {
            AttemptedIds.Add(snapshot.SnapshotId);
            return handler(snapshot, ct);
        }
    }

    private sealed class AsyncDelegateHygieneProbeRunner(
        Func<SandboxInfo, SnapshotOutcome, string, CancellationToken, ValueTask<ChildHygieneProbeResult>> factory)
        : IHygieneProbeRunner
    {
        public ValueTask<ChildHygieneProbeResult> ProbeChildAsync(
            SandboxInfo childSandbox,
            SnapshotOutcome candidateSnapshot,
            string childLabel,
            CancellationToken ct) =>
            factory(childSandbox, candidateSnapshot, childLabel, ct);
    }

    private sealed class StubConfirmedArtifactCleaner(SnapshotArtifactDeletionStatus status) : IConfirmedSnapshotArtifactCleaner
    {
        public List<SnapshotId> AttemptedIds { get; } = [];

        public ValueTask DeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct)
        {
            AttemptedIds.Add(snapshot.SnapshotId);
            return ValueTask.CompletedTask;
        }

        public ValueTask<SnapshotArtifactDeletionStatus> TryDeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct)
        {
            AttemptedIds.Add(snapshot.SnapshotId);
            return ValueTask.FromResult(status);
        }
    }

    private static async Task<string?> QueryRawStampDigestAsync(string dbPath, SnapshotId snapshotId)
    {
        await using var conn = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Pooling = false
        }.ToString());
        await conn.OpenAsync();
        await using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT stamp_digest FROM base_snapshots WHERE snapshot_id = @id;";
        cmd.Parameters.AddWithValue("@id", snapshotId.Value);
        return (string?)await cmd.ExecuteScalarAsync();
    }

    private static HttpResponseMessage JsonResponse(HttpStatusCode statusCode, string json) =>
        new(statusCode)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json")
        };

    private sealed class InlineHttpHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(responder(request));
    }

    // -------------------------------------------------------------------------
    // Helpers & Fakes
    // -------------------------------------------------------------------------

    private static SandboxSnapshotPipeline CreatePipeline(
        ISandboxProvider provider,
        IBaseSnapshotStore? store = null,
        IHygieneProbeRunner? probeRunner = null,
        SnapshotPipelineOptions? options = null,
        TimeProvider? timeProvider = null,
        ISnapshotWarningSink? warningSink = null,
        ISnapshotArtifactCleaner? artifactCleaner = null,
        IEphemeralSandboxRegistry? ephemeralRegistry = null,
        IBuilderDeletionReceiptIssuer? receiptIssuer = null)
    {
        options ??= new SnapshotPipelineOptions();
        timeProvider ??= new FakeTimeProvider(BaseUtc);
        ephemeralRegistry ??= new InMemoryEphemeralSandboxRegistry();
        receiptIssuer ??= new EphemeralDeletionReceiptVerifier(ephemeralRegistry, timeProvider);
        probeRunner ??= new DelegateHygieneProbeRunner((child, _, label) => CleanProbe(child.ExternalId, label));
        var verifier = new SnapshotHygieneVerifier(
            provider,
            probeRunner,
            options.Hygiene,
            receiptIssuer,
            timeProvider,
            ephemeralRegistry: ephemeralRegistry);

        return new SandboxSnapshotPipeline(
            provider,
            store ?? new InMemoryBaseSnapshotStore(),
            verifier,
            options,
            timeProvider,
            warningSink,
            artifactCleaner,
            receiptIssuer,
            ephemeralRegistry: ephemeralRegistry);
    }

    private static void TryDeleteFile(string path)
    {
        try
        {
            if (File.Exists(path))
                File.Delete(path);
        }
        catch
        {
            // Ignore temp cleanup race in test teardown
        }
    }

    private sealed class FakeSandboxProvider : ISandboxProvider
    {
        private readonly TimeProvider _timeProvider;
        private int _instanceCounter;
        private int _snapshotCounter;

        public FakeSandboxProvider(TimeProvider? timeProvider = null)
        {
            _timeProvider = timeProvider ?? TimeProvider.System;
        }

        public string Name => "fake-agent37";

        public SandboxProviderCapabilities Capabilities { get; set; } =
            SandboxProviderCapabilities.Sleep |
            SandboxProviderCapabilities.SnapshotFilesystem |
            SandboxProviderCapabilities.SnapshotFull |
            SandboxProviderCapabilities.IdempotentCreate |
            SandboxProviderCapabilities.FixedRecoveryExec;

        public long NextSnapshotSizeBytes { get; set; } = 4_200_000_000L;
        public Exception? ThrowOnSnapshot { get; set; }

        public List<SandboxCreateRequest> CreateRequests { get; } = [];
        public List<(SandboxExternalId ExternalId, SnapshotMode Mode)> SnapshotCalls { get; } = [];
        public List<(SandboxExternalId ExternalId, DeletionReceiptId Receipt)> DeletedCalls { get; } = [];
        public List<(SandboxExternalId ExternalId, FixedRecoveryAction Action)> RecoveryCalls { get; } = [];

        public Task<SandboxCreateOutcome> CreateAsync(
            SandboxCreateRequest request,
            string idempotencyKey,
            CancellationToken ct)
        {
            CreateRequests.Add(request);
            int seq = Interlocked.Increment(ref _instanceCounter);
            var extId = new SandboxExternalId($"sbx{seq:D6}");
            DateTimeOffset now = _timeProvider.GetUtcNow();

            var info = new SandboxInfo(
                SandboxId: request.SandboxId,
                ExternalId: extId,
                PoolName: request.PoolName,
                RuntimeType: request.RuntimeType,
                Region: request.Region,
                Shape: request.Shape,
                DiskGb: request.DiskGb,
                State: SandboxState.Running,
                StateVersion: 1,
                Generation: JournalGeneration.New(),
                OwnerEpoch: OwnerEpoch.New(),
                AutoSleep: request.AutoSleep,
                IdleTimeoutSeconds: request.IdleTimeoutSeconds,
                AutoWake: request.AutoWake,
                AutoDeleteSeconds: request.AutoDeleteSeconds,
                GuestPort: request.GuestPort,
                CreatedAtUtc: now,
                UpdatedAtUtc: now,
                SourceSnapshotId: request.FromSnapshotId,
                Metadata: request.Metadata);

            return Task.FromResult(SandboxCreateOutcome.Created(
                info,
                idempotencyKey,
                Sha256Digest.Compute(idempotencyKey),
                now));
        }

        public Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct) =>
            Task.FromResult<SandboxInfo?>(null);

        public Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(
            IReadOnlyDictionary<string, string> metadata,
            CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<SandboxInfo>>([]);

        public Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct) =>
            throw new NotSupportedException();

        public Task SleepAsync(SandboxExternalId id, CancellationToken ct) =>
            Task.CompletedTask;

        public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct)
        {
            DeletedCalls.Add((id, receipt));
            return Task.CompletedTask;
        }

        public Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct)
        {
            SnapshotCalls.Add((id, mode));
            if (ThrowOnSnapshot is not null)
                throw ThrowOnSnapshot;

            int seq = Interlocked.Increment(ref _snapshotCounter);
            var snapshotId = new SnapshotId($"snap-{seq:D4}");

            return Task.FromResult(new SnapshotOutcome(
                SnapshotId: snapshotId,
                SourceSandboxExternalId: id,
                Mode: mode,
                RuntimeType: SandboxPoolType.Default,
                Region: "us",
                DiskGb: SandboxDefaults.DefaultDiskGb,
                StoredBytes: NextSnapshotSizeBytes,
                StampDigest: Sha256Digest.Compute(snapshotId.Value),
                CredentialFreeVerified: false,
                CreatedAtUtc: _timeProvider.GetUtcNow(),
                ExternalSnapshotRef: $"noe-base@{seq}"));
        }

        public Task<ExecOutcome> RunFixedRecoveryAsync(
            SandboxExternalId id,
            FixedRecoveryAction action,
            CancellationToken ct)
        {
            RecoveryCalls.Add((id, action));
            return Task.FromResult(new ExecOutcome(
                ExternalId: id,
                Action: action,
                ExitCode: 0,
                StandardOutput: "ok",
                StandardError: string.Empty,
                TimedOut: false,
                Duration: TimeSpan.FromMilliseconds(5),
                CompletedAtUtc: _timeProvider.GetUtcNow()));
        }

        public Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct) =>
            throw new NotSupportedException();
    }

    private sealed class DelegateHygieneProbeRunner : IHygieneProbeRunner
    {
        private readonly Func<SandboxInfo, SnapshotOutcome, string, ChildHygieneProbeResult> _factory;

        public DelegateHygieneProbeRunner(Func<SandboxInfo, SnapshotOutcome, string, ChildHygieneProbeResult> factory)
        {
            _factory = factory;
        }

        public ValueTask<ChildHygieneProbeResult> ProbeChildAsync(
            SandboxInfo childSandbox,
            SnapshotOutcome candidateSnapshot,
            string childLabel,
            CancellationToken ct) =>
            ValueTask.FromResult(_factory(childSandbox, candidateSnapshot, childLabel));
    }

    private sealed class RecordingWarningSink : ISnapshotWarningSink
    {
        public ConcurrentBag<SnapshotBudgetWarning> Bag { get; } = [];
        public List<SnapshotBudgetWarning> Warnings { get; } = [];

        public ValueTask OnSizeBudgetWarningAsync(SnapshotBudgetWarning warning, CancellationToken ct)
        {
            Bag.Add(warning);
            lock (Warnings)
                Warnings.Add(warning);
            return ValueTask.CompletedTask;
        }
    }

    private sealed class RecordingArtifactCleaner : ISnapshotArtifactCleaner
    {
        public List<SnapshotId> DeletedIds { get; } = [];

        public ValueTask DeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct)
        {
            DeletedIds.Add(snapshot.SnapshotId);
            return ValueTask.CompletedTask;
        }
    }
}
