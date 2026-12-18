using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Connections.Features;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Agents.Stacks;
using Noe.Compaction.Background;
using Noe.Compaction.Claude;
using Noe.Contracts.Policy;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Git.Worktrees;
using Noe.GitHub.Ingress;
using Noe.GitHub.Merge;
using Noe.Host.Cli.Core;
using Noe.Host.Cli.Diagnostics;
using Noe.Host.Config;
using Noe.Host.Hosting;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Mesh.Transport;
using Noe.Primitives;
using Noe.Queues.Stream;
using Noe.Sandboxes.Agent37;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using Noe.Web;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.UnitTests.Host;

/// <summary>FX-HOST-WIRE: the unified <c>noe</c> CLI, the demo and production host compositions, and the host adapters.</summary>
public sealed partial class HostWiringTests : IDisposable
{
    private static readonly CancellationToken Ct = CancellationToken.None;

    private static readonly string[] CommandNames =
    [
        "init", "join", "up", "down", "status", "authority", "peer",
        "project", "secret", "mcp", "skill", "sandbox", "image", "events", "ledger", "workspace", "share",
        "doctor", "backup", "restore", "drill",
    ];

    private static readonly string[] DemoPages =
    [
        "/", "/p/noe", "/sandboxes", "/sandboxes?tab=recoverability", "/events", "/settings", "/analytics", "/audit", "/onboarding",
    ];

    private readonly string _root = Directory.CreateTempSubdirectory("noe-host-wiring-").FullName;

    public void Dispose()
    {
        SqliteConnection.ClearAllPools();
        try
        {
            Directory.Delete(_root, recursive: true);
        }
        catch (IOException)
        {
        }
    }

    // ---- unified CLI ------------------------------------------------------------------------------

    [Fact]
    public async Task Help_ListsEveryCommandGroupExactlyOnce_AndExitsZero()
    {
        var cli = Cli();
        var exit = await cli.RunAsync("--help");

        Assert.Equal(NoeCliExitCodes.Success, exit);
        var listed = CommandLine().Matches(cli.Stdout).Select(m => m.Groups[1].Value).ToList();
        Assert.Equal(CommandNames.Order(StringComparer.Ordinal), listed.Order(StringComparer.Ordinal));
        Assert.Equal(listed.Count, listed.Distinct(StringComparer.Ordinal).Count());
    }

    [Fact]
    public void BuildApp_RegistersNoDuplicateSubcommands()
    {
        using var services = NoeUnifiedCli.CreateServices(Context(new StringWriter(), new StringWriter()));
        var app = NoeUnifiedCli.BuildApp(services);
        var names = app.OfType<XenoAtom.CommandLine.Command>().Select(c => c.Name).ToList();

        Assert.Equal(CommandNames.Order(StringComparer.Ordinal), names.Order(StringComparer.Ordinal));
        Assert.IsType<NoeServerRunner>(services.GetRequiredService<INoeServerRunner>());
    }

    [Fact]
    public async Task NoCommand_IsUsageError()
    {
        var cli = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await cli.RunAsync());
        Assert.Contains("Specify a command", cli.Stderr, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ParseErrors_AreRedacted_AndJsonShaped()
    {
        const string secret = "hunter2-DO-NOT-ECHO-4242";

        var text = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await text.RunAsync("up", $"--password={secret}"));
        Assert.DoesNotContain(secret, text.Stdout + text.Stderr, StringComparison.Ordinal);
        Assert.False(string.IsNullOrWhiteSpace(text.Stderr));

        var json = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await json.RunAsync("secret", "list", $"--token={secret}", "--json"));
        Assert.DoesNotContain(secret, json.Stdout + json.Stderr, StringComparison.Ordinal);
        var errors = JsonValues(json.Stderr);
        Assert.NotEmpty(errors);
        foreach (var error in errors)
        {
            Assert.Equal("usage.invalid", error.GetProperty("code").GetString());
            Assert.Equal(NoeCliExitCodes.UsageOrValidation, error.GetProperty("exitCode").GetInt32());
        }
    }

    [Fact]
    public async Task HelpInitAndDiagnostics_NeverStartAHostOrTakeADatabaseLock()
    {
        var dataDir = Path.Combine(_root, "cli-node");
        foreach (var args in (string[][])[
                     ["--help"], ["up", "--help"], ["doctor", "--help"], ["backup", "--help"], ["restore", "--help"], ["drill", "--help"],
                 ])
        {
            var help = Cli(dataDir);
            Assert.Equal(NoeCliExitCodes.Success, await help.RunAsync(args));
        }

        var init = Cli(dataDir);
        Assert.Equal(NoeCliExitCodes.Success, await init.RunAsync("init", "--data-dir", dataDir, "--role", "anchor", "--name", "wiring"));
        Assert.True(File.Exists(Path.Combine(dataDir, NoePaths.ConfigFileName)));

        // No host ran (it would have created noe.lock) and no writer or initializer touched noe.db.
        Assert.False(File.Exists(Path.Combine(dataDir, "noe.lock")));
        Assert.False(File.Exists(Path.Combine(dataDir, "noe.db.lock")));
        Assert.False(File.Exists(Path.Combine(dataDir, "noe.db")));
    }

    // ---- demo refusals ------------------------------------------------------------------------------

    [Fact]
    public async Task UpDemo_RefusesNonLoopbackBind()
    {
        var cli = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await cli.RunAsync("up", "--demo", "--bind", "0.0.0.0"));

        var other = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await other.RunAsync("up", "--demo", "--bind", "127.0.0.2"));
        Assert.Contains("loopback", other.Stderr, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task UpDemo_RefusesPublicPort()
    {
        var cli = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await cli.RunAsync("up", "--demo", "--port", "0", "--public-port", "9443"));

        var viaPort = Cli();
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, await viaPort.RunAsync("up", "--demo", "--port", "18999", "--public-port", "9443"));
        Assert.Contains("--public-port", viaPort.Stderr, StringComparison.Ordinal);

        var stderr = new StringWriter();
        var runner = new NoeServerRunner(Context(new StringWriter(), stderr));
        var exit = await runner.RunAsync(new NoeUpOptions { Demo = true, Port = 0, PublicPort = 9443 }, Ct);
        Assert.Equal(NoeCliExitCodes.UsageOrValidation, exit);
        Assert.Contains("--public-port", stderr.ToString(), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(null, "127.0.0.1")]
    [InlineData("127.0.0.1", "127.0.0.1")]
    [InlineData("localhost", "127.0.0.1")]
    [InlineData("::1", "[::1]")]
    [InlineData("[::1]", "[::1]")]
    public void DemoBind_AcceptsOnlyLoopback(string? bind, string expected)
    {
        Assert.True(NoeServerRunner.TryResolveDemoBindHost(bind, out var host));
        Assert.Equal(expected, host);
    }

    [Theory]
    [InlineData("0.0.0.0")]
    [InlineData("*")]
    [InlineData("::")]
    [InlineData("127.0.0.2")]
    [InlineData("192.168.1.10")]
    [InlineData("example.com")]
    public void DemoBind_RejectsEverythingElse(string bind) =>
        Assert.False(NoeServerRunner.TryResolveDemoBindHost(bind, out _));

    [Fact]
    public void DemoConfig_IsLoopbackOnly_WithoutPublicOrExtraListeners()
    {
        var config = NoeServerRunner.CreateDemoConfig("::1", 0, Path.Combine(_root, "demo"));

        Assert.Equal("http://[::1]:0", config.Web.PrivateListen);
        Assert.Null(config.Web.PublicListen);
        Assert.Null(config.Web.LoopbackPort);
        Assert.Equal(NoeServerRunner.DemoNodeName, config.Node.Name);
        Assert.Equal(NoeHttpProtocols.Http1AndHttp2, config.Web.Protocols);
        Assert.Empty(NoeConfigValidator.Validate(config));
        Assert.Throws<ArgumentException>(() => NoeServerRunner.CreateDemoConfig("0.0.0.0", 0, _root));
    }

    // ---- surfaces ---------------------------------------------------------------------------------

    [Theory]
    [InlineData(NoeListenerKind.PublicWebhook, NoeRequestSurface.Public)]
    [InlineData(NoeListenerKind.Loopback, NoeRequestSurface.Loopback)]
    [InlineData(NoeListenerKind.PrivateUi, NoeRequestSurface.Private)]
    [InlineData((NoeListenerKind)42, NoeRequestSurface.Public)]
    public void MapSurface_MapsListenerToSurface(NoeListenerKind listener, NoeRequestSurface expected)
    {
        var context = new DefaultHttpContext();
        var items = new ConnectionItems();
        items.Items[typeof(NoeListenerKind)] = listener;
        context.Features.Set<IConnectionItemsFeature>(items);

        Assert.Equal(expected, NoeServerRunner.MapSurface(context));
    }

    [Fact]
    public void MapSurface_OutsideKestrel_IsPrivate() =>
        Assert.Equal(NoeRequestSurface.Private, NoeServerRunner.MapSurface(new DefaultHttpContext()));

    // ---- demo host ----------------------------------------------------------------------------------

    [Fact]
    public async Task DemoHost_ServesPagesHealthAndStaticAssets_OnLoopback()
    {
        var dataDir = Path.Combine(_root, "demo-host");
        var config = NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, dataDir);
        await using var app = NoeServerRunner.BuildDemoApplication(config, ["--environment", "Development"]);

        var redactor = app.Services.GetRequiredService<ISecretRedactor>();
        Assert.IsType<VaultServiceSecretRedactor>(redactor);
        Assert.IsNotType<NoOpSecretRedactor>(redactor);
        Assert.True(app.Services.GetRequiredService<HostOriginCsrfGuard>().Options.AllowAnonymousLoopbackDemo);
        Assert.True(app.Services.GetRequiredService<IOptions<NoeWebOptions>>().Value.AllowAnonymousLocalViewer);
        Assert.True(app.Services.GetRequiredService<NoeDiagnosticsOptions>().AllowAnonymousLocalAdmin);
        Assert.Null(app.Services.GetService<GitHubWebhookIngress>());
        Assert.Null(app.Services.GetService<Agent37ClientOptions>());
        Assert.Null(app.Services.GetService<Noe.Abstractions.Providers.IProviderCapabilityRegistry>());
        Assert.Null(app.Services.GetService<MainSqliteWriterActor>());

        await app.StartAsync(Ct);
        try
        {
            var address = Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses);
            var port = new Uri(address).Port;
            Assert.StartsWith("http://127.0.0.1:", address, StringComparison.Ordinal);
            using var http = new HttpClient { BaseAddress = new Uri(address) };

            foreach (var path in DemoPages.Concat([NoeHostBuilder.LivenessPath, NoeHostBuilder.ReadinessPath]))
            {
                using var response = await http.GetAsync(path, Ct);
                Assert.True(response.StatusCode == HttpStatusCode.OK, $"GET {path} -> {(int)response.StatusCode}");
            }

            var home = await http.GetStringAsync("/", Ct);
            Assert.Contains("/css/noe.css", home, StringComparison.Ordinal);
            foreach (var asset in (string[])["/css/noe.css", "/css/tokens.css", "/js/noe.js", "/manifest.webmanifest", "/sw.js", "/_content/Noe.Web/css/noe.css"])
            {
                using var response = await http.GetAsync(asset, Ct);
                Assert.True(response.StatusCode == HttpStatusCode.OK, $"GET {asset} -> {(int)response.StatusCode}");
            }

            using (var css = await http.GetAsync("/css/noe.css", Ct))
            {
                Assert.Equal("text/css", css.Content.Headers.ContentType?.MediaType);
            }

            using (var outsideAlias = await http.GetAsync("/_framework/../noe.dll", Ct))
            {
                Assert.NotEqual(HttpStatusCode.OK, outsideAlias.StatusCode);
            }

            foreach (var host in (string[])[$"127.0.0.1:{port}", $"localhost:{port}"])
            {
                using var request = new HttpRequestMessage(HttpMethod.Get, "/settings");
                request.Headers.Host = host;
                using var response = await http.SendAsync(request, Ct);
                Assert.True(response.StatusCode == HttpStatusCode.OK, $"Host {host} -> {(int)response.StatusCode}");
            }

            using (var rebinding = new HttpRequestMessage(HttpMethod.Get, "/"))
            {
                rebinding.Headers.Host = "attacker.example";
                using var response = await http.SendAsync(rebinding, Ct);
                Assert.Equal(HttpStatusCode.MisdirectedRequest, response.StatusCode);
            }
        }
        finally
        {
            await app.StopAsync(Ct);
        }
    }

    // ---- production host ------------------------------------------------------------------------------

    [Fact]
    public async Task InitializeDatabases_CreatesBothDatabases_AndReleasesTheirLocks()
    {
        var config = ProductionConfig(Path.Combine(_root, "init-node"), gitHub: false);
        var paths = NoePaths.FromConfig(config);

        await NoeServerRunner.InitializeDatabasesAsync(paths, config, Ct);
        await NoeServerRunner.InitializeDatabasesAsync(paths, config, Ct);

        Assert.True(File.Exists(paths.MainDatabase));
        Assert.True(File.Exists(paths.StreamDatabase));

        // A writer takes the same owner lock in its constructor: it must be free once initialization returns.
        await using (var writer = new MainSqliteWriterActor(paths.MainDatabase, new CommitNotifier(), new SqliteWriterOptions()))
        {
            Assert.Equal(Path.GetFullPath(paths.MainDatabase), Path.GetFullPath(writer.DatabasePath));
        }

        var identity = NoeServerRunner.ResolveNodeIdentity(paths);
        Assert.Equal(identity, NoeServerRunner.ResolveNodeIdentity(paths));
    }

    [Fact]
    public async Task Production_SharedNoeDb_WiresDurableModules_AndStartsAndStopsCleanly()
    {
        var home = Path.Combine(_root, "prod-node");
        var config = ProductionConfig(home, gitHub: true);
        var paths = NoePaths.FromConfig(config);
        var environment = new Dictionary<string, string?>(StringComparer.Ordinal) { ["AGENT37_API_KEY"] = "a37-test-key" };

        PeerId peer;
        await using (var app = await NoeServerRunner.CreateProductionApplicationAsync(
                         config, environment.GetValueOrDefault, ["--environment", "Development"], Ct))
        {
            var services = app.Services;

            // Never anonymous in production.
            Assert.False(services.GetRequiredService<HostOriginCsrfGuard>().Options.AllowAnonymousLoopbackDemo);
            Assert.False(services.GetRequiredService<IOptions<NoeWebOptions>>().Value.AllowAnonymousLocalViewer);
            Assert.False(services.GetRequiredService<NoeDiagnosticsOptions>().AllowAnonymousLocalAdmin);

            Assert.IsType<VaultServiceSecretRedactor>(services.GetRequiredService<ISecretRedactor>());
            Assert.IsType<SqliteEventStreamPositionAdapter>(services.GetRequiredService<INoeStreamPosition>());
            Assert.IsType<SqliteEventStream>(services.GetRequiredService<Noe.Abstractions.Queues.IEventStream>());
            Assert.Same(services.GetRequiredService<CloneLockRegistry>(), services.GetRequiredService<CloneLockRegistry>());
            Assert.IsType<EmptyNoeProjectionReader>(services.GetRequiredService<INoeProjectionReader>());
            Assert.IsType<HostFreezeStateProvider>(services.GetRequiredService<IFreezeStateProvider>());
            Assert.IsType<HostMergeContextProvider>(services.GetRequiredService<IMergeContextProvider>());
            Assert.IsType<HostCompactionSessionSource>(services.GetRequiredService<ICompactionSessionSource>());
            Assert.NotNull(services.GetRequiredService<GitHubWebhookIngress>());
            Assert.Equal(
                Path.Combine(paths.Blobs, "github-webhooks"),
                services.GetRequiredService<GitHubIngressOptions>().PayloadDirectory);
            Assert.NotNull(services.GetService<Agent37ClientOptions>());
            Assert.IsType<SqliteTaskFolderStore>(services.GetRequiredService<ITaskFolderStore>());
            Assert.IsType<SqlitePrStackStore>(services.GetRequiredService<IPrStackStore>());
            Assert.Equal(paths.Root, services.GetRequiredService<NoePaths>().Root);

            peer = services.GetRequiredService<NoeNodeIdentity>().PeerId;

            await app.StartAsync(Ct);
            try
            {
                var address = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses
                    .Select(a => new Uri(a))
                    .ToList();
                Assert.Equal(2, address.Count);
                using var http = new HttpClient();
                var ready = await Task.WhenAll(address.Select(async a =>
                {
                    using var response = await http.GetAsync(new Uri(a, NoeHostBuilder.ReadinessPath), Ct);
                    return response.StatusCode;
                }));
                Assert.Contains(HttpStatusCode.OK, ready);

                // Every SQLite store shares noe.db; each one initializes (idempotently) against the live writer.
                await services.GetRequiredService<Noe.Ledger.LedgerSchemaInitializer>().InitializeAsync(Ct);
                await services.GetRequiredService<Noe.Events.Execution.DurableEventsSchemaInitializer>().InitializeAsync(Ct);
                await services.GetRequiredService<Noe.Execution.Admission.SqliteCommandReceiptStore>().InitializeAsync(Ct);
                await services.GetRequiredService<Noe.Execution.Events.SqliteExecutionEventStateStore>().InitializeAsync(Ct);
                await services.GetRequiredService<Noe.Sandboxes.Lifecycle.SandboxLifecycleStore>().InitializeAsync(Ct);
                await services.GetRequiredService<Noe.Mesh.Oplog.SqliteOplogStore>().InitializeAsync(Ct);
                await services.GetRequiredService<GitHubInboxStore>().EnsureSchemaAsync(Ct);
                await Assert.IsType<Noe.Data.Journals.SqliteJournalReferenceStore>(
                    services.GetRequiredService<Noe.Data.Journals.IJournalReferenceStore>()).EnsureSchemaAsync(Ct);
                await Assert.IsType<Noe.Identity.Multiplayer.SqliteMultiplayerStore>(
                    services.GetRequiredService<Noe.Identity.Multiplayer.IMultiplayerStore>()).InitializeAsync(Ct);
                await Assert.IsType<Noe.Compaction.Handoff.SqliteHandoffDeliveryStore>(
                    services.GetRequiredService<Noe.Compaction.Handoff.IHandoffDeliveryStore>()).EnsureSchemaAsync(Ct);
                Assert.IsType<Noe.Compaction.Transfer.SqliteTransferStore>(
                    services.GetRequiredService<Noe.Compaction.Transfer.ITransferStore>());

                var main = services.GetRequiredService<MainSqliteWriterActor>();
                Assert.Equal(Path.GetFullPath(paths.MainDatabase), Path.GetFullPath(main.DatabasePath));
                Assert.Equal(Path.GetFullPath(paths.StreamDatabase),
                    Path.GetFullPath(services.GetRequiredService<StreamSqliteWriterActor>().DatabasePath));
            }
            finally
            {
                await app.StopAsync(Ct);
            }
        }

        // The authority store recorded the peer id: a restart keeps the same identity.
        Assert.Equal(peer, NoeServerRunner.ResolveNodeIdentity(paths).PeerId);
        Assert.False(IsLocked(Path.Combine(paths.Root, "noe.lock")));
    }

    [Fact]
    public async Task Production_WithoutGitHubOrAgent37_DoesNotRegisterThem_AndStillStarts()
    {
        var config = ProductionConfig(Path.Combine(_root, "plain-node"), gitHub: false);
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(
            config, static _ => null, ["--environment", "Development"], Ct);

        Assert.Null(app.Services.GetService<GitHubWebhookIngress>());
        Assert.Null(app.Services.GetService<IFreezeStateProvider>());
        Assert.Null(app.Services.GetService<Agent37ClientOptions>());
        Assert.IsType<VaultServiceSecretRedactor>(app.Services.GetRequiredService<ISecretRedactor>());
        var managed = app.Services.GetRequiredKeyedService<Noe.Abstractions.Sandboxes.ISandboxProvider>("managed");
        Assert.IsType<UnconfiguredSandboxProvider>(managed);
        await Assert.ThrowsAsync<InvalidOperationException>(() => managed.GetAsync(SandboxExternalId.New(), Ct));

        await app.StartAsync(Ct);
        try
        {
            var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses;
            using var http = new HttpClient();
            var statuses = new List<HttpStatusCode>();
            foreach (var address in addresses)
            {
                using var response = await http.GetAsync(new Uri(new Uri(address), NoeHostBuilder.ReadinessPath), Ct);
                statuses.Add(response.StatusCode);
            }

            Assert.Contains(HttpStatusCode.OK, statuses);
        }
        finally
        {
            await app.StopAsync(Ct);
        }
    }

    [Fact]
    public async Task Production_QuorumAuthority_FailsClosed()
    {
        var config = ProductionConfig(Path.Combine(_root, "quorum-node"), gitHub: false);
        config.Authority.Mode = NoeAuthorityMode.Quorum;
        config.Authority.Voters = ["a", "b", "c"];

        await Assert.ThrowsAsync<NotSupportedException>(() =>
            NoeServerRunner.CreateProductionApplicationAsync(config, static _ => null, null, Ct));
        Assert.False(File.Exists(NoePaths.FromConfig(config).MainDatabase));
    }

    [Fact]
    public void WriterOptions_AreClampedIntoWriterLimits()
    {
        var options = NoeServerRunner.CreateWriterOptions(new NoeStorageConfig
        {
            WriterMaxBatch = 10_000,
            WriterMaxBatchBytes = int.MaxValue,
            WriterMaxBatchDelayMs = 50,
        });
        Assert.Equal(256, options.MaxBatchSize);
        Assert.Equal(1 << 20, options.MaxBatchBytes);
        Assert.Equal(TimeSpan.FromMilliseconds(2), options.MaxBatchDelay);

        var noDelay = NoeServerRunner.CreateWriterOptions(new NoeStorageConfig { WriterMaxBatchDelayMs = 0 });
        Assert.Equal(TimeSpan.Zero, noDelay.MaxBatchDelay);
    }

    // ---- adapters -------------------------------------------------------------------------------------

    [Fact]
    public async Task VaultServiceSecretRedactor_MasksVaultSecrets_WithAFreshMaskerPerCall()
    {
        const string value = "sk_host_wiring_secret_value";
        var clock = new FakeTimeProvider();
        using var keys = new VaultKeyRing(VaultKeyMaterial.Generate(clock: clock), clock);
        using var vault = new VaultService(keys, new InMemoryVaultStore(), clock, AllowAll());
        var written = await vault.WriteAsync(new Principal(PrincipalKind.System), SecretScope.Global, null, "token",
            System.Text.Encoding.UTF8.GetBytes(value), default);
        Assert.True(written.IsSuccess);

        var redactor = new VaultServiceSecretRedactor(vault);
        Assert.True(redactor.IsConfigured);
        Assert.Same(vault, redactor.Vault);
        Assert.DoesNotContain(value, await redactor.RedactAsync($"before {value} after", Ct), StringComparison.Ordinal);

        // A dangling prefix in one call must not leak into (or swallow) the next call.
        Assert.Equal("plain sk_host", await redactor.RedactAsync("plain sk_host", Ct));
        Assert.Equal("_wiring tail", await redactor.RedactAsync("_wiring tail", Ct));
    }

    [Fact]
    public async Task ClaudeSeamAdapter_ReportsTheBridgeAllowlist_AndFailsUnknownCommits()
    {
        var sessions = Path.Combine(_root, "claude-sessions");
        Directory.CreateDirectory(sessions);
        string[] versions = ["2.1.0", "2.1.1"];
        var adapter = new ClaudeTranscriptCompactionSeamAdapter(new ClaudeCompactionBridge(sessions, versions),
            Substitute.For<IClaudeSessionPointers>(), versions);

        Assert.Equal(versions.Order(StringComparer.Ordinal), adapter.VerifiedCliVersions.Order(StringComparer.Ordinal));

        var staged = new Noe.Providers.Claude.Compaction.ClaudeTranscriptStaged(Guid.NewGuid(), Path.Combine(sessions, "missing.jsonl"),
            Guid.NewGuid(), Sha256Digest.New(), Sha256Digest.New(), Sha256Digest.New(), new Noe.Providers.Claude.Compaction.ClaudeTranscriptTail([], Guid.NewGuid()));
        var result = await adapter.CommitAsync(staged, Ct);
        Assert.False(result.IsSuccess);

        using var cancelled = new CancellationTokenSource();
        await cancelled.CancelAsync();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => adapter.CommitAsync(staged, cancelled.Token));
    }

    [Fact]
    public async Task FailClosedProviders_BlockMergesAndCompaction()
    {
        var project = new ProjectId("p1");
        var freeze = new HostFreezeStateProvider();
        Assert.True(await freeze.IsLocallyFrozenAsync(project, Ct));
        Assert.True(await freeze.IsAuthoritativelyFrozenAsync(project, Ct));

        var context = await new HostMergeContextProvider().GetAsync(project, null!, null, "main", Ct);
        Assert.Equal(default, context.WorkspaceId);
        Assert.Null(context.AppBypassesProtection);
        Assert.False(context.NoeOwnedBranch);
        Assert.False(context.ContributorAuthorizedUpdate);
        Assert.Empty(context.OwningThreads);

        var sessions = new HostCompactionSessionSource();
        Assert.Null(await sessions.GetCurrentAsync(ThreadId.New(), Ct));
        Assert.False(await sessions.IsUnusedAsync(null!, Ct));
    }

    [Fact]
    public void SandboxPeerStateObserver_ProjectsIntoTheInMemoryChecker()
    {
        var checker = new InMemoryPeerStateChecker();
        var peer = PeerId.New();
        new SandboxPeerStateObserverAdapter(checker).OnPeerStateChanged(peer, PeerConnectionState.Evacuating);
        Assert.Equal(PeerConnectionState.Evacuating, checker.GetPeerState(peer));

        var other = Substitute.For<IPeerStateChecker>();
        new SandboxPeerStateObserverAdapter(other).OnPeerStateChanged(peer, PeerConnectionState.Evacuating);
        Assert.Empty(other.ReceivedCalls());
    }

    [Fact]
    public async Task EmptyProjectionReader_InventsNothing()
    {
        var reader = new EmptyNoeProjectionReader("lab");
        var workspace = WorkspaceId.New();
        var shell = await reader.GetShellAsync(workspace, Ct);
        Assert.Equal("lab", shell.WorkspaceName);
        Assert.False(shell.AuthorityHealthy);
        Assert.Empty((await reader.GetSandboxesPageAsync(workspace, Ct)).Sandboxes);
        Assert.Empty(await reader.GetAuditEntriesAsync(workspace, ct: Ct));
        Assert.Null(await reader.GetChatPageAsync(ProjectId.New(), ThreadId.New(), ct: Ct));
        Assert.True((await reader.GetSettingsPageAsync(workspace, Ct)).AutoMergeFrozen);
    }

    // ---- helpers --------------------------------------------------------------------------------------

    private NoeConfig ProductionConfig(string home, bool gitHub)
    {
        var github = gitHub ? "[github]\napp_id = 12345\nwebhook_secret = \"github-webhook\"\n" : string.Empty;
        var result = new NoeConfigLoader(static _ => null, Path.Combine(_root, "home")).Parse($"""
            [node]
            role = "anchor"
            name = "wiring-node"
            data_dir = "{home.Replace("\\", "\\\\", StringComparison.Ordinal)}"
            shutdown_timeout_seconds = 5
            [web]
            private_listen = "http://127.0.0.1:0"
            public_listen = "http://127.0.0.1:0"
            [telemetry]
            enabled = false
            {github}
            """);
        Assert.True(result.IsValid, string.Join(Environment.NewLine, result.Errors));
        return result.Config;
    }

    private NoeCliContext Context(TextWriter stdout, TextWriter stderr, string? dataDir = null) => new(
        output: stdout,
        error: stderr,
        input: new StringReader(string.Empty),
        defaultDataDir: dataDir ?? Path.Combine(_root, "default-data"),
        environment: new Dictionary<string, string?>(StringComparer.Ordinal),
        userHome: Path.Combine(_root, "home"));

    private CliRun Cli(string? dataDir = null) => new(this, dataDir);

    /// <summary>Every top-level JSON value in <paramref name="text"/> (one per written error).</summary>
    private static List<JsonElement> JsonValues(string text)
    {
        var values = new List<JsonElement>();
        var reader = new Utf8JsonReader(System.Text.Encoding.UTF8.GetBytes(text), new JsonReaderOptions { AllowMultipleValues = true });
        while (JsonElement.TryParseValue(ref reader, out var element))
        {
            values.Add(element.Value);
        }

        return values;
    }

    private static bool IsLocked(string path)
    {
        if (!File.Exists(path))
        {
            return false;
        }

        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
            return false;
        }
        catch (IOException)
        {
            return true;
        }
    }

    private static IPolicyEngine AllowAll()
    {
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        return policy;
    }

    [GeneratedRegex(@"^  ([a-z][a-z0-9-]*)\s{2,}", RegexOptions.Multiline)]
    private static partial Regex CommandLine();

    private sealed class CliRun(HostWiringTests owner, string? dataDir)
    {
        private readonly StringWriter _stdout = new();
        private readonly StringWriter _stderr = new();

        public string Stdout => _stdout.ToString();

        public string Stderr => _stderr.ToString();

        public Task<int> RunAsync(params string[] args) =>
            NoeUnifiedCli.RunAsync(args, owner.Context(_stdout, _stderr, dataDir), cancellationToken: Ct);
    }

    private sealed class ConnectionItems : IConnectionItemsFeature
    {
        public IDictionary<object, object?> Items { get; set; } = new Dictionary<object, object?>();
    }
}
