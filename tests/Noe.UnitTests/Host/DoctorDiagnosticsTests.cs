using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Mesh;
using Noe.Contracts.Providers;
using Noe.Contracts.Ui;
using Noe.Data.Backup;
using Noe.Host.Cli.Diagnostics;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Primitives;
using Noe.Sandboxes.StaticHost;

namespace Noe.UnitTests.Host;

public sealed class DoctorDiagnosticsTests : IDisposable
{
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
    private readonly string _root = Path.Combine(Path.GetTempPath(), $"noe-u12d-tests-{Guid.NewGuid():N}");

    public DoctorDiagnosticsTests()
    {
        Directory.CreateDirectory(_root);
    }

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        if (Directory.Exists(_root))
        {
            try
            {
                Directory.Delete(_root, recursive: true);
            }
            catch (IOException)
            {
            }
        }
    }

    [Fact]
    public async Task Doctor_ConfigSchema_PassesValidAndFailsInvalidToml()
    {
        var dir = CreateSubDir("config-schema");
        var validToml = $"""
            [node]
            role = "anchor"
            name = "homelab"
            data_dir = "{EscapeToml(dir)}"
            """;
        var validPath = Path.Combine(dir, "valid.toml");
        await File.WriteAllTextAsync(validPath, validToml);

        var invalidToml = $"""
            [node]
            role = "anchor"
            name = "INVALID_UPPERCASE_NAME"
            data_dir = "{EscapeToml(dir)}"
            """;
        var invalidPath = Path.Combine(dir, "invalid.toml");
        await File.WriteAllTextAsync(invalidPath, invalidToml);

        var doctor = new NoeDoctorService([new ConfigSchemaDoctorProbe()], timeProvider: new FakeTimeProvider(FixedNow));

        var passReport = await doctor.RunAsync(new DoctorRunOptions { ConfigPath = validPath });
        Assert.Equal(DoctorCheckStatus.Pass, passReport.OverallStatus);
        var passCheck = Assert.Single(passReport.Checks);
        Assert.Equal(DoctorCheckIds.ConfigSchema, passCheck.Id);
        Assert.Equal(DoctorCheckStatus.Pass, passCheck.Status);

        var failReport = await doctor.RunAsync(new DoctorRunOptions { ConfigPath = invalidPath });
        Assert.Equal(DoctorCheckStatus.Fail, failReport.OverallStatus);
        var failCheck = Assert.Single(failReport.Checks);
        Assert.Equal(DoctorCheckStatus.Fail, failCheck.Status);
        Assert.NotNull(failCheck.Remediation);
    }

    [Fact]
    public async Task Doctor_SqliteIntegrity_SkipWhenAbsent_PassWhenValid_FailWhenCorrupt()
    {
        var emptyDir = CreateSubDir("sqlite-empty");
        var doctor = new NoeDoctorService([new SqliteIntegrityDoctorProbe()], timeProvider: new FakeTimeProvider(FixedNow));

        var skipReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = CreateMinimalConfig(emptyDir), DataDir = emptyDir });
        Assert.Equal(DoctorCheckStatus.Skip, Assert.Single(skipReport.Checks).Status);

        var validDir = CreateSubDir("sqlite-valid");
        CreateRealSqliteDatabase(Path.Combine(validDir, NoePaths.MainDatabaseFileName), includeEffectsTable: true);
        CreateRealSqliteDatabase(Path.Combine(validDir, NoePaths.StreamDatabaseFileName), includeEffectsTable: false);

        var passReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = CreateMinimalConfig(validDir), DataDir = validDir });
        Assert.Equal(DoctorCheckStatus.Pass, passReport.OverallStatus);
        Assert.Equal(DoctorCheckStatus.Pass, Assert.Single(passReport.Checks).Status);

        var corruptDir = CreateSubDir("sqlite-corrupt");
        await File.WriteAllBytesAsync(Path.Combine(corruptDir, NoePaths.MainDatabaseFileName), "NOT A VALID SQLITE FILE CORRUPT BYTES"u8.ToArray());

        var failReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = CreateMinimalConfig(corruptDir), DataDir = corruptDir });
        Assert.Equal(DoctorCheckStatus.Fail, failReport.OverallStatus);
        var failCheck = Assert.Single(failReport.Checks);
        Assert.Equal(DoctorCheckStatus.Fail, failCheck.Status);
        Assert.Contains("noe restore", failCheck.Remediation!, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Doctor_CertificatesTls_PassValid_WarnExpiringSoon_FailExpiredAndMissingOnPublicSurface()
    {
        var dir = CreateSubDir("certs");
        var time = new FakeTimeProvider(FixedNow);

        var validPfx = CreateSelfSignedPfx(Path.Combine(dir, "valid.pfx"), FixedNow.AddDays(-1), FixedNow.AddDays(60));
        var expiringPfx = CreateSelfSignedPfx(Path.Combine(dir, "expiring.pfx"), FixedNow.AddDays(-10), FixedNow.AddDays(10));
        var expiredPfx = CreateSelfSignedPfx(Path.Combine(dir, "expired.pfx"), FixedNow.AddDays(-30), FixedNow.AddDays(-1));

        var doctor = new NoeDoctorService([new CertificatesTlsDoctorProbe()], timeProvider: time);

        // Valid (> 14d)
        var validConfig = CreateMinimalConfig(dir);
        validConfig.Web.PrivateListen = "https://127.0.0.1:8443";
        validConfig.Web.Certificate = new NoeCertificateConfig { Source = NoeCertificateSource.File, Path = validPfx };
        var passReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = validConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Pass, Assert.Single(passReport.Checks).Status);

        // Expiring <= 14d => Warn
        var warnConfig = CreateMinimalConfig(dir);
        warnConfig.Web.PrivateListen = "https://127.0.0.1:8443";
        warnConfig.Web.Certificate = new NoeCertificateConfig { Source = NoeCertificateSource.File, Path = expiringPfx };
        var warnReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = warnConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Warn, Assert.Single(warnReport.Checks).Status);

        // Expired => Fail
        var expiredConfig = CreateMinimalConfig(dir);
        expiredConfig.Web.PrivateListen = "https://127.0.0.1:8443";
        expiredConfig.Web.Certificate = new NoeCertificateConfig { Source = NoeCertificateSource.File, Path = expiredPfx };
        var expiredReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = expiredConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Fail, Assert.Single(expiredReport.Checks).Status);

        // Missing certificate on public HTTPS surface => Fail
        var publicMissingConfig = CreateMinimalConfig(dir);
        publicMissingConfig.Web.PrivateListen = "https://127.0.0.1:8443";
        publicMissingConfig.Web.PublicListen = "https://127.0.0.1:9443";
        publicMissingConfig.Web.Certificate = new NoeCertificateConfig { Source = NoeCertificateSource.KestrelDefault };
        var missingPublicReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = publicMissingConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Fail, Assert.Single(missingPublicReport.Checks).Status);
    }

    [Fact]
    public async Task Doctor_NetBirdMesh_ChecksPrivateCapabilityAndDeploymentModes()
    {
        var dir = CreateSubDir("netbird");
        var config = CreateMinimalConfig(dir);
        config.Mesh.Deployment = NoeMeshDeployment.CloudByop;

        // CloudByop missing Private capability => Fail
        var missingPrivateProbe = new StubNetBirdProbe(new NetBirdDiagnosticsSnapshot(
            MeshDeploymentMode.CloudByop,
            MeshCapabilities.PublicRoute | MeshCapabilities.UserspaceNetstack,
            HasPrivateCapability: false,
            Connected: true,
            BinaryAvailable: true));
        var failDoctor = new NoeDoctorService([new NetBirdMeshDoctorProbe(netBirdProbe: missingPrivateProbe)], timeProvider: new FakeTimeProvider(FixedNow));
        var failReport = await failDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Fail, Assert.Single(failReport.Checks).Status);

        // SelfHosted with PrivateProxy + binary => Pass
        config.Mesh.Deployment = NoeMeshDeployment.SelfHosted;
        var healthyProbe = new StubNetBirdProbe(new NetBirdDiagnosticsSnapshot(
            MeshDeploymentMode.SelfHosted,
            MeshCapabilities.PrivateProxy | MeshCapabilities.PublicRoute | MeshCapabilities.UserspaceNetstack,
            HasPrivateCapability: true,
            Connected: true,
            BinaryAvailable: true));
        var passDoctor = new NoeDoctorService([new NetBirdMeshDoctorProbe(netBirdProbe: healthyProbe)], timeProvider: new FakeTimeProvider(FixedNow));
        var passReport = await passDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Pass, Assert.Single(passReport.Checks).Status);

        // Direct mode without PrivateProxy, binary checked via IDoctorEnvironmentProbe => Pass when present, Warn when absent
        config.Mesh.Deployment = NoeMeshDeployment.Direct;
        var directEnvPresent = new StubEnvironmentProbe(executables: ["netbird"]);
        var directPassDoctor = new NoeDoctorService([new NetBirdMeshDoctorProbe(environmentProbe: directEnvPresent)], timeProvider: new FakeTimeProvider(FixedNow));
        var directPass = await directPassDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Pass, Assert.Single(directPass.Checks).Status);

        var directEnvMissing = new StubEnvironmentProbe(executables: []);
        var directWarnDoctor = new NoeDoctorService([new NetBirdMeshDoctorProbe(environmentProbe: directEnvMissing)], timeProvider: new FakeTimeProvider(FixedNow));
        var directWarn = await directWarnDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Warn, Assert.Single(directWarn.Checks).Status);
    }

    [Fact]
    public async Task Doctor_Agent37Config_SkipsStaticHostOnly_ValidatesDiskAndPricing()
    {
        var dir = CreateSubDir("agent37");
        var time = new FakeTimeProvider(FixedNow);

        // Skip when StaticHostProvider-only / no creds
        var skipConfig = CreateMinimalConfig(dir);
        var staticOnlyProbe = new StubAgent37Probe(new Agent37DiagnosticsSnapshot(HasAgent37Credentials: false, UsesStaticHostProviderOnly: true));
        var skipDoctor = new NoeDoctorService([new Agent37ConfigDoctorProbe(agent37Probe: staticOnlyProbe)], timeProvider: time);
        var skipReport = await skipDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = skipConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Skip, Assert.Single(skipReport.Checks).Status);

        // Also skip when only StaticHostProvider is registered via ISandboxProvider
        using var httpClient = new HttpClient();
        var staticRegistry = new InMemoryStaticHostRegistry();
        var staticProvider = new StaticHostProvider(staticRegistry, httpClient, new StaticHostProviderOptions());
        var staticProviderDoctor = new NoeDoctorService(
            [new Agent37ConfigDoctorProbe(environmentProbe: new StubEnvironmentProbe(), sandboxProviders: [staticProvider])],
            timeProvider: time);
        var staticProviderReport = await staticProviderDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = skipConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Skip, Assert.Single(staticProviderReport.Checks).Status);

        // Pass with 40 GB default, vm <= 100 GB, $0.08/GB-mo
        var activeProbe = new StubAgent37Probe(new Agent37DiagnosticsSnapshot(HasAgent37Credentials: true, UsesStaticHostProviderOnly: false));
        var validConfig = CreateMinimalConfig(dir);
        validConfig.Sandboxes.Pools =
        [
            new NoeSandboxPoolConfig { Name = "default", RuntimeType = NoeSandboxRuntimeType.Default, DiskGb = 40 },
            new NoeSandboxPoolConfig { Name = "vm", RuntimeType = NoeSandboxRuntimeType.Vm, DiskGb = 100 },
        ];
        var passDoctor = new NoeDoctorService([new Agent37ConfigDoctorProbe(agent37Probe: activeProbe)], timeProvider: time);
        var passReport = await passDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = validConfig, DataDir = dir });
        var passCheck = Assert.Single(passReport.Checks);
        Assert.Equal(DoctorCheckStatus.Pass, passCheck.Status);
        Assert.Equal("$0.08/GB-mo", passCheck.Details!["diskRateUsdPerGbMonth"]);
        Assert.Equal("40", passCheck.Details["defaultDiskGb"]);
        Assert.Equal("100", passCheck.Details["vmMaxDiskGb"]);

        // Fail when vm > 100 GB
        var oversizeConfig = CreateMinimalConfig(dir);
        oversizeConfig.Sandboxes.Pools =
        [
            new NoeSandboxPoolConfig { Name = "vm", RuntimeType = NoeSandboxRuntimeType.Vm, DiskGb = 120 },
        ];
        var failReport = await passDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = oversizeConfig, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Fail, Assert.Single(failReport.Checks).Status);
    }

    [Fact]
    public async Task Doctor_GitHubBranchProtection_FailsWhenNoeAppCanBypass()
    {
        var dir = CreateSubDir("github");
        var config = CreateMinimalConfig(dir);

        // Pass with strict up-to-date or Merge Queue and App NOT in bypass
        var goodProbe = new StubGitHubProtectionProbe(
        [
            new("org/repo-a", "main", IsProtected: true, RequiresStrictUpToDate: true, UsesMergeQueue: false, NoeAppInBypassList: false),
            new("org/repo-b", "main", IsProtected: true, RequiresStrictUpToDate: false, UsesMergeQueue: true, NoeAppInBypassList: false),
        ]);
        var passDoctor = new NoeDoctorService([new GitHubBranchProtectionDoctorProbe(goodProbe)], timeProvider: new FakeTimeProvider(FixedNow));
        Assert.Equal(DoctorCheckStatus.Pass, (await passDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir })).OverallStatus);

        // Fail if Noe App is in bypass list!
        var bypassProbe = new StubGitHubProtectionProbe(
        [
            new("org/repo-a", "main", IsProtected: true, RequiresStrictUpToDate: true, UsesMergeQueue: true, NoeAppInBypassList: true, BypassActors: ["noe-github-app"]),
        ]);
        var failDoctor = new NoeDoctorService([new GitHubBranchProtectionDoctorProbe(bypassProbe)], timeProvider: new FakeTimeProvider(FixedNow));
        var failReport = await failDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        var failCheck = Assert.Single(failReport.Checks);
        Assert.Equal(DoctorCheckStatus.Fail, failCheck.Status);
        Assert.Contains("bypass", failCheck.Summary, StringComparison.OrdinalIgnoreCase);

        // Warn when neither strict up-to-date nor Merge Queue
        var laxProbe = new StubGitHubProtectionProbe(
        [
            new("org/repo-a", "main", IsProtected: true, RequiresStrictUpToDate: false, UsesMergeQueue: false, NoeAppInBypassList: false),
        ]);
        var warnDoctor = new NoeDoctorService([new GitHubBranchProtectionDoctorProbe(laxProbe)], timeProvider: new FakeTimeProvider(FixedNow));
        Assert.Equal(DoctorCheckStatus.Warn, (await warnDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir })).OverallStatus);
    }

    [Fact]
    public async Task Doctor_OrphanedSandboxesPeers_WarnsWithCountsAndIds_NeverDeletes()
    {
        var dir = CreateSubDir("orphans");
        var config = CreateMinimalConfig(dir);

        var orphanProbe = new StubOrphanProbe(new OrphanInventorySnapshot(
            OrphanedSandboxIds: ["sbx-orphan-1", "sbx-orphan-2"],
            OrphanedMeshPeerIds: ["peer-orphan-9"]));

        var doctor = new NoeDoctorService([new OrphanedSandboxesPeersDoctorProbe(orphanProbe)], timeProvider: new FakeTimeProvider(FixedNow));
        var report = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        var check = Assert.Single(report.Checks);

        Assert.Equal(DoctorCheckStatus.Warn, check.Status);
        Assert.Equal("2", check.Details!["orphanedSandboxCount"]);
        Assert.Equal("1", check.Details["orphanedMeshPeerCount"]);
        Assert.Contains("sbx-orphan-1", check.Details["orphanedSandboxIds"], StringComparison.Ordinal);
        Assert.Contains("peer-orphan-9", check.Details["orphanedMeshPeerIds"], StringComparison.Ordinal);
        Assert.Equal("false", check.Details["autoDeleted"]);
    }

    [Fact]
    public async Task Doctor_GoldenImageStaleness_WarnsWhenStaleOrUnpinned_PassesWhenFreshAndPinned()
    {
        var dir = CreateSubDir("golden-image");
        var time = new FakeTimeProvider(FixedNow);
        var config = CreateMinimalConfig(dir);
        var lockPath = Path.Combine(dir, GoldenImageStalenessDoctorProbe.DefaultLockFileName);
        var doctor = new NoeDoctorService([new GoldenImageStalenessDoctorProbe()], timeProvider: time);

        // Fresh + pinned => Pass
        var freshDoc = new ToolchainLockDocument(
            BuiltAtUtc: FixedNow.AddDays(-5),
            PinnedDigest: "sha256:9f41c8a2d1b0e7f3a1c2d4e5f6a7b8c9",
            BaseTag: "base-2026-12-13",
            CredentialFreeVerified: true);
        await File.WriteAllTextAsync(lockPath, JsonSerializer.Serialize(freshDoc, DiagnosticsJsonContext.Default.ToolchainLockDocument));
        var passReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Pass, Assert.Single(passReport.Checks).Status);

        // Stale > 30d => Warn
        var staleDoc = freshDoc with { BuiltAtUtc = FixedNow.AddDays(-45) };
        await File.WriteAllTextAsync(lockPath, JsonSerializer.Serialize(staleDoc, DiagnosticsJsonContext.Default.ToolchainLockDocument));
        var staleReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        var staleCheck = Assert.Single(staleReport.Checks);
        Assert.Equal(DoctorCheckStatus.Warn, staleCheck.Status);
        Assert.Equal("1", staleCheck.Details!["staleCount"]);

        // Unpinned digest => Warn
        var unpinnedDoc = freshDoc with { PinnedDigest = "debian:bookworm-latest" };
        await File.WriteAllTextAsync(lockPath, JsonSerializer.Serialize(unpinnedDoc, DiagnosticsJsonContext.Default.ToolchainLockDocument));
        var unpinnedReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        var unpinnedCheck = Assert.Single(unpinnedReport.Checks);
        Assert.Equal(DoctorCheckStatus.Warn, unpinnedCheck.Status);
        Assert.Equal("1", unpinnedCheck.Details!["unpinnedCount"]);
    }

    [Fact]
    public async Task Doctor_HarnessParity_ChecksAllSevenEntries()
    {
        var dir = CreateSubDir("parity");
        var config = CreateMinimalConfig(dir);

        var allSevenPass = new StubHarnessParityProbe(
        [
            new(HarnessParity.DirectApi, true, "1.0"),
            new(HarnessParity.OpenCodeV1, true, "1.4.0"),
            new(HarnessParity.OpenCodeV2, true, "2.3.1"),
            new(HarnessParity.Codex, true, "0.9.0"),
            new(HarnessParity.ClaudeCode, true, "1.2.0"),
            new(HarnessParity.Antigravity, true, "1.0.0"),
            new(HarnessParity.Pi, true, "0.8.0"),
        ]);

        var passDoctor = new NoeDoctorService([new HarnessParityDoctorProbe(allSevenPass)], timeProvider: new FakeTimeProvider(FixedNow));
        var passReport = await passDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        var passCheck = Assert.Single(passReport.Checks);
        Assert.Equal(DoctorCheckStatus.Pass, passCheck.Status);
        Assert.Equal("7", passCheck.Details!["expectedCount"]);
        Assert.Equal("7", passCheck.Details["passingCount"]);
        foreach (var entry in new[] { "DirectApi", "OpenCodeV1", "OpenCodeV2", "Codex", "ClaudeCode", "Antigravity", "Pi" })
        {
            Assert.Contains(entry, passCheck.Details["entries"], StringComparison.Ordinal);
        }

        // One failing entry => Fail
        var oneFailing = new StubHarnessParityProbe(
        [
            new(HarnessParity.DirectApi, true, "1.0"),
            new(HarnessParity.OpenCodeV1, true, "1.4.0"),
            new(HarnessParity.OpenCodeV2, false, "2.2.0", "background compaction version gate failed"),
            new(HarnessParity.Codex, true, "0.9.0"),
            new(HarnessParity.ClaudeCode, true, "1.2.0"),
            new(HarnessParity.Antigravity, true, "1.0.0"),
            new(HarnessParity.Pi, true, "0.8.0"),
        ]);
        var failDoctor = new NoeDoctorService([new HarnessParityDoctorProbe(oneFailing)], timeProvider: new FakeTimeProvider(FixedNow));
        var failReport = await failDoctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Fail, Assert.Single(failReport.Checks).Status);
    }

    [Fact]
    public async Task Doctor_QuarantineStateAndVaultPlaintextGuard_FailWhenPresent()
    {
        var dir = CreateSubDir("quarantine-vault");
        var config = CreateMinimalConfig(dir);
        var time = new FakeTimeProvider(FixedNow);

        var doctor = new NoeDoctorService(
            [new QuarantineStateDoctorProbe(), new VaultPlaintextGuardDoctorProbe()],
            timeProvider: time);

        // Clean => both Pass
        var cleanReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Pass, cleanReport.OverallStatus);
        Assert.All(cleanReport.Checks, c => Assert.Equal(DoctorCheckStatus.Pass, c.Status));

        // Add quarantine.json => quarantine-state Fails
        var qState = new QuarantineFileDocument(
            RestoreQuarantineState.CurrentSchemaVersion,
            Quarantined: true,
            RestoreQuarantineState.RestoredFromBackupReason,
            BackupGenerationId: "gen-001",
            SourcePeerId: PeerId.New().Value,
            SourceIncarnation: PeerIncarnationId.New().Value,
            NewIncarnation: PeerIncarnationId.New().Value,
            RestoredAtUtc: FixedNow,
            QuarantinedEffectsCount: 2,
            ExternalEffectsDisabled: true,
            AuthorityClaimDisabled: true);
        await File.WriteAllTextAsync(
            Path.Combine(dir, RestoreQuarantineState.QuarantineFileName),
            JsonSerializer.Serialize(qState, DiagnosticsJsonContext.Default.QuarantineFileDocument));

        // Add stray plaintext vault files => vault-plaintext-guard Fails
        await File.WriteAllTextAsync(Path.Combine(dir, "vault.raw.key"), "never-emit-key-bytes");
        Directory.CreateDirectory(Path.Combine(dir, "secrets"));
        await File.WriteAllTextAsync(Path.Combine(dir, "secrets", "master.plaintext"), "never-emit-plaintext");

        var failReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Fail, failReport.OverallStatus);

        var qCheck = failReport.Checks.Single(c => c.Id == DoctorCheckIds.QuarantineState);
        Assert.Equal(DoctorCheckStatus.Fail, qCheck.Status);
        Assert.Equal("true", qCheck.Details!["quarantined"]);

        var vCheck = failReport.Checks.Single(c => c.Id == DoctorCheckIds.VaultPlaintextGuard);
        Assert.Equal(DoctorCheckStatus.Fail, vCheck.Status);
        Assert.Equal("2", vCheck.Details!["offendingCount"]);
        Assert.DoesNotContain("never-emit-key-bytes", vCheck.Summary, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Doctor_AllTwelveBuiltInChecks_AndStrictModeBehavior()
    {
        var dir = CreateSubDir("all-twelve");
        var time = new FakeTimeProvider(FixedNow);
        var config = CreateMinimalConfig(dir);
        config.Web.PrivateListen = "http://127.0.0.1:18443";
        config.Web.PublicListen = null;
        config.Mesh.Deployment = NoeMeshDeployment.Direct;

        CreateRealSqliteDatabase(Path.Combine(dir, NoePaths.MainDatabaseFileName), includeEffectsTable: true);

        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(time);
        services.AddSingleton(config);
        services.AddSingleton(new NoePaths(dir));
        services.AddSingleton<IDoctorEnvironmentProbe>(new StubEnvironmentProbe(executables: ["netbird"]));
        services.AddNoeDiagnostics();
        // Calling AddNoeDiagnostics twice must remain idempotent via TryAddSingleton / TryAddEnumerable
        services.AddNoeDiagnostics();

        using var sp = services.BuildServiceProvider();
        var doctor = sp.GetRequiredService<NoeDoctorService>();

        var report = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(12, report.Checks.Count);
        Assert.Equal(DoctorCheckIds.All, report.Checks.Select(c => c.Id).ToArray());

        // No backup exists yet, so backup-recency-drill warns => OverallStatus is Warn
        Assert.Equal(DoctorCheckStatus.Warn, report.OverallStatus);
        Assert.Equal(0, NoeDoctorService.ComputeExitCode(report, strict: false));
        Assert.Equal(1, NoeDoctorService.ComputeExitCode(report, strict: true));

        // Now create a backup + record passing drill => all active checks pass, OverallStatus == Pass
        var backupService = sp.GetRequiredService<BackupService>();
        var created = await backupService.CreateBackupAsync(new BackupCreateRequest
        {
            SourceDataDir = dir,
            DestinationDir = Path.Combine(dir, "backups"),
        });

        var drillRunner = sp.GetRequiredService<RestoreDrillRunner>();
        var drillReport = await drillRunner.RunDrillAsync(new RestoreDrillRequest
        {
            BackupDir = created.BackupDirectoryPath,
            TempRoot = CreateSubDir("drill-temp"),
        });
        Assert.True(drillReport.Passed);

        var lastDrill = new LastDrillRecord(
            drillReport.DrillId,
            drillReport.BackupGenerationId,
            drillReport.Passed,
            FixedNow,
            drillReport.DurationMs,
            drillReport.VerifiedJournals,
            drillReport.VerifiedAttachments,
            drillReport.QuarantinedEffectsCount,
            drillReport.MintedIncarnation?.Value,
            drillReport.FailureReason);
        await File.WriteAllTextAsync(
            Path.Combine(dir, "backups", LastDrillRecord.FileName),
            JsonSerializer.Serialize(lastDrill, DiagnosticsJsonContext.Default.LastDrillRecord));

        var cleanReport = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        Assert.Equal(DoctorCheckStatus.Pass, cleanReport.OverallStatus);
        Assert.Equal(0, NoeDoctorService.ComputeExitCode(cleanReport, strict: true));
    }

    [Fact]
    public async Task Doctor_SecretRedaction_NeverEmitsTokensApiKeysOrPrivateKeys()
    {
        var dir = CreateSubDir("redaction");
        var config = CreateMinimalConfig(dir);

        const string ghToken = "ghp_1234567890abcdefghijklmnop";
        const string openaiKey = "sk-proj-9876543210zyxwvutsrqponmlk";
        const string agent37Key = "a37_supersecretvalue12345";
        const string bearerToken = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig";
        const string pemKey = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----";

        var leakyProbe = new LeakyTestProbe(ghToken, openaiKey, agent37Key, bearerToken, pemKey);
        var doctor = new NoeDoctorService([leakyProbe], timeProvider: new FakeTimeProvider(FixedNow));

        var report = await doctor.RunAsync(new DoctorRunOptions { ConfigOverride = config, DataDir = dir });
        var json = JsonSerializer.Serialize(report, DiagnosticsJsonContext.Default.DoctorReport);

        Assert.DoesNotContain(ghToken, json, StringComparison.Ordinal);
        Assert.DoesNotContain(openaiKey, json, StringComparison.Ordinal);
        Assert.DoesNotContain(agent37Key, json, StringComparison.Ordinal);
        Assert.DoesNotContain(bearerToken, json, StringComparison.Ordinal);
        Assert.DoesNotContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw", json, StringComparison.Ordinal);
        Assert.DoesNotContain("my-raw-password", json, StringComparison.Ordinal);
        Assert.Contains(DoctorSecretRedactor.RedactedPlaceholder, json, StringComparison.Ordinal);
        // Safe vault reference key is preserved
        Assert.Contains("vault-dns-token", json, StringComparison.Ordinal);
    }

    [Fact]
    public async Task RecoverabilityFactsService_ReturnsExactNineTilesAndAggregatesHealthCounts()
    {
        var dir = CreateSubDir("recoverability-facts");
        var config = CreateMinimalConfig(dir);
        config.Sandboxes.Pools = [new NoeSandboxPoolConfig { Name = "default", DiskGb = 40 }];

        var time = new FakeTimeProvider(FixedNow);
        var source = new StubRecoverabilityFactsSource(new RecoverabilityFactsSnapshot
        {
            JournalAck = new(LagBytes: 0, ArchiveRevision: 482, AllFlushed: true),
            CheckpointGaps = new(GapCount: 0),
            DeletionEligibility = new(BlockedCount: 1, EligibleCount: 2, BlockingReasons: ["sbx-us-01 — 6 active threads"]),
            UncertainEffects = new(UnknownCount: 2),
            MeshSyncAge = new(MaxSyncAgeSeconds: 19, AllCursorsPastWatermark: true),
            Authority = new(NoeAuthorityMode.Anchor, "homelab", Term: 14, Healthy: true, PendingAuthorityCommands: 0),
            BackupsAndDrills = new(LastBackupAtUtc: FixedNow.AddDays(-2), BackupCount: 3, LastDrillAtUtc: FixedNow.AddDays(-2), LastDrillPassed: true),
            ProviderImageCompat = new(PassingCount: 6, TotalCount: 7, BaseSnapshotTag: "base-2026-12-15"),
            Agent37NativeBackups = new(NightlyCount: 7, ManualCount: 1, Enabled: true),
        });

        var service = new RecoverabilityFactsService(
            config: config,
            paths: new NoePaths(dir),
            factsSource: source,
            timeProvider: time);

        var report = await service.GetFactsAsync();

        Assert.Equal(9, report.Tiles.Count);
        Assert.Equal(RecoverabilityTileKeys.All, report.Tiles.Select(t => t.Key).ToArray());

        Assert.Equal(
            [
                "Last durable journal ack",
                "Unreplicated & checkpoint gaps",
                "Deletion eligibility",
                "Uncertain external effects",
                "Mesh sync age",
                "Authority",
                "Backups & drills",
                "Provider & image compat",
                "Agent 37 native backups",
            ],
            report.Tiles.Select(t => t.Title).ToArray());

        // Expected health distribution:
        // Healthy: journal-ack, checkpoint-gaps, mesh-sync-age, authority, backups-drills (5)
        // Info: deletion-eligibility, agent37-native-backups (2)
        // Warning: uncertain-effects (1)
        // Critical: provider-image-compat (6/7 pass) (1)
        Assert.Equal(5, report.HealthyCount);
        Assert.Equal(1, report.WarningCount);
        Assert.Equal(1, report.CriticalCount);
        Assert.Equal(2, report.InfoCount);
        Assert.Equal(9, report.HealthyCount + report.WarningCount + report.CriticalCount + report.InfoCount);

        var uncertainTile = report.Tiles.Single(t => t.Key == RecoverabilityTileKeys.UncertainEffects);
        Assert.Equal("Reconcile", uncertainTile.ActionLabel);
        Assert.Equal("/cmd/recoverability/reconcile", uncertainTile.ActionEndpoint);

        var projections = report.ToProjections();
        Assert.Equal(9, projections.Count);
    }

    [Fact]
    public async Task Cli_BackupListVerifyDrillRestore_EndToEndAgainstRealSqliteDb_AndFailClosedNonEmptyTarget()
    {
        var sourceDir = CreateSubDir("cli-source");
        var backupRoot = CreateSubDir("cli-backups");
        var restoreEmptyDir = Path.Combine(_root, "cli-restore-empty");
        var restoreNonEmptyDir = CreateSubDir("cli-restore-nonempty");
        await File.WriteAllTextAsync(Path.Combine(restoreNonEmptyDir, "existing.txt"), "do-not-overwrite");

        CreateRealSqliteDatabase(Path.Combine(sourceDir, NoePaths.MainDatabaseFileName), includeEffectsTable: true);
        CreateRealSqliteDatabase(Path.Combine(sourceDir, NoePaths.StreamDatabaseFileName), includeEffectsTable: false);

        var time = new FakeTimeProvider(FixedNow);
        var backupService = new BackupService(timeProvider: time);
        var restoreService = new RestoreService(backupService, timeProvider: time);
        var drillRunner = new RestoreDrillRunner(restoreService, timeProvider: time);

        // 1. backup create --json
        var (createCode, createOut, createErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["backup", "create", "--data-dir", sourceDir, "--output", backupRoot, "--include-stream", "--json"]);
        Assert.Equal(0, createCode);
        Assert.Equal(string.Empty, createErr);
        var created = JsonSerializer.Deserialize(createOut, DiagnosticsJsonContext.Default.BackupCreateCliOutput);
        Assert.NotNull(created);
        Assert.True(created.IncludesStreamDb);
        Assert.True(Directory.Exists(created.BackupDirectoryPath));

        // 2. backup list --json
        var (listCode, listOut, listErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["backup", "list", "--dir", backupRoot, "--json"]);
        Assert.Equal(0, listCode);
        Assert.Equal(string.Empty, listErr);
        var listed = JsonSerializer.Deserialize(listOut, DiagnosticsJsonContext.Default.BackupListCliOutput);
        Assert.NotNull(listed);
        Assert.Equal(1, listed.Count);
        Assert.Equal(created.GenerationId, listed.Backups[0].GenerationId);

        // 3. backup verify --json
        var (verifyCode, verifyOut, verifyErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["backup", "verify", "--path", created.BackupDirectoryPath, "--json"]);
        Assert.Equal(0, verifyCode);
        Assert.Equal(string.Empty, verifyErr);
        var verified = JsonSerializer.Deserialize(verifyOut, DiagnosticsJsonContext.Default.BackupVerifyCliOutput);
        Assert.NotNull(verified);
        Assert.True(verified.IsValid);
        Assert.Empty(verified.Errors);

        // 4. drill --dir --json (automatically selects newest backup and writes last-drill.json)
        var (drillCode, drillOut, drillErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["drill", "--dir", backupRoot, "--json"]);
        Assert.Equal(0, drillCode);
        Assert.Equal(string.Empty, drillErr);
        var drilled = JsonSerializer.Deserialize(drillOut, DiagnosticsJsonContext.Default.DrillCliOutput);
        Assert.NotNull(drilled);
        Assert.True(drilled.Passed);
        Assert.Equal(created.GenerationId, drilled.BackupGenerationId);
        Assert.NotNull(drilled.MintedIncarnation);
        Assert.NotEqual(created.SourceIncarnation, drilled.MintedIncarnation);
        Assert.True(File.Exists(Path.Combine(backupRoot, LastDrillRecord.FileName)));

        // 4b. drill --from --json (explicit backup directory)
        var (drillFromCode, drillFromOut, drillFromErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["drill", "--from", created.BackupDirectoryPath, "--json"]);
        Assert.Equal(0, drillFromCode);
        Assert.Equal(string.Empty, drillFromErr);
        var drilledFrom = JsonSerializer.Deserialize(drillFromOut, DiagnosticsJsonContext.Default.DrillCliOutput);
        Assert.NotNull(drilledFrom);
        Assert.True(drilledFrom.Passed);
        Assert.Equal(created.GenerationId, drilledFrom.BackupGenerationId);

        // 5. Fail-closed restore into non-empty target directory
        var (nonEmptyCode, _, nonEmptyErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["restore", "--from", created.BackupDirectoryPath, "--target", restoreNonEmptyDir]);
        Assert.Equal(1, nonEmptyCode);
        Assert.Contains("empty", nonEmptyErr, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("do-not-overwrite", await File.ReadAllTextAsync(Path.Combine(restoreNonEmptyDir, "existing.txt")));

        // 6. Successful restore into empty target directory (text output verifies quarantine notice + fresh incarnation)
        var (restoreTextCode, restoreTextOut, restoreTextErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["restore", "--from", created.BackupDirectoryPath, "--target", restoreEmptyDir]);
        Assert.Equal(0, restoreTextCode);
        Assert.Equal(string.Empty, restoreTextErr);
        Assert.Contains("QUARANTINE MODE ACTIVE", restoreTextOut, StringComparison.Ordinal);
        Assert.Contains("Fresh incarnation:", restoreTextOut, StringComparison.Ordinal);
        Assert.True(File.Exists(Path.Combine(restoreEmptyDir, RestoreQuarantineState.QuarantineFileName)));

        // 7. Restore --json into another empty directory
        var restoreJsonDir = Path.Combine(_root, "cli-restore-json");
        var (restoreJsonCode, restoreJsonOut, restoreJsonErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["restore", "--from", created.BackupDirectoryPath, "--target", restoreJsonDir, "--json"]);
        Assert.Equal(0, restoreJsonCode);
        Assert.Equal(string.Empty, restoreJsonErr);
        var restoredDto = JsonSerializer.Deserialize(restoreJsonOut, DiagnosticsJsonContext.Default.RestoreCliOutput);
        Assert.NotNull(restoredDto);
        Assert.True(restoredDto.Quarantined);
        Assert.True(restoredDto.IntegrityCheckPassed);
        Assert.NotEqual(restoredDto.SourceIncarnation, restoredDto.NewIncarnation);
        Assert.Equal(1, restoredDto.QuarantinedEffectsCount);

        // 8. noe doctor --json against restored directory reports quarantine-state Fail!
        var (doctorCode, doctorOut, doctorErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(restoreJsonDir), time,
            ["doctor", "--data-dir", restoreJsonDir, "--json"]);
        Assert.Equal(1, doctorCode);
        Assert.Equal(string.Empty, doctorErr);
        var doctorReport = JsonSerializer.Deserialize(doctorOut, DiagnosticsJsonContext.Default.DoctorReport);
        Assert.NotNull(doctorReport);
        Assert.Equal(DoctorCheckStatus.Fail, doctorReport.OverallStatus);
        var qCheck = doctorReport.Checks.Single(c => c.Id == DoctorCheckIds.QuarantineState);
        Assert.Equal(DoctorCheckStatus.Fail, qCheck.Status);

        // 9. noe doctor --config --data-dir --strict via XenoAtom.CommandLine fails on Warn (no backup under sourceDir/backups)
        var tomlPath = Path.Combine(sourceDir, "noe.toml");
        await File.WriteAllTextAsync(tomlPath, $"""
            [node]
            role = "anchor"
            name = "cli-anchor"
            data_dir = "{EscapeToml(sourceDir)}"

            [web]
            private_listen = "http://127.0.0.1:18443"
            public_listen = ""

            [mesh]
            deployment = "direct"
            """);

        var (nonStrictCode, _, _) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["doctor", "--config", tomlPath, "--data-dir", sourceDir]);
        Assert.Equal(0, nonStrictCode);

        var (strictCode, strictOut, strictErr) = await RunCliAsync(
            backupService, restoreService, drillRunner, new NoePaths(sourceDir), time,
            ["doctor", "--config", tomlPath, "--data-dir", sourceDir, "--strict", "--json"]);
        Assert.Equal(1, strictCode);
        Assert.Equal(string.Empty, strictErr);
        var strictReport = JsonSerializer.Deserialize(strictOut, DiagnosticsJsonContext.Default.DoctorReport);
        Assert.NotNull(strictReport);
        Assert.Equal(DoctorCheckStatus.Warn, strictReport.OverallStatus);
    }

    [Fact]
    public async Task Endpoints_MapNoeDiagnosticsEndpoints_ServesRecoverabilityAndDoctorJsonOnPrivateListenerOnly()
    {
        var home = CreateSubDir("endpoints-home");
        CreateRealSqliteDatabase(Path.Combine(home, NoePaths.MainDatabaseFileName), includeEffectsTable: true);

        var config = CreateMinimalConfig(home);
        config.Node.Name = "diag-anchor";
        config.Web.PrivateListen = "http://127.0.0.1:0";
        config.Web.PublicListen = "http://127.0.0.1:0";
        config.Web.LoopbackPort = 0;
        config.Telemetry.Enabled = false;

        await using var app = NoeHostBuilder.CreateWebApplication([], config, services =>
        {
            services.AddSingleton<TimeProvider>(new FakeTimeProvider(FixedNow));
            services.AddSingleton<IDoctorEnvironmentProbe>(new StubEnvironmentProbe(executables: ["netbird"]));
            services.AddNoeDiagnostics();
        });

        app.MapNoeDiagnosticsEndpoints();
        await app.StartAsync();

        try
        {
            var addresses = app.Services.GetRequiredService<IServer>()
                .Features.Get<IServerAddressesFeature>()!
                .Addresses.ToArray();
            Assert.Equal(2, addresses.Length);

            using var http = new HttpClient();
            string? privateAddress = null;
            string? publicAddress = null;

            foreach (var addr in addresses)
            {
                using var probe = await http.GetAsync(addr + NoeHostBuilder.LivenessPath);
                if (probe.StatusCode == HttpStatusCode.OK)
                {
                    privateAddress = addr;
                }
                else
                {
                    publicAddress = addr;
                }
            }

            Assert.NotNull(privateAddress);
            Assert.NotNull(publicAddress);

            // Private listener serves /api/diagnostics/recoverability with all 9 tiles
            using var recResponse = await http.GetAsync(privateAddress + NoeDiagnosticsEndpoints.RecoverabilityPath);
            Assert.Equal(HttpStatusCode.OK, recResponse.StatusCode);
            Assert.Equal("no-store", recResponse.Headers.CacheControl?.ToString());
            var recJson = await recResponse.Content.ReadAsStringAsync();
            var recReport = JsonSerializer.Deserialize(recJson, DiagnosticsJsonContext.Default.RecoverabilityFactsReport);
            Assert.NotNull(recReport);
            Assert.Equal(9, recReport.Tiles.Count);
            Assert.Equal(RecoverabilityTileKeys.All, recReport.Tiles.Select(t => t.Key).ToArray());
            Assert.Equal("diag-anchor", recReport.NodeName);

            // Private listener serves /api/diagnostics/doctor with all 12 checks
            using var docResponse = await http.GetAsync(privateAddress + NoeDiagnosticsEndpoints.DoctorPath);
            Assert.Equal(HttpStatusCode.OK, docResponse.StatusCode);
            var docJson = await docResponse.Content.ReadAsStringAsync();
            var docReport = JsonSerializer.Deserialize(docJson, DiagnosticsJsonContext.Default.DoctorReport);
            Assert.NotNull(docReport);
            Assert.Equal(12, docReport.Checks.Count);

            // Public listener must NEVER serve /api/diagnostics/*
            using var pubRec = await http.GetAsync(publicAddress + NoeDiagnosticsEndpoints.RecoverabilityPath);
            Assert.Equal(HttpStatusCode.NotFound, pubRec.StatusCode);

            using var pubDoc = await http.GetAsync(publicAddress + NoeDiagnosticsEndpoints.DoctorPath);
            Assert.Equal(HttpStatusCode.NotFound, pubDoc.StatusCode);
        }
        finally
        {
            await app.StopAsync();
        }
    }

    private string CreateSubDir(string name)
    {
        var path = Path.Combine(_root, name);
        Directory.CreateDirectory(path);
        return path;
    }

    private static string EscapeToml(string path) => path.Replace("\\", "\\\\");

    private static NoeConfig CreateMinimalConfig(string dataDir) => new()
    {
        Node = new NoeNodeConfig
        {
            Role = NoeNodeRole.Anchor,
            Name = "test-anchor",
            DataDir = dataDir,
        },
        Web = new NoeWebConfig
        {
            PrivateListen = "http://127.0.0.1:18443",
            PublicListen = null,
            LoopbackPort = 0,
        },
        Mesh = new NoeMeshConfig
        {
            Provider = NoeMeshProvider.NetBird,
            Deployment = NoeMeshDeployment.Direct,
        },
        Telemetry = new NoeTelemetryConfig
        {
            Enabled = false,
        },
    };

    private static void CreateRealSqliteDatabase(string path, bool includeEffectsTable)
    {
        var cs = new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadWriteCreate,
            Pooling = false,
        }.ToString();

        using var conn = new SqliteConnection(cs);
        conn.Open();

        using var cmd = conn.CreateCommand();
        cmd.CommandText = includeEffectsTable
            ? """
              PRAGMA journal_mode = WAL;
              CREATE TABLE IF NOT EXISTS metadata (k TEXT PRIMARY KEY, v TEXT NOT NULL);
              INSERT OR REPLACE INTO metadata (k, v) VALUES ('schema', '1');
              CREATE TABLE IF NOT EXISTS effects (
                  effect_id TEXT PRIMARY KEY,
                  effect_state TEXT NOT NULL,
                  updated_at TEXT NOT NULL
              );
              INSERT OR REPLACE INTO effects (effect_id, effect_state, updated_at)
              VALUES ('eff-1', 'dispatched', '2026-12-18T11:00:00Z');
              INSERT OR REPLACE INTO effects (effect_id, effect_state, updated_at)
              VALUES ('eff-2', 'confirmed', '2026-12-18T10:00:00Z');
              """
            : """
              PRAGMA journal_mode = WAL;
              CREATE TABLE IF NOT EXISTS stream_events (id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL);
              INSERT INTO stream_events (payload) VALUES ('hello');
              """;
        cmd.ExecuteNonQuery();
    }

    private static string CreateSelfSignedPfx(string pfxPath, DateTimeOffset notBefore, DateTimeOffset notAfter)
    {
        using var rsa = RSA.Create(2048);
        var req = new CertificateRequest("CN=noe-test.local", rsa, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        using var cert = req.CreateSelfSigned(notBefore, notAfter);
        var bytes = cert.Export(X509ContentType.Pfx);
        File.WriteAllBytes(pfxPath, bytes);
        return pfxPath;
    }

    private static async Task<(int ExitCode, string Stdout, string Stderr)> RunCliAsync(
        BackupService backupService,
        RestoreService restoreService,
        RestoreDrillRunner drillRunner,
        NoePaths paths,
        TimeProvider timeProvider,
        string[] args)
    {
        using var stdout = new StringWriter();
        using var stderr = new StringWriter();

        var doctor = new NoeDoctorService(
            BuiltInDoctorProbes.CreateAll(
                backupService: backupService,
                environmentProbe: new StubEnvironmentProbe(executables: ["netbird"])),
            defaultConfig: CreateMinimalConfig(paths.Root),
            defaultPaths: paths,
            timeProvider: timeProvider);

        var runner = new DiagnosticsCliRunner(
            stdout,
            stderr,
            doctorService: doctor,
            backupService: backupService,
            restoreService: restoreService,
            drillRunner: drillRunner,
            defaultPaths: paths);

        var exitCode = await runner.RunAsync(args);
        return (exitCode, stdout.ToString().Trim(), stderr.ToString().Trim());
    }

    private sealed class StubEnvironmentProbe : IDoctorEnvironmentProbe
    {
        private readonly HashSet<string> _executables;
        private readonly Dictionary<string, string> _env;

        public StubEnvironmentProbe(IEnumerable<string>? executables = null, IDictionary<string, string>? env = null)
        {
            _executables = new HashSet<string>(executables ?? [], StringComparer.OrdinalIgnoreCase);
            _env = env is null ? new(StringComparer.Ordinal) : new(env, StringComparer.Ordinal);
        }

        public ValueTask<bool> IsExecutableAvailableAsync(string executableName, CancellationToken ct = default) =>
            ValueTask.FromResult(_executables.Contains(executableName));

        public string? GetEnvironmentVariable(string name) =>
            _env.TryGetValue(name, out var value) ? value : null;
    }

    private sealed class StubNetBirdProbe(NetBirdDiagnosticsSnapshot snapshot) : INetBirdDiagnosticsProbe
    {
        public ValueTask<NetBirdDiagnosticsSnapshot?> ProbeAsync(NoeMeshConfig meshConfig, CancellationToken ct = default) =>
            ValueTask.FromResult<NetBirdDiagnosticsSnapshot?>(snapshot);
    }

    private sealed class StubAgent37Probe(Agent37DiagnosticsSnapshot snapshot) : IAgent37DiagnosticsProbe
    {
        public ValueTask<Agent37DiagnosticsSnapshot> ProbeAsync(NoeConfig config, CancellationToken ct = default) =>
            ValueTask.FromResult(snapshot);
    }

    private sealed class StubGitHubProtectionProbe(IReadOnlyList<GitHubBranchProtectionSnapshot> snapshots) : IGitHubProtectionProbe
    {
        public ValueTask<IReadOnlyList<GitHubBranchProtectionSnapshot>> GetBranchProtectionsAsync(CancellationToken ct = default) =>
            ValueTask.FromResult(snapshots);
    }

    private sealed class StubOrphanProbe(OrphanInventorySnapshot snapshot) : IOrphanInventoryProbe
    {
        public ValueTask<OrphanInventorySnapshot> ScanOrphansAsync(CancellationToken ct = default) =>
            ValueTask.FromResult(snapshot);
    }

    private sealed class StubHarnessParityProbe(IReadOnlyList<HarnessParityProbeEntry> entries) : IHarnessParityProbe
    {
        public ValueTask<IReadOnlyList<HarnessParityProbeEntry>> GetParityStatusAsync(CancellationToken ct = default) =>
            ValueTask.FromResult(entries);
    }

    private sealed class StubRecoverabilityFactsSource(RecoverabilityFactsSnapshot snapshot) : IRecoverabilityFactsSource
    {
        public ValueTask<RecoverabilityFactsSnapshot> ReadSnapshotAsync(CancellationToken ct = default) =>
            ValueTask.FromResult(snapshot);
    }

    private sealed class LeakyTestProbe(string ghToken, string openaiKey, string agent37Key, string bearerToken, string pemKey) : INoeDoctorProbe
    {
        public string Id => "leaky-test";
        public string Category => "test";
        public string Title => "Leaky Test Probe";

        public ValueTask<DoctorCheckResult> RunAsync(DoctorCheckContext context, CancellationToken ct = default)
        {
            var details = new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["api_key"] = openaiKey,
                ["token"] = ghToken,
                ["secret"] = "my-raw-password",
                ["token_secret_ref"] = "vault-dns-token",
                ["raw_note"] = $"Authorization: Bearer {bearerToken} key={agent37Key}",
            };

            return ValueTask.FromResult(new DoctorCheckResult(
                Id,
                Category,
                Title,
                DoctorCheckStatus.Warn,
                $"Leaked {ghToken} and {openaiKey} and {agent37Key} and Bearer {bearerToken}",
                $"Do not expose {pemKey}",
                1,
                details));
        }
    }
}
