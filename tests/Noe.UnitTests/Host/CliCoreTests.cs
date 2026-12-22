using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Host.Cli.Core;
using Noe.Host.Config;
using Noe.Primitives;
using XenoAtom.CommandLine;

namespace Noe.UnitTests.Host;

[Collection("ConsoleStreams")]
public sealed class CliCoreTests : IDisposable
{
    private readonly string _tempRoot;
    private readonly FakeTimeProvider _time = new(new DateTimeOffset(2026, 12, 18, 18, 0, 0, TimeSpan.Zero));

    public CliCoreTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), "noe-cli-core-tests-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_tempRoot);
    }

    public void Dispose()
    {
        if (Directory.Exists(_tempRoot))
        {
            Directory.Delete(_tempRoot, recursive: true);
        }
    }

    // -------------------------------------------------------------------------
    // init
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Init_CreatesDirectoriesAndValidTomlWithOwnerOnlyPermissions()
    {
        var dataDir = Path.Combine(_tempRoot, "node-init");
        var harness = CreateHarness(defaultDataDir: dataDir);

        var exitCode = await harness.RunAsync(
            "init",
            "--data-dir", dataDir,
            "--role", "anchor",
            "--authority-mode", "a",
            "--mesh", "cloud-byop",
            "--port", "8420",
            "--public-port", "8421",
            "--json");

        Assert.Equal(NoeCliExitCodes.Success, exitCode);
        Assert.Equal(string.Empty, harness.Stderr);

        var paths = new NoePaths(dataDir);
        Assert.True(File.Exists(paths.ConfigFile));
        foreach (var dir in paths.Directories)
        {
            Assert.True(Directory.Exists(dir), $"Expected directory '{dir}' to exist.");
            if (!OperatingSystem.IsWindows())
            {
                var mode = File.GetUnixFileMode(dir);
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute, mode);
            }
        }

        // Round-trip via NoeConfigLoader & NoeConfigValidator.
        var loaded = new NoeConfigLoader(_ => null, _tempRoot).Load(paths.ConfigFile);
        Assert.True(loaded.IsValid, string.Join(Environment.NewLine, loaded.Errors));
        Assert.Equal(NoeNodeRole.Anchor, loaded.Config.Node.Role);
        Assert.Equal(NoeAuthorityMode.Anchor, loaded.Config.Authority.Mode);
        Assert.Equal(NoeMeshDeployment.CloudByop, loaded.Config.Mesh.Deployment);
        Assert.Equal("https://0.0.0.0:8420", loaded.Config.Web.PrivateListen);
        Assert.Equal("https://0.0.0.0:8421", loaded.Config.Web.PublicListen);

        using var doc = JsonDocument.Parse(harness.Stdout);
        Assert.Equal("anchor", doc.RootElement.GetProperty("role").GetString());
        Assert.Equal("anchor", doc.RootElement.GetProperty("authorityMode").GetString());
        Assert.Equal("cloud-byop", doc.RootElement.GetProperty("meshDeployment").GetString());
        Assert.False(doc.RootElement.GetProperty("singleUse").GetBoolean());
        Assert.Equal(string.Empty, doc.RootElement.GetProperty("bootstrapId").GetString());
        Assert.Contains("noe auth create-owner", doc.RootElement.GetProperty("bootstrapHint").GetString());
        Assert.False(doc.RootElement.GetProperty("overwritten").GetBoolean());
    }

    [Fact]
    public async Task Init_RefusesOverwriteWithoutForceAndSucceedsWithForce()
    {
        var dataDir = Path.Combine(_tempRoot, "node-overwrite");
        var first = CreateHarness(defaultDataDir: dataDir);
        Assert.Equal(NoeCliExitCodes.Success, await first.RunAsync("init", "--data-dir", dataDir, "--role", "anchor"));

        var configPath = Path.Combine(dataDir, NoePaths.ConfigFileName);
        var originalContent = await File.ReadAllTextAsync(configPath);

        var second = CreateHarness(defaultDataDir: dataDir);
        var refused = await second.RunAsync("init", "--data-dir", dataDir, "--role", "worker");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, refused);
        Assert.Contains("--force", second.Stderr, StringComparison.Ordinal);
        Assert.Equal(originalContent, await File.ReadAllTextAsync(configPath));

        var third = CreateHarness(defaultDataDir: dataDir);
        var forced = await third.RunAsync("init", "--data-dir", dataDir, "--role", "worker", "--mesh", "direct", "--force", "--json");
        Assert.Equal(NoeCliExitCodes.Success, forced);

        using var doc = JsonDocument.Parse(third.Stdout);
        Assert.Equal("worker", doc.RootElement.GetProperty("role").GetString());
        Assert.True(doc.RootElement.GetProperty("overwritten").GetBoolean());

        var loaded = new NoeConfigLoader(_ => null, _tempRoot).Load(configPath);
        Assert.True(loaded.IsValid);
        Assert.Equal(NoeNodeRole.Worker, loaded.Config.Node.Role);
        Assert.Equal(NoeMeshDeployment.Direct, loaded.Config.Mesh.Deployment);
    }

    [Fact]
    public async Task Init_ModeBWithThreeVotersSucceeds_AndWithoutVotersFailsValidation()
    {
        var dirInvalid = Path.Combine(_tempRoot, "mode-b-invalid");
        var h1 = CreateHarness(defaultDataDir: dirInvalid);
        var rcInvalid = await h1.RunAsync("init", "--data-dir", dirInvalid, "--authority-mode", "b");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcInvalid);
        Assert.Contains("3 or 5 voters", h1.Stderr, StringComparison.Ordinal);
        Assert.False(File.Exists(Path.Combine(dirInvalid, NoePaths.ConfigFileName)));

        var dirValid = Path.Combine(_tempRoot, "mode-b-valid");
        var h2 = CreateHarness(defaultDataDir: dirValid);
        var rcValid = await h2.RunAsync(
            "init",
            "--data-dir", dirValid,
            "--authority-mode", "b",
            "--voters", "homelab,laptop,nas",
            "--mesh", "self-hosted");
        Assert.Equal(NoeCliExitCodes.Success, rcValid);

        var loaded = new NoeConfigLoader(_ => null, _tempRoot).Load(Path.Combine(dirValid, NoePaths.ConfigFileName));
        Assert.True(loaded.IsValid);
        Assert.Equal(NoeAuthorityMode.Quorum, loaded.Config.Authority.Mode);
        Assert.Equal(["homelab", "laptop", "nas"], loaded.Config.Authority.Voters);
    }

    [Theory]
    [InlineData("--role", "superadmin")]
    [InlineData("--authority-mode", "c")]
    [InlineData("--mesh", "wireguard")]
    [InlineData("--port", "0")]
    [InlineData("--port", "70000")]
    [InlineData("--public-port", "8420")]
    public async Task Init_RejectsInvalidOptionsWithExitCode2(string option, string value)
    {
        var dataDir = Path.Combine(_tempRoot, "init-bad-" + Guid.NewGuid().ToString("N"));
        var harness = CreateHarness(defaultDataDir: dataDir);

        var rc = await harness.RunAsync("init", "--data-dir", dataDir, option, value);

        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rc);
        Assert.False(string.IsNullOrWhiteSpace(harness.Stderr));
        Assert.False(File.Exists(Path.Combine(dataDir, NoePaths.ConfigFileName)));
    }

    // -------------------------------------------------------------------------
    // join
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Join_ReadsTokenFromStdinWithoutWarningAndNeverEchoesToken()
    {
        const string secretToken = "noe_setup_SUPER_SECRET_TOKEN_987654321";
        var harness = CreateHarness(stdin: secretToken + "\n");

        var rc = await harness.RunAsync(
            "join",
            "--token-stdin",
            "--anchor", "https://noe.example.dev:8443",
            "--role", "desktop",
            "--name", "dev-laptop",
            "--json");

        Assert.Equal(NoeCliExitCodes.Success, rc);
        Assert.Equal(string.Empty, harness.Stderr);
        Assert.DoesNotContain(secretToken, harness.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secretToken, harness.Stderr, StringComparison.Ordinal);

        Assert.NotNull(harness.JoinCoordinator.LastRequest);
        Assert.Equal(secretToken, harness.JoinCoordinator.LastRequest!.Token);
        Assert.True(harness.JoinCoordinator.LastRequest.FromStdin);
        Assert.Equal(NoeNodeRole.Desktop, harness.JoinCoordinator.LastRequest.Role);
        Assert.Equal("dev-laptop", harness.JoinCoordinator.LastRequest.NodeName);
        Assert.DoesNotContain(secretToken, harness.JoinCoordinator.LastRequest.ToString(), StringComparison.Ordinal);

        using var doc = JsonDocument.Parse(harness.Stdout);
        Assert.True(doc.RootElement.GetProperty("success").GetBoolean());
        Assert.Equal("desktop", doc.RootElement.GetProperty("role").GetString());
    }

    [Fact]
    public async Task Join_WarnsOnTokenArgvAndScrubsTokenFromAllOutput()
    {
        const string secretToken = "noe_invite_CLI_ARGV_SECRET_ABC123";
        var harness = CreateHarness();
        // Simulate a buggy coordinator that includes the raw token in its response message.
        harness.JoinCoordinator.MessageOverride = $"Joined using {secretToken}";

        var rc = await harness.RunAsync(
            "join",
            "--token", secretToken,
            "--anchor", "https://noe.example.dev:8443",
            "--role", "worker",
            "--json");

        Assert.Equal(NoeCliExitCodes.Success, rc);
        Assert.Contains("Warning:", harness.Stderr, StringComparison.Ordinal);
        Assert.Contains("--token-stdin", harness.Stderr, StringComparison.Ordinal);
        Assert.DoesNotContain(secretToken, harness.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secretToken, harness.Stderr, StringComparison.Ordinal);
        using var doc = JsonDocument.Parse(harness.Stdout);
        Assert.Equal("Joined using <redacted>", doc.RootElement.GetProperty("message").GetString());
    }

    [Fact]
    public async Task Join_RejectsMissingTokenBothTokenFlagsInvalidRoleAndInvalidAnchor()
    {
        var hMissing = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hMissing.RunAsync("join", "--anchor", "https://noe.example.dev"));

        var hBoth = CreateHarness(stdin: "tok");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hBoth.RunAsync("join", "--token", "tok", "--token-stdin"));

        var hAnchorRole = CreateHarness(stdin: "tok");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hAnchorRole.RunAsync("join", "--token-stdin", "--role", "anchor"));

        var hBadUrl = CreateHarness(stdin: "tok");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hBadUrl.RunAsync("join", "--token-stdin", "--anchor", "ftp://bad.example"));
    }

    // -------------------------------------------------------------------------
    // up & --demo loopback security invariant
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData(null, "127.0.0.1")]
    [InlineData("127.0.0.1", "127.0.0.1")]
    [InlineData("::1", "[::1]")]
    [InlineData("[::1]", "[::1]")]
    [InlineData("localhost", "localhost")]
    public async Task Up_DemoAllowsLoopbackBindsAndSynthesizesOptionsWithoutConfig(string? bind, string expectedBind)
    {
        var dataDir = Path.Combine(_tempRoot, "demo-ok-" + Guid.NewGuid().ToString("N"));
        var harness = CreateHarness(defaultDataDir: dataDir);
        var args = new List<string> { "up", "--demo", "--data-dir", dataDir, "--port", "8450", "--foreground", "--no-pid-file" };
        if (bind is not null)
        {
            args.Add("--bind");
            args.Add(bind);
        }

        var rc = await harness.RunAsync([.. args]);

        Assert.Equal(NoeCliExitCodes.Success, rc);
        Assert.NotNull(harness.ServerRunner.LastOptions);
        var opts = harness.ServerRunner.LastOptions!;
        Assert.True(opts.Demo);
        Assert.Equal(expectedBind, opts.Bind);
        Assert.Equal(8450, opts.Port);
        Assert.True(opts.Foreground);
        Assert.True(opts.NoPidFile);
        Assert.Equal(dataDir, opts.DataDir);
        Assert.Null(opts.ConfigPath);
    }

    [Theory]
    [InlineData("0.0.0.0")]
    [InlineData("::")]
    [InlineData("[::]")]
    [InlineData("*")]
    [InlineData("192.168.1.50")]
    [InlineData("10.0.0.1")]
    public async Task Up_DemoRejectsNonLoopbackBindWithExitCode2AndNeverStartsServer(string nonLoopbackBind)
    {
        var dataDir = Path.Combine(_tempRoot, "demo-reject-" + Guid.NewGuid().ToString("N"));
        var harness = CreateHarness(defaultDataDir: dataDir);

        var rc = await harness.RunAsync("up", "--demo", "--bind", nonLoopbackBind, "--data-dir", dataDir);

        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rc);
        Assert.Contains("--demo", harness.Stderr, StringComparison.Ordinal);
        Assert.Contains("loopback", harness.Stderr, StringComparison.OrdinalIgnoreCase);
        Assert.Null(harness.ServerRunner.LastOptions);
    }

    [Fact]
    public async Task Up_RejectsEqualPortsAndInvalidPortRanges()
    {
        var hEqual = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hEqual.RunAsync("up", "--port", "8420", "--public-port", "8420"));
        Assert.Null(hEqual.ServerRunner.LastOptions);

        var hZero = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hZero.RunAsync("up", "--port", "0"));
        Assert.Null(hZero.ServerRunner.LastOptions);

        var hHigh = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hHigh.RunAsync("up", "--public-port", "65536"));
        Assert.Null(hHigh.ServerRunner.LastOptions);

        var hNaN = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hNaN.RunAsync("up", "--port", "notaport"));
        Assert.Null(hNaN.ServerRunner.LastOptions);
    }

    [Fact]
    public async Task Up_PassesConfiguredOptionsToServerRunner()
    {
        var dataDir = Path.Combine(_tempRoot, "up-configured");
        var initHarness = CreateHarness(defaultDataDir: dataDir);
        Assert.Equal(NoeCliExitCodes.Success, await initHarness.RunAsync("init", "--data-dir", dataDir));

        var upHarness = CreateHarness(defaultDataDir: dataDir);
        var rc = await upHarness.RunAsync(
            "up",
            "--data-dir", dataDir,
            "--bind", "127.0.0.1",
            "--port", "8500",
            "--public-port", "8501",
            "--role", "anchor",
            "--open-browser",
            "--foreground");

        Assert.Equal(NoeCliExitCodes.Success, rc);
        var opts = upHarness.ServerRunner.LastOptions;
        Assert.NotNull(opts);
        Assert.False(opts!.Demo);
        Assert.Equal("127.0.0.1", opts.Bind);
        Assert.Equal(8500, opts.Port);
        Assert.Equal(8501, opts.PublicPort);
        Assert.Equal("anchor", opts.Role);
        Assert.True(opts.OpenBrowser);
        Assert.True(opts.Foreground);
        Assert.Equal(Path.Combine(dataDir, NoePaths.ConfigFileName), opts.ConfigPath);
    }

    // -------------------------------------------------------------------------
    // down, status, and PidFileDaemonController
    // -------------------------------------------------------------------------

    [Fact]
    public async Task DownAndStatus_PlainTextAndJson()
    {
        var dataDir = Path.Combine(_tempRoot, "status-node");
        var initHarness = CreateHarness(defaultDataDir: dataDir);
        Assert.Equal(NoeCliExitCodes.Success, await initHarness.RunAsync("init", "--data-dir", dataDir, "--name", "homelab"));

        var statusJsonHarness = CreateHarness(defaultDataDir: dataDir);
        statusJsonHarness.DaemonController.StatusOverride = new DaemonStatusSnapshot(
            DaemonState.Running,
            IsRunning: true,
            Pid: 42424,
            StartedAtUtc: _time.GetUtcNow().AddMinutes(-5),
            Uptime: TimeSpan.FromMinutes(5),
            PidFilePath: Path.Combine(dataDir, PidFileDaemonController.PidFileName));

        var rcJson = await statusJsonHarness.RunAsync("status", "--data-dir", dataDir, "--json");
        Assert.Equal(NoeCliExitCodes.Success, rcJson);
        using var doc = JsonDocument.Parse(statusJsonHarness.Stdout);
        Assert.Equal("homelab", doc.RootElement.GetProperty("nodeName").GetString());
        Assert.Equal("anchor", doc.RootElement.GetProperty("role").GetString());
        Assert.Equal("peer-local", doc.RootElement.GetProperty("peerId").GetString());
        Assert.True(doc.RootElement.GetProperty("running").GetBoolean());
        Assert.Equal(42424, doc.RootElement.GetProperty("pid").GetInt32());
        Assert.Equal(300, doc.RootElement.GetProperty("uptimeSeconds").GetInt64());
        Assert.Equal("anchor", doc.RootElement.GetProperty("authorityMode").GetString());
        Assert.Equal(7, doc.RootElement.GetProperty("authorityEpoch").GetInt64());
        Assert.True(doc.RootElement.GetProperty("listeners").GetArrayLength() >= 2);

        var statusPlainHarness = CreateHarness(defaultDataDir: dataDir);
        statusPlainHarness.DaemonController.StatusOverride = statusJsonHarness.DaemonController.StatusOverride;
        Assert.Equal(NoeCliExitCodes.Success, await statusPlainHarness.RunAsync("status", "--data-dir", dataDir));
        Assert.Contains("homelab (anchor)", statusPlainHarness.Stdout, StringComparison.Ordinal);
        Assert.Contains("PID 42424", statusPlainHarness.Stdout, StringComparison.Ordinal);
        Assert.Contains("https://0.0.0.0:8420", statusPlainHarness.Stdout, StringComparison.Ordinal);

        var downHarness = CreateHarness(defaultDataDir: dataDir);
        var rcDown = await downHarness.RunAsync("down", "--data-dir", dataDir, "--timeout-seconds", "10", "--json");
        Assert.Equal(NoeCliExitCodes.Success, rcDown);
        Assert.Equal(TimeSpan.FromSeconds(10), downHarness.DaemonController.LastTimeout);
        using var downDoc = JsonDocument.Parse(downHarness.Stdout);
        Assert.True(downDoc.RootElement.GetProperty("success").GetBoolean());
        Assert.Equal("stopped", downDoc.RootElement.GetProperty("status").GetString());
    }

    [Theory]
    [InlineData("1")]
    [InlineData("0")]
    [InlineData("-1")]
    [InlineData("-4242")]
    [InlineData("not-a-pid")]
    [InlineData("")]
    [InlineData("pid=1\nnonce=abc")]
    [InlineData("pid=-5\nnonce=abc")]
    [InlineData("pid=abc")]
    [InlineData("garbage=123")]
    public async Task PidFileDaemonController_RejectsUnsafeOrCorruptPidFilesAndNeverSignals(string content)
    {
        var dataDir = Path.Combine(_tempRoot, "pid-bad-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dataDir);
        var pidFile = Path.Combine(dataDir, PidFileDaemonController.PidFileName);
        await File.WriteAllTextAsync(pidFile, content);

        var processControl = new FakeProcessControl();
        var controller = new PidFileDaemonController(processControl, _time, allowedDataDir: dataDir);

        var stopResult = await controller.StopAsync(pidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(stopResult.Success);
        Assert.Equal(DaemonStopStatus.InvalidPidFile, stopResult.Status);
        Assert.Empty(processControl.SignaledPids);

        var status = await controller.GetStatusAsync(new NoePaths(dataDir), CancellationToken.None);
        Assert.False(status.IsRunning);
        Assert.Equal(DaemonState.InvalidPidFile, status.State);
    }

    [Fact]
    public async Task PidFileDaemonController_RejectsMissingPidFileAndPathOutsideDataDir()
    {
        var dataDir = Path.Combine(_tempRoot, "pid-missing");
        Directory.CreateDirectory(dataDir);
        var outsideDir = Path.Combine(_tempRoot, "outside");
        Directory.CreateDirectory(outsideDir);
        var outsidePid = Path.Combine(outsideDir, PidFileDaemonController.PidFileName);
        await File.WriteAllTextAsync(outsidePid, "42424");

        var processControl = new FakeProcessControl();
        var controller = new PidFileDaemonController(processControl, _time, allowedDataDir: dataDir);

        var missingResult = await controller.StopAsync(Path.Combine(dataDir, PidFileDaemonController.PidFileName), TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(missingResult.Success);
        Assert.Equal(DaemonStopStatus.MissingPidFile, missingResult.Status);
        Assert.Empty(processControl.SignaledPids);

        var outsideResult = await controller.StopAsync(outsidePid, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(outsideResult.Success);
        Assert.Equal(DaemonStopStatus.PathOutsideDataDir, outsideResult.Status);
        Assert.Empty(processControl.SignaledPids);

        var currentPidFile = Path.Combine(dataDir, PidFileDaemonController.PidFileName);
        await File.WriteAllTextAsync(currentPidFile, Environment.ProcessId.ToString());
        var selfResult = await controller.StopAsync(currentPidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(selfResult.Success);
        Assert.Equal(DaemonStopStatus.InvalidPidFile, selfResult.Status);
        Assert.Empty(processControl.SignaledPids);

        if (!OperatingSystem.IsWindows())
        {
            File.Delete(currentPidFile);
            File.CreateSymbolicLink(currentPidFile, outsidePid);
            var symlinkResult = await controller.StopAsync(currentPidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
            Assert.False(symlinkResult.Success);
            Assert.Equal(DaemonStopStatus.PathOutsideDataDir, symlinkResult.Status);
            Assert.Empty(processControl.SignaledPids);
        }
    }

    [Fact]
    public async Task PidFileDaemonController_ReadsMetadataComputesUptimeAndStopsValidPid()
    {
        var dataDir = Path.Combine(_tempRoot, "pid-valid");
        Directory.CreateDirectory(dataDir);
        var pidFile = Path.Combine(dataDir, PidFileDaemonController.PidFileName);
        var startedAt = _time.GetUtcNow().AddMinutes(-12);
        await File.WriteAllTextAsync(pidFile, $"pid=54321\nnonce=n123\nstarted_at={startedAt:O}\nprocess_name=noe\n");

        var processControl = new FakeProcessControl { RunningPids = { 54321 } };
        var controller = new PidFileDaemonController(processControl, _time, allowedDataDir: dataDir);

        var status = await controller.GetStatusAsync(new NoePaths(dataDir), CancellationToken.None);
        Assert.True(status.IsRunning);
        Assert.Equal(DaemonState.Running, status.State);
        Assert.Equal(54321, status.Pid);
        Assert.Equal(TimeSpan.FromMinutes(12), status.Uptime);

        var stopResult = await controller.StopAsync(pidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.True(stopResult.Success);
        Assert.Equal(DaemonStopStatus.Stopped, stopResult.Status);
        Assert.Equal([54321], processControl.SignaledPids);
        Assert.False(File.Exists(pidFile));
    }

    [Fact]
    public async Task PidFileDaemonController_VerifiesProcessIdentity_RejectsUnconfiguredArbitraryPath_AndRejectsAllSymlinks()
    {
        var dataDir = Path.Combine(_tempRoot, "pid-hardened");
        Directory.CreateDirectory(dataDir);
        var pidFile = Path.Combine(dataDir, PidFileDaemonController.PidFileName);
        var startedAt = _time.GetUtcNow().AddMinutes(-5);
        await File.WriteAllTextAsync(pidFile, $"pid=54321\nstarted_at={startedAt:O}\nprocess_name=noe\n");

        // 1. Without allowedDataDir, arbitrary StopAsync(string) MUST fail closed; StopAsync(NoePaths) succeeds.
        var processControl = new FakeProcessControl
        {
            RunningPids = { 54321 },
            MatchingPredicate = meta => meta.Pid == 54321 && meta.ProcessName == "noe",
        };
        var unconfiguredController = new PidFileDaemonController(processControl, _time);

        var arbitraryResult = await unconfiguredController.StopAsync(pidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(arbitraryResult.Success);
        Assert.Equal(DaemonStopStatus.PathOutsideDataDir, arbitraryResult.Status);
        Assert.Empty(processControl.SignaledPids);

        var pathsResult = await unconfiguredController.StopAsync(new NoePaths(dataDir), TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.True(pathsResult.Success);
        Assert.Equal(DaemonStopStatus.Stopped, pathsResult.Status);
        Assert.Equal([54321], processControl.SignaledPids);

        // 2. Recycled PID (running, but metadata mismatch) -> StalePidFile and NEVER signaled!
        await File.WriteAllTextAsync(pidFile, $"pid=60000\nstarted_at={startedAt:O}\nprocess_name=noe\n");
        var recycledControl = new FakeProcessControl
        {
            RunningPids = { 60000 },
            MatchingPredicate = _ => false,
        };
        var controller = new PidFileDaemonController(recycledControl, _time, allowedDataDir: dataDir);
        var staleStatus = await controller.GetStatusAsync(new NoePaths(dataDir), CancellationToken.None);
        Assert.False(staleStatus.IsRunning);
        Assert.Equal(DaemonState.StalePidFile, staleStatus.State);

        var staleStop = await controller.StopAsync(new NoePaths(dataDir), TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.True(staleStop.Success);
        Assert.Equal(DaemonStopStatus.NotRunning, staleStop.Status);
        Assert.Empty(recycledControl.SignaledPids);
        Assert.False(File.Exists(pidFile));

        // 3. SystemProcessControl verifies process name and start time on live processes and refuses PID 1.
        var sysControl = new SystemProcessControl();
        Assert.False(sysControl.IsProcessRunning(1));
        Assert.False(sysControl.IsMatchingProcess(new PidFileMetadata(Environment.ProcessId, ProcessName: "definitely-not-this-binary")));
        Assert.False(sysControl.IsMatchingProcess(new PidFileMetadata(Environment.ProcessId, StartedAtUtc: DateTimeOffset.UtcNow.AddHours(-2))));

        // 4. Symlinks pointing INSIDE dataDir, dangling symlinks, and symlinked parent dirs are all rejected.
        if (!OperatingSystem.IsWindows())
        {
            var innerTarget = Path.Combine(dataDir, "other.pid");
            await File.WriteAllTextAsync(innerTarget, "54321");
            File.CreateSymbolicLink(pidFile, innerTarget);
            var insideSymlink = await controller.StopAsync(pidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
            Assert.False(insideSymlink.Success);
            Assert.Equal(DaemonStopStatus.PathOutsideDataDir, insideSymlink.Status);
            File.Delete(pidFile);

            File.CreateSymbolicLink(pidFile, Path.Combine(dataDir, "does-not-exist.pid"));
            var danglingSymlink = await controller.StopAsync(pidFile, TimeSpan.FromSeconds(5), CancellationToken.None);
            Assert.False(danglingSymlink.Success);
            Assert.Equal(DaemonStopStatus.PathOutsideDataDir, danglingSymlink.Status);
            File.Delete(pidFile);

            var outsideDir = Path.Combine(_tempRoot, "escaped-parent");
            Directory.CreateDirectory(outsideDir);
            var escapedSubDir = Path.Combine(dataDir, "link-sub");
            Directory.CreateSymbolicLink(escapedSubDir, outsideDir);
            var escapedPid = Path.Combine(escapedSubDir, PidFileDaemonController.PidFileName);
            await File.WriteAllTextAsync(Path.Combine(outsideDir, PidFileDaemonController.PidFileName), "54321");
            var parentEscape = await controller.StopAsync(escapedPid, TimeSpan.FromSeconds(5), CancellationToken.None);
            Assert.False(parentEscape.Success);
            Assert.Equal(DaemonStopStatus.PathOutsideDataDir, parentEscape.Status);
        }

        // 5. EPERM (owned by another user) must NOT unlink noe.pid and must NOT report NotRunning/Success.
        Assert.Equal(ProcessProbeStatus.Running, SystemProcessControl.ClassifyPosixKillResult(0, 0));
        Assert.Equal(ProcessProbeStatus.NotRunning, SystemProcessControl.ClassifyPosixKillResult(-1, 3));
        Assert.Equal(ProcessProbeStatus.PermissionDenied, SystemProcessControl.ClassifyPosixKillResult(-1, 1));

        await File.WriteAllTextAsync(pidFile, "60001\n");
        var epermControl = new FakeProcessControl
        {
            ProbeOverride = _ => ProcessProbeStatus.PermissionDenied,
        };
        var epermController = new PidFileDaemonController(epermControl, _time, allowedDataDir: dataDir);
        var epermStatus = await epermController.GetStatusAsync(new NoePaths(dataDir), CancellationToken.None);
        Assert.True(epermStatus.IsRunning);
        Assert.NotEqual(DaemonState.StalePidFile, epermStatus.State);

        var epermStop = await epermController.StopAsync(new NoePaths(dataDir), TimeSpan.FromSeconds(5), CancellationToken.None);
        Assert.False(epermStop.Success);
        Assert.Equal(DaemonStopStatus.Failed, epermStop.Status);
        Assert.True(File.Exists(pidFile));
        Assert.Empty(epermControl.SignaledPids);
    }

    [Fact]
    public async Task CoreCliRunner_StrictParsingReturnsExitCode2_FormatsJsonErrors_AndRedactsSecrets()
    {
        const string secretToken = "noe_join_secret_DO_NOT_ECHO_777";
        const string secretPassword = "super-secret-password-888";

        // Unknown flag -> exit code 2 with JSON error output when --json is passed.
        var hUnknown = CreateHarness();
        var rcUnknown = await hUnknown.RunAsync("up", "--unknown-flag", "--json");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcUnknown);
        using (var doc = JsonDocument.Parse(hUnknown.Stderr))
        {
            Assert.Equal("usage.invalid", doc.RootElement.GetProperty("code").GetString());
            Assert.Equal(NoeCliExitCodes.UsageOrValidation, doc.RootElement.GetProperty("exitCode").GetInt32());
        }

        // Join with secret token + invalid flag must NEVER echo secretToken to stderr or stdout.
        var hJoin = CreateHarness();
        var rcJoin = await hJoin.RunAsync("join", "--token", secretToken, "--unknown-opt", secretToken, "--json");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcJoin);
        Assert.DoesNotContain(secretToken, hJoin.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secretToken, hJoin.Stderr, StringComparison.Ordinal);

        // Passing --password=<secret> on any core command must NEVER echo the password.
        var hPass = CreateHarness();
        var rcPass = await hPass.RunAsync("up", $"--password={secretPassword}");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcPass);
        Assert.DoesNotContain(secretPassword, hPass.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secretPassword, hPass.Stderr, StringComparison.Ordinal);

        // Unknown option=value or option:value in join context must NEVER echo the value portion.
        var hJoinTypoEq = CreateHarness();
        var rcJoinTypoEq = await hJoinTypoEq.RunAsync("join", $"--tokn={secretToken}", "--json");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcJoinTypoEq);
        Assert.DoesNotContain(secretToken, hJoinTypoEq.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secretToken, hJoinTypoEq.Stderr, StringComparison.Ordinal);

        var hJoinTypoColon = CreateHarness();
        var rcJoinTypoColon = await hJoinTypoColon.RunAsync("join", $"--tokn:{secretToken}", "--json");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcJoinTypoColon);
        Assert.DoesNotContain(secretToken, hJoinTypoColon.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secretToken, hJoinTypoColon.Stderr, StringComparison.Ordinal);
    }

    // -------------------------------------------------------------------------
    // authority
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Authority_StatusTransferForceRecoverUnfreezeVoters()
    {
        // status
        var hStatus = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hStatus.RunAsync("authority", "status", "--json"));
        using (var doc = JsonDocument.Parse(hStatus.Stdout))
        {
            Assert.Equal("anchor", doc.RootElement.GetProperty("mode").GetString());
            Assert.Equal(7, doc.RootElement.GetProperty("epoch").GetInt64());
            Assert.True(doc.RootElement.GetProperty("isAuthority").GetBoolean());
        }

        // transfer
        var hTransfer = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hTransfer.RunAsync("authority", "transfer", "--to", "peer-laptop", "--json"));
        Assert.Equal(new PeerId("peer-laptop"), hTransfer.AuthorityService.LastTransfer!.TargetPeerId);
        using (var doc = JsonDocument.Parse(hTransfer.Stdout))
        {
            Assert.True(doc.RootElement.GetProperty("success").GetBoolean());
            Assert.Equal("peer-laptop", doc.RootElement.GetProperty("newHolder").GetString());
            Assert.Equal(8, doc.RootElement.GetProperty("newEpoch").GetInt64());
        }

        // force-recover guards
        var hNoConfirm = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hNoConfirm.RunAsync("authority", "force-recover", "--reason", "anchor died"));
        Assert.Null(hNoConfirm.AuthorityService.LastForceRecover);

        var hNoReason = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hNoReason.RunAsync("authority", "force-recover", "--confirm-data-loss"));
        Assert.Null(hNoReason.AuthorityService.LastForceRecover);

        // force-recover success & secret redaction
        const string stepUpCode = "STEPUP-999-SECRET";
        var hRecover = CreateHarness();
        Assert.Equal(
            NoeCliExitCodes.Success,
            await hRecover.RunAsync(
                "authority", "force-recover",
                "--reason", "homelab power supply failed",
                "--confirm-data-loss",
                "--step-up-code", stepUpCode,
                "--json"));
        Assert.NotNull(hRecover.AuthorityService.LastForceRecover);
        Assert.Equal(stepUpCode, hRecover.AuthorityService.LastForceRecover!.StepUpCode);
        Assert.DoesNotContain(stepUpCode, hRecover.AuthorityService.LastForceRecover.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(stepUpCode, hRecover.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(stepUpCode, hRecover.Stderr, StringComparison.Ordinal);

        // unfreeze guards & success
        var hUnfreezeNoConfirm = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hUnfreezeNoConfirm.RunAsync("authority", "unfreeze", "--reason", "verified"));

        var hUnfreeze = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hUnfreeze.RunAsync("authority", "unfreeze", "--reason", "incident resolved", "--confirm", "--json"));
        Assert.Equal("incident resolved", hUnfreeze.AuthorityService.LastUnfreeze!.Reason);
        Assert.True(hUnfreeze.AuthorityService.LastUnfreeze.Confirm);

        // voters
        var hVoters = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hVoters.RunAsync("authority", "voters", "--json"));
        using (var doc = JsonDocument.Parse(hVoters.Stdout))
        {
            Assert.Equal(3, doc.RootElement.GetProperty("voters").GetArrayLength());
        }
    }

    // -------------------------------------------------------------------------
    // peer
    // -------------------------------------------------------------------------

    [Fact]
    public async Task Peer_ListShowInviteRevokeApprove()
    {
        // list with filter
        var hList = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hList.RunAsync("peer", "list", "--role", "worker", "--json"));
        Assert.Equal(NoeNodeRole.Worker, hList.PeerService.LastRoleFilter);
        using (var doc = JsonDocument.Parse(hList.Stdout))
        {
            Assert.Single(doc.RootElement.GetProperty("peers").EnumerateArray());
        }

        // show found & not found
        var hShow = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hShow.RunAsync("peer", "show", "peer-worker-1", "--json"));
        using (var doc = JsonDocument.Parse(hShow.Stdout))
        {
            Assert.Equal("peer-worker-1", doc.RootElement.GetProperty("peerId").GetString());
            Assert.Equal("worker", doc.RootElement.GetProperty("role").GetString());
        }

        var hShowMissing = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Error, await hShowMissing.RunAsync("peer", "show", "peer-does-not-exist"));

        // invite
        var hInviteInvalid = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hInviteInvalid.RunAsync("peer", "invite", "--tier", "root"));

        var hInvite = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hInvite.RunAsync("peer", "invite", "--tier", "trusted-admin", "--ttl-hours", "12", "--json"));
        Assert.Equal(PeerTrustLevel.TrustedAdmin, hInvite.PeerService.LastInvite!.TrustTier);
        Assert.Equal(12, hInvite.PeerService.LastInvite.TtlHours);
        using (var doc = JsonDocument.Parse(hInvite.Stdout))
        {
            Assert.True(doc.RootElement.GetProperty("success").GetBoolean());
            Assert.Equal("trusted-admin", doc.RootElement.GetProperty("trustTier").GetString());
        }

        // revoke requires reason
        var hRevokeMissingReason = CreateHarness();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await hRevokeMissingReason.RunAsync("peer", "revoke", "peer-worker-1"));

        var hRevoke = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hRevoke.RunAsync("peer", "revoke", "peer-worker-1", "--reason", "decommissioned", "--json"));
        Assert.Equal(new PeerId("peer-worker-1"), hRevoke.PeerService.LastRevoke!.PeerId);
        Assert.Equal("decommissioned", hRevoke.PeerService.LastRevoke.Reason);

        // approve
        var hApprove = CreateHarness();
        Assert.Equal(NoeCliExitCodes.Success, await hApprove.RunAsync("peer", "approve", "peer-worker-1", "--tier", "worker", "--json"));
        Assert.Equal(PeerTrustLevel.Worker, hApprove.PeerService.LastApprove!.TrustTier);
    }

    // -------------------------------------------------------------------------
    // XenoAtom.CommandLine parsing, help output, and DI
    // -------------------------------------------------------------------------

    [Theory]
    [InlineData("--help")]
    [InlineData("init", "--help")]
    [InlineData("join", "--help")]
    [InlineData("up", "--help")]
    [InlineData("down", "--help")]
    [InlineData("status", "--help")]
    [InlineData("authority", "--help")]
    [InlineData("peer", "--help")]
    [InlineData("runner", "--help")]
    public async Task HelpSmokeTests_RenderUsageAndExitZero(params string[] args)
    {
        var harness = CreateHarness();
        var rc = await harness.RunAsync(args);

        Assert.Equal(NoeCliExitCodes.Success, rc);
        Assert.Contains("Usage:", harness.Stdout, StringComparison.Ordinal);
        Assert.Equal(string.Empty, harness.Stderr);
    }

    [Fact]
    public void ParseApiAndCommandGroupBuilders_RegisterAllExpectedCommands()
    {
        var harness = CreateHarness();
        var parsed = harness.Runner.Parse(["up", "--demo", "--port", "8420"]);
        Assert.False(parsed.HasErrors);
        Assert.Equal("up", parsed.ResolvedCommand.Name);

        var customRoot = new CommandApp("custom-noe");
        CoreCliCommandGroup.RegisterAll(customRoot, harness.Services);
        var names = CommandOutputHelper.GetVisibleSubCommands(customRoot).Select(c => c.Name).ToHashSet(StringComparer.Ordinal);
        Assert.Equal(["auth", "init", "join", "up", "worker", "down", "status", "authority", "peer", "runner"], names);
    }

    [Fact]
    public void AddNoeCoreCli_RegistersDefaultsWithTryAddSingletonAndHonorsOverrides()
    {
        var services = new ServiceCollection();
        var customRunner = new FakeServerRunner();
        services.AddSingleton<INoeServerRunner>(customRunner);
        services.AddNoeCoreCli();

        using var provider = services.BuildServiceProvider();
        Assert.Same(customRunner, provider.GetRequiredService<INoeServerRunner>());
        Assert.IsType<PidFileDaemonController>(provider.GetRequiredService<INoeDaemonController>());
        Assert.NotNull(provider.GetRequiredService<INoeJoinCoordinator>());
        Assert.NotNull(provider.GetRequiredService<INoeAuthorityCliService>());
        Assert.NotNull(provider.GetRequiredService<INoePeerCliService>());
        Assert.NotNull(provider.GetRequiredService<CoreCliServices>());
        Assert.NotNull(provider.GetRequiredService<CoreCliRunner>());
    }

    // -------------------------------------------------------------------------
    // Test harness & fakes
    // -------------------------------------------------------------------------

    private CliTestHarness CreateHarness(string? defaultDataDir = null, string stdin = "")
    {
        var stdout = new StringWriter();
        var stderr = new StringWriter();
        var dataDir = defaultDataDir ?? Path.Combine(_tempRoot, "default-data");
        var context = new NoeCliContext(
            output: stdout,
            error: stderr,
            input: new StringReader(stdin),
            defaultDataDir: dataDir,
            environment: new Dictionary<string, string?>(StringComparer.Ordinal),
            timeProvider: _time,
            userHome: _tempRoot);

        var serverRunner = new FakeServerRunner();
        var daemonController = new FakeDaemonController();
        var joinCoordinator = new FakeJoinCoordinator();
        var authorityService = new FakeAuthorityCliService();
        var peerService = new FakePeerCliService(_time);

        var services = new CoreCliServices(
            context,
            serverRunner,
            daemonController,
            joinCoordinator,
            authorityService,
            peerService);

        return new CliTestHarness(
            stdout,
            stderr,
            services,
            new CoreCliRunner(services),
            serverRunner,
            daemonController,
            joinCoordinator,
            authorityService,
            peerService);
    }

    private sealed class CliTestHarness(
        StringWriter stdout,
        StringWriter stderr,
        CoreCliServices services,
        CoreCliRunner runner,
        FakeServerRunner serverRunner,
        FakeDaemonController daemonController,
        FakeJoinCoordinator joinCoordinator,
        FakeAuthorityCliService authorityService,
        FakePeerCliService peerService)
    {
        public CoreCliServices Services => services;
        public CoreCliRunner Runner => runner;
        public FakeServerRunner ServerRunner => serverRunner;
        public FakeDaemonController DaemonController => daemonController;
        public FakeJoinCoordinator JoinCoordinator => joinCoordinator;
        public FakeAuthorityCliService AuthorityService => authorityService;
        public FakePeerCliService PeerService => peerService;
        public string Stdout => stdout.ToString();
        public string Stderr => stderr.ToString();

        public Task<int> RunAsync(params string[] args) => runner.RunAsync(args);
    }

    [Fact]
    public async Task Init_RejectsSymlinkAndDanglingSymlinkConfigTargetEvenWithForce()
    {
        var outsideDir = Path.Combine(_tempRoot, "init-outside");
        Directory.CreateDirectory(outsideDir);
        var outsideFile = Path.Combine(outsideDir, "victim.toml");
        await File.WriteAllTextAsync(outsideFile, "untouched = true\n");

        // 1. Live symlink pointing outside dataDir.
        var dataDirLive = Path.Combine(_tempRoot, "init-symlink-live");
        Directory.CreateDirectory(dataDirLive);
        var liveLink = Path.Combine(dataDirLive, NoePaths.ConfigFileName);
        File.CreateSymbolicLink(liveLink, outsideFile);

        var hLiveNoForce = CreateHarness(defaultDataDir: dataDirLive);
        var rcLiveNoForce = await hLiveNoForce.RunAsync("init", "--data-dir", dataDirLive, "--role", "anchor");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcLiveNoForce);
        Assert.Contains("symbolic link", hLiveNoForce.Stderr, StringComparison.OrdinalIgnoreCase);

        var hLiveForce = CreateHarness(defaultDataDir: dataDirLive);
        var rcLiveForce = await hLiveForce.RunAsync("init", "--data-dir", dataDirLive, "--role", "anchor", "--force");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcLiveForce);
        Assert.Contains("symbolic link", hLiveForce.Stderr, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("untouched = true\n", await File.ReadAllTextAsync(outsideFile));
        Assert.Empty(Directory.GetFiles(dataDirLive, "*.tmp"));

        // 2. Dangling symlink pointing to non-existent file.
        var dataDirDangling = Path.Combine(_tempRoot, "init-symlink-dangling");
        Directory.CreateDirectory(dataDirDangling);
        var danglingTarget = Path.Combine(outsideDir, "does-not-exist.toml");
        var danglingLink = Path.Combine(dataDirDangling, NoePaths.ConfigFileName);
        File.CreateSymbolicLink(danglingLink, danglingTarget);

        var hDangling = CreateHarness(defaultDataDir: dataDirDangling);
        var rcDangling = await hDangling.RunAsync("init", "--data-dir", dataDirDangling, "--role", "anchor", "--force");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcDangling);
        Assert.Contains("symbolic link", hDangling.Stderr, StringComparison.OrdinalIgnoreCase);
        Assert.False(File.Exists(danglingTarget));
        Assert.Empty(Directory.GetFiles(dataDirDangling, "*.tmp"));
    }

    [Fact]
    public async Task CliParseErrorRedactor_AndCoreRunner_ScrubSingleDashAndSlashSensitiveFlags()
    {
        const string secret = "SUPERSECRET_VALUE_42";

        var hJoinDash = CreateHarness();
        var rcJoinDash = await hJoinDash.RunAsync("join", "-token", secret, "--unknown-flag");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcJoinDash);
        Assert.DoesNotContain(secret, hJoinDash.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, hJoinDash.Stderr, StringComparison.Ordinal);

        var hJoinSlash = CreateHarness();
        var rcJoinSlash = await hJoinSlash.RunAsync("join", $"/token:{secret}", "--unknown-flag");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcJoinSlash);
        Assert.DoesNotContain(secret, hJoinSlash.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, hJoinSlash.Stderr, StringComparison.Ordinal);

        var hAuthority = CreateHarness();
        var rcAuthority = await hAuthority.RunAsync("authority", "force-recover", "-step-up-code", secret, "--unknown-flag");
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, rcAuthority);
        Assert.DoesNotContain(secret, hAuthority.Stdout, StringComparison.Ordinal);
        Assert.DoesNotContain(secret, hAuthority.Stderr, StringComparison.Ordinal);

        // Also assert POSIX path containing ':' in join args is not falsely treated as a slash option.
        var hJoinPath = CreateHarness();
        await hJoinPath.RunAsync("join", "/tmp/foo:bar");
        Assert.Contains("/tmp/foo:bar", hJoinPath.Stderr, StringComparison.Ordinal);
    }

    [Fact]
    public void NoeCliContext_ResolvesConsoleStreamsLazily()
    {
        var originalOut = Console.Out;
        var originalError = Console.Error;
        try
        {
            var context = new NoeCliContext();
            using var swappedOut = new StringWriter();
            using var swappedError = new StringWriter();
            Console.SetOut(swappedOut);
            Console.SetError(swappedError);

            Assert.Same(Console.Out, context.Out);
            Assert.Same(Console.Error, context.Error);
            context.Out.Write("lazy-out");
            context.Error.Write("lazy-err");
            Assert.Equal("lazy-out", swappedOut.ToString());
            Assert.Equal("lazy-err", swappedError.ToString());
        }
        finally
        {
            Console.SetOut(originalOut);
            Console.SetError(originalError);
        }
    }

    private sealed class FakeServerRunner : INoeServerRunner
    {
        public NoeUpOptions? LastOptions { get; private set; }

        public Task<int> RunAsync(NoeUpOptions options, CancellationToken ct)
        {
            LastOptions = options;
            return Task.FromResult(NoeCliExitCodes.Success);
        }
    }

    private sealed class FakeDaemonController : INoeDaemonController
    {
        public string? LastPidFilePath { get; private set; }
        public TimeSpan? LastTimeout { get; private set; }
        public DaemonStatusSnapshot? StatusOverride { get; set; }

        public Task<DaemonStopResult> StopAsync(string pidFilePath, TimeSpan timeout, CancellationToken ct)
        {
            LastPidFilePath = pidFilePath;
            LastTimeout = timeout;
            return Task.FromResult(new DaemonStopResult(DaemonStopStatus.Stopped, Success: true, Pid: 42424, Message: "Stopped Noe daemon (PID 42424)."));
        }

        public Task<DaemonStatusSnapshot> GetStatusAsync(NoePaths paths, CancellationToken ct)
        {
            if (StatusOverride is not null)
            {
                return Task.FromResult(StatusOverride);
            }

            return Task.FromResult(new DaemonStatusSnapshot(
                DaemonState.Stopped,
                IsRunning: false,
                Pid: null,
                StartedAtUtc: null,
                Uptime: null,
                PidFilePath: PidFileDaemonController.GetPidFilePath(paths)));
        }
    }

    private sealed class FakeProcessControl : INoeProcessControl, INoeProcessProbe
    {
        public HashSet<int> RunningPids { get; } = [];
        public List<int> SignaledPids { get; } = [];
        public Func<PidFileMetadata, bool>? MatchingPredicate { get; set; }
        public Func<PidFileMetadata, ProcessProbeStatus>? ProbeOverride { get; set; }

        public bool IsProcessRunning(int pid) => RunningPids.Contains(pid);

        public bool IsMatchingProcess(PidFileMetadata metadata) =>
            RunningPids.Contains(metadata.Pid) && (MatchingPredicate is null || MatchingPredicate(metadata));

        public ProcessProbeStatus ProbeProcess(PidFileMetadata metadata) =>
            ProbeOverride is not null
                ? ProbeOverride(metadata)
                : IsMatchingProcess(metadata)
                    ? ProcessProbeStatus.Running
                    : ProcessProbeStatus.NotRunning;

        public bool TrySendGracefulStop(int pid, out string? error)
        {
            SignaledPids.Add(pid);
            RunningPids.Remove(pid);
            error = null;
            return true;
        }

        public Task<bool> WaitForExitAsync(int pid, TimeSpan timeout, CancellationToken ct) =>
            Task.FromResult(!RunningPids.Contains(pid));
    }

    private sealed class FakeJoinCoordinator : INoeJoinCoordinator
    {
        public JoinRequest? LastRequest { get; private set; }
        public string? MessageOverride { get; set; }

        public Task<JoinResult> JoinAsync(JoinRequest request, CancellationToken ct)
        {
            LastRequest = request;
            return Task.FromResult(new JoinResult(
                Success: true,
                PeerId: new PeerId("peer-joined-1"),
                NodeName: request.NodeName,
                Role: request.Role,
                AnchorUrl: request.AnchorUrl,
                ConfigPath: request.ConfigPath,
                DataDir: request.DataDir,
                Message: MessageOverride ?? "Enrollment complete."));
        }
    }

    private sealed class FakeAuthorityCliService : INoeAuthorityCliService
    {
        public AuthorityTransferCliRequest? LastTransfer { get; private set; }
        public AuthorityForceRecoverCliRequest? LastForceRecover { get; private set; }
        public AuthorityUnfreezeCliRequest? LastUnfreeze { get; private set; }

        public Task<AuthorityStatusSnapshot> GetStatusAsync(CancellationToken ct) =>
            Task.FromResult(new AuthorityStatusSnapshot(
                Mode: AuthorityMode.AnchorAuthoritative,
                Term: new AuthorityTerm(7),
                LocalPeerId: new PeerId("peer-local"),
                LeaderPeerId: new PeerId("peer-local"),
                IsAuthority: true,
                IsQuarantined: false,
                VoterCount: 0));

        public Task<AuthorityTransferCliResult> TransferAsync(AuthorityTransferCliRequest request, CancellationToken ct)
        {
            LastTransfer = request;
            return Task.FromResult(new AuthorityTransferCliResult(
                Success: true,
                NewTerm: new AuthorityTerm(8),
                PreviousHolder: new PeerId("peer-local"),
                NewHolder: request.TargetPeerId,
                Message: "Transfer committed."));
        }

        public Task<AuthorityForceRecoverCliResult> ForceRecoverAsync(AuthorityForceRecoverCliRequest request, CancellationToken ct)
        {
            LastForceRecover = request;
            return Task.FromResult(new AuthorityForceRecoverCliResult(
                Success: true,
                NewTerm: new AuthorityTerm(9),
                NewHolder: new PeerId("peer-local"),
                Message: $"Forced recovery committed ({request.Reason})."));
        }

        public Task<AuthorityUnfreezeCliResult> UnfreezeAsync(AuthorityUnfreezeCliRequest request, CancellationToken ct)
        {
            LastUnfreeze = request;
            return Task.FromResult(new AuthorityUnfreezeCliResult(
                Success: true,
                IsFrozen: false,
                Message: "Authority unfrozen."));
        }

        public Task<IReadOnlyList<AuthorityVoterInfo>> ListVotersAsync(CancellationToken ct) =>
            Task.FromResult<IReadOnlyList<AuthorityVoterInfo>>([
                new AuthorityVoterInfo(new PeerId("peer-homelab"), "homelab", NodeRole.Anchor, IsLeader: true, IsEligible: true, Online: true),
                new AuthorityVoterInfo(new PeerId("peer-laptop"), "laptop", NodeRole.Desktop, IsLeader: false, IsEligible: true, Online: true),
                new AuthorityVoterInfo(new PeerId("peer-nas"), "nas", NodeRole.Worker, IsLeader: false, IsEligible: true, Online: false),
            ]);
    }

    private sealed class FakePeerCliService(TimeProvider timeProvider) : INoePeerCliService
    {
        private readonly List<PeerCliInfo> _peers =
        [
            new PeerCliInfo(new PeerId("peer-anchor-1"), "homelab", NoeNodeRole.Anchor, PeerTrustLevel.TrustedAdmin, Online: true, Approved: true, Revoked: false, MeshAddress: "100.64.0.1"),
            new PeerCliInfo(new PeerId("peer-worker-1"), "build-box", NoeNodeRole.Worker, PeerTrustLevel.Worker, Online: true, Approved: true, Revoked: false, MeshAddress: "100.64.0.2"),
        ];

        public NoeNodeRole? LastRoleFilter { get; private set; }
        public PeerInviteCliRequest? LastInvite { get; private set; }
        public PeerRevokeCliRequest? LastRevoke { get; private set; }
        public PeerApproveCliRequest? LastApprove { get; private set; }

        public Task<IReadOnlyList<PeerCliInfo>> ListPeersAsync(NoeNodeRole? roleFilter, CancellationToken ct)
        {
            LastRoleFilter = roleFilter;
            IReadOnlyList<PeerCliInfo> result = roleFilter is { } role
                ? _peers.Where(p => p.Role == role).ToList()
                : _peers;
            return Task.FromResult(result);
        }

        public Task<PeerCliInfo?> InspectPeerAsync(PeerId peerId, CancellationToken ct) =>
            Task.FromResult(_peers.FirstOrDefault(p => p.PeerId == peerId));

        public Task<PeerRevokeCliResult> RevokePeerAsync(PeerRevokeCliRequest request, CancellationToken ct)
        {
            LastRevoke = request;
            return Task.FromResult(new PeerRevokeCliResult(true, request.PeerId, $"Revoked {request.PeerId.Value}."));
        }

        public Task<PeerApproveCliResult> ApprovePeerAsync(PeerApproveCliRequest request, CancellationToken ct)
        {
            LastApprove = request;
            return Task.FromResult(new PeerApproveCliResult(true, request.PeerId, request.TrustTier ?? PeerTrustLevel.Worker, $"Approved {request.PeerId.Value}."));
        }

        public Task<PeerInviteCliResult> CreateInviteAsync(PeerInviteCliRequest request, CancellationToken ct)
        {
            LastInvite = request;
            return Task.FromResult(new PeerInviteCliResult(
                Success: true,
                InviteId: "inv-01",
                TrustTier: request.TrustTier,
                ExpiresAtUtc: timeProvider.GetUtcNow().AddHours(request.TtlHours),
                SingleUse: true,
                RedeemHint: "noe join --token-stdin --anchor https://noe.example.dev:8443",
                Message: "Invite created."));
        }
    }
}
