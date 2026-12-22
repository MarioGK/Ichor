using System.Net;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Connections.Features;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Http;
using Microsoft.Extensions.Options;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Agents.Orchestration;
using Noe.Agents.Stacks;
using Noe.CodeAlta.Bridge;
using Noe.Host.Agents;
using Noe.Compaction.Background;
using Noe.Compaction.Claude;
using Noe.Contracts.Policy;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Execution.Admission;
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
using Noe.Web.Projections.Live;
using Noe.Web.Pty;
using Noe.Web.Streaming;
using NSubstitute;

namespace Noe.UnitTests.Host;

/// <summary>FX-HOST-WIRE: the unified <c>noe</c> CLI, the demo and production host compositions, and the host adapters.</summary>
public sealed partial class HostWiringTests : IDisposable
{
    private static readonly CancellationToken Ct = CancellationToken.None;

    private static readonly string[] CommandNames =
    [
        "auth", "init", "join", "up", "down", "status", "authority", "peer", "runner",
        "project", "secret", "mcp", "skill", "sandbox", "image", "events", "ledger", "workspace", "share",
        "team", "mission", "repo", "soul", "routine", "voice",
        "doctor", "backup", "restore", "drill",
    ];

    private static readonly string[] FontPaths =
    [
        "/fonts/jetbrains-mono-latin-wght-normal.woff2", "/fonts/instrument-sans-latin-wght-normal.woff2",
        "/fonts/jetbrains-mono/jetbrains-mono-latin-wght-normal.woff2", "/fonts/instrument-sans/instrument-sans-latin-wght-normal.woff2",
    ];

    private static readonly string[] DemoPages =
    [
        "/", "/p/noe", "/fleet", "/sandboxes", "/sandboxes?tab=recoverability", "/events", "/settings", "/analytics", "/audit", "/onboarding",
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
    public void MapSurface_UntaggedConnection_IsPublic()
    {
        // No connection items at all (outside Kestrel) and a server connection no Noe listener tagged.
        var outside = new DefaultHttpContext();
        var untagged = new DefaultHttpContext();
        untagged.Features.Set<IConnectionItemsFeature>(new ConnectionItems());

        foreach (var context in (HttpContext[])[outside, untagged])
        {
            Assert.Null(context.TryGetNoeListener());
            Assert.Equal(NoeRequestSurface.Public, NoeServerRunner.MapSurface(context));
        }

        // The convenience overload keeps its documented fallback for non-security callers.
        Assert.Equal(NoeListenerKind.PrivateUi, outside.GetNoeListener());

        var tagged = new DefaultHttpContext();
        var items = new ConnectionItems();
        items.Items[typeof(NoeListenerKind)] = NoeListenerKind.Loopback;
        tagged.Features.Set<IConnectionItemsFeature>(items);
        Assert.Equal(NoeListenerKind.Loopback, tagged.TryGetNoeListener());
    }

    [Fact]
    public async Task ScopeMiddleware_UntaggedServerConnection_ServesNothing()
    {
        var config = NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_root, "scope-untagged"));
        await using var app = NoeServerRunner.BuildDemoApplication(config);
        var pipeline = ((IApplicationBuilder)app).Build();

        var untagged = new DefaultHttpContext { RequestServices = app.Services };
        untagged.Features.Set<IConnectionItemsFeature>(new ConnectionItems());
        untagged.Request.Method = HttpMethods.Get;
        untagged.Request.Path = NoeHostBuilder.LivenessPath;
        await pipeline(untagged);
        Assert.Equal(StatusCodes.Status404NotFound, untagged.Response.StatusCode);
    }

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

            foreach (var path in DemoPages.Concat(FontPaths).Concat([NoeHostBuilder.LivenessPath, NoeHostBuilder.ReadinessPath]))
            {
                using var response = await http.GetAsync(path, Ct);
                Assert.True(response.StatusCode == HttpStatusCode.OK, $"GET {path} -> {(int)response.StatusCode}");
            }

            var home = await http.GetStringAsync("/", Ct);
            Assert.Contains("/css/noe.css", home, StringComparison.Ordinal);
            foreach (var asset in (string[])["/css/noe.css", "/css/tokens.css", "/css/t3-motion.css", "/js/noe-ui.js", "/js/noe-monaco.js", "/js/noe-voice.js", "/manifest.webmanifest", "/sw.js", "/_content/Noe.Web/css/noe.css"])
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

    [Theory]
    [InlineData("rogue-endpoint", new[] { "--Kestrel:Endpoints:Rogue:Url=http://127.0.0.1:0" })]
    [InlineData("rogue-urls", new[] { "--urls=http://127.0.0.1:0", "--preferHostingUrls=true" })]
    public async Task Host_IgnoresKestrelEndpointsAndHostingUrls_FromArguments(string name, string[] args)
    {
        var config = NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_root, name));
        await using var app = NoeServerRunner.BuildDemoApplication(config, args);

        await app.StartAsync(Ct);
        try
        {
            // Only the one Noe listener from noe.toml is bound; the rogue endpoint and hosting URLs never are.
            var address = Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses);
            using var http = new HttpClient { BaseAddress = new Uri(address) };
            using var response = await http.GetAsync("/settings", Ct);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        }
        finally
        {
            await app.StopAsync(Ct);
        }
    }

    [Fact]
    public async Task Host_PinsContentRootToTheInstallDirectory_AndDefaultsToProduction()
    {
        var config = NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_root, "content-root"));
        await using var app = NoeServerRunner.BuildDemoApplication(config);

        Assert.Equal(Environments.Production, app.Environment.EnvironmentName);
        Assert.Equal(
            Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory),
            Path.TrimEndingDirectorySeparator(app.Environment.ContentRootPath));

        await using var development = NoeServerRunner.BuildDemoApplication(
            NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_root, "content-root-dev")), ["--environment", "Development"]);
        Assert.Equal(Environments.Development, development.Environment.EnvironmentName);
    }

    [Fact]
    public async Task Host_KeepsKestrelDefaultCertificate_FromConfiguration()
    {
        // web.certificate.source = "kestrel-default" still reads Kestrel:Certificates:Default; only endpoints are dropped.
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=noe-host-wiring", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        using var certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-5), DateTimeOffset.UtcNow.AddHours(1));
        var pfx = Path.Combine(_root, "kestrel-default.pfx");
        await File.WriteAllBytesAsync(pfx, certificate.Export(X509ContentType.Pfx, "pw"), Ct);

        var config = NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_root, "kestrel-default"));
        config.Web.PrivateListen = "https://127.0.0.1:0";
        Assert.Equal(NoeCertificateSource.KestrelDefault, config.Web.Certificate.Source);
        await using var app = NoeHostBuilder.CreateWebApplication(
            [$"--Kestrel:Certificates:Default:Path={pfx}", "--Kestrel:Certificates:Default:Password=pw"], config);

        await app.StartAsync(Ct);
        try
        {
            var address = Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses);
            string? served = null;
            using var handler = new HttpClientHandler
            {
                ServerCertificateCustomValidationCallback = (_, cert, _, _) =>
                {
                    served = cert?.Thumbprint;
                    return true;
                },
            };
            using var http = new HttpClient(handler);
            using var response = await http.GetAsync(new Uri(new Uri(address), NoeHostBuilder.LivenessPath), Ct);
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            Assert.Equal(certificate.Thumbprint, served);
        }
        finally
        {
            await app.StopAsync(Ct);
        }
    }

    [Theory]
    [InlineData(new string[0], "Production")]
    [InlineData(new[] { "--environment", "Development" }, "Development")]
    [InlineData(new[] { "--environment=Staging" }, "Staging")]
    [InlineData(new[] { "--urls=http://127.0.0.1:0" }, "Production")]
    public void ResolveEnvironmentName_IsProductionUnlessTheCallerAsks(string[] args, string expected) =>
        Assert.Equal(expected, NoeHostBuilder.ResolveEnvironmentName(args));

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
            var inventory = StubProbe(services, Agent37ManagementClient.HttpClientName, HttpStatusCode.Unauthorized);

            // Never anonymous in production.
            Assert.False(services.GetRequiredService<HostOriginCsrfGuard>().Options.AllowAnonymousLoopbackDemo);
            Assert.False(services.GetRequiredService<IOptions<NoeWebOptions>>().Value.AllowAnonymousLocalViewer);
            Assert.False(services.GetRequiredService<NoeDiagnosticsOptions>().AllowAnonymousLocalAdmin);

            Assert.IsType<UnconfiguredSecretRedactor>(services.GetRequiredService<ISecretRedactor>());
            Assert.Null(services.GetService<IVaultService>());
            Assert.IsType<SqliteEventStreamPositionAdapter>(services.GetRequiredService<INoeStreamPosition>());
            Assert.IsType<SqliteEventStream>(services.GetRequiredService<Noe.Abstractions.Queues.IEventStream>());
            Assert.Same(services.GetRequiredService<CloneLockRegistry>(), services.GetRequiredService<CloneLockRegistry>());
            Assert.IsType<SqliteNoeProjectionReader>(services.GetRequiredService<INoeProjectionReader>());
            Assert.IsType<LocalHostPtySessionBridge>(services.GetRequiredService<IPtySessionBridge>());
            Assert.IsType<LiveShareSnapshotSourceProvider>(services.GetRequiredService<IShareSnapshotSourceProvider>());
            // Noe's native agents are the default runtime; nothing from the CodeAlta bridge is registered.
            Assert.IsType<NoeAgentSessionDispatcher>(services.GetRequiredService<ISessionBridgeDispatcher>());
            Assert.IsType<NoeAgentBranchRunner>(services.GetRequiredService<IBranchRunner>());
            var chat = Assert.IsType<NoeAgentChatAdapter>(services.GetRequiredService<INoeLiveChatDispatcher>());
            Assert.Same(chat, services.GetRequiredService<INoeRuntimeReadinessProvider>());
            Assert.False(chat.IsConfigured);
            var models = Assert.IsType<Noe.Host.Agents.Providers.NoeCompositeModelClient>(services.GetRequiredService<INoeModelClient>());
            Assert.Contains(models.Clients, c => c is Noe.Host.Agents.Providers.NativeHttpModelProvider);
            Assert.Contains(models.Clients, c => c is Noe.Host.Agents.Providers.CodexCliModelClient);
            Assert.Contains(models.Clients, c => c is Noe.Host.Agents.Providers.ClaudeCodeCliModelClient);
            Assert.Equal(Path.Combine(paths.Root, "agents"), services.GetRequiredService<NoeAgentSessionStore>().Root);
            Assert.Null(services.GetService<ILiveSessionEventObserver>());
            Assert.Null(services.GetService<CodeAltaBridgeOptions>());
            Assert.Null(services.GetService<CodeAltaRuntimeHostedService>());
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

                var report = await chat.CheckAsync(Ct);
                Assert.True(report.Onboarding.Sqlite);
                Assert.False(report.Onboarding.Agent37);
                Assert.False(report.Onboarding.GitHub);
                Assert.Contains("Agent 37 inventory configured (verification failed)", report.ChatStatus);
                Assert.Contains("GitHub delivery API not configured", report.ChatStatus);
                Assert.EndsWith("/instances", inventory.RequestPath);
                Assert.False(report.Onboarding.Vault);
                Assert.False(report.ChatConfigured);
                Assert.Empty(await services.GetRequiredService<IGitHubWebhookSecretSource>().GetSecretsAsync(Ct));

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
        Assert.IsType<UnconfiguredSecretRedactor>(app.Services.GetRequiredService<ISecretRedactor>());
        var managed = app.Services.GetRequiredKeyedService<Noe.Abstractions.Sandboxes.ISandboxProvider>("managed");
        Assert.IsType<UnconfiguredSandboxProvider>(managed);
        await Assert.ThrowsAsync<InvalidOperationException>(() => managed.GetAsync(SandboxExternalId.New(), Ct));

        await app.StartAsync(Ct);
        try
        {
            var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses;
            using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false });
            var statuses = new List<HttpStatusCode>();
            foreach (var address in addresses)
            {
                using var response = await http.GetAsync(new Uri(new Uri(address), NoeHostBuilder.ReadinessPath), Ct);
                statuses.Add(response.StatusCode);
                if (!response.IsSuccessStatusCode) continue;
                var icon = await http.GetByteArrayAsync(new Uri(new Uri(address), "/icons/icon.svg"), Ct);
                foreach (var method in new[] { HttpMethod.Get, HttpMethod.Head })
                {
                    using var request = new HttpRequestMessage(method, new Uri(new Uri(address), "/favicon.ico"));
                    using var favicon = await http.SendAsync(request, Ct);
                    Assert.Equal(HttpStatusCode.OK, favicon.StatusCode);
                    Assert.Equal("image/svg+xml", favicon.Content.Headers.ContentType?.MediaType);
                    Assert.Equal(method == HttpMethod.Get ? icon : Array.Empty<byte>(), await favicon.Content.ReadAsByteArrayAsync(Ct));
                }
                foreach (var path in FontPaths.Concat(["/auth/setup", "/auth/login"]))
                {
                    using var resource = await http.GetAsync(new Uri(new Uri(address), path), Ct);
                    Assert.Equal(HttpStatusCode.OK, resource.StatusCode);
                }
            }

            Assert.Contains(HttpStatusCode.OK, statuses);
        }
        finally
        {
            await app.StopAsync(Ct);
        }
    }

    [Fact]
    public async Task Production_RegistersNoEphemeralVault_AndFailsClosed()
    {
        var config = ProductionConfig(Path.Combine(_root, "vault-node"), gitHub: false);
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(config, static _ => null, null, Ct);
        var services = app.Services;

        // No in-memory store under a random per-process key: secret.set / rotate / delete answer Unavailable instead of
        // reporting "stored" and losing the value on restart.
        var isService = services.GetRequiredService<IServiceProviderIsService>();
        foreach (var type in (Type[])[typeof(IVaultService), typeof(VaultService), typeof(IVaultStore), typeof(InMemoryVaultStore), typeof(VaultKeyRing)])
        {
            Assert.False(isService.IsService(type), $"{type.Name} must not be registered in production");
        }

        // Share snapshots refuse to freeze; the redactor never passes content through unredacted.
        var redactor = Assert.IsType<UnconfiguredSecretRedactor>(services.GetRequiredService<ISecretRedactor>());
        Assert.False(redactor.IsConfigured);
        var refused = await Assert.ThrowsAsync<InvalidOperationException>(() => redactor.RedactAsync("sk_live_value", Ct).AsTask());
        Assert.Equal(UnconfiguredSecretRedactor.Message, refused.Message);
        Assert.False(services.GetRequiredService<ShareSnapshotFreezer>().CanFreeze);
        Assert.False(services.GetRequiredService<IVaultHealthProbe>().IsReady);
    }

    [Theory]
    [InlineData("NOE_VAULT_AUTO_KEY", "1")]
    [InlineData("NOE_VAULT_AUTO_KEY", "true")]
    [InlineData("NOE_VAULT_MASTER_KEY", "test-only-master-key-for-host-wiring")]
    public async Task Production_UsesExplicitVaultAndWebhookEnvironment(string name, string value)
    {
        var config = ProductionConfig(Path.Combine(_root, "keys"), gitHub: false);
        var env = new Dictionary<string, string?>
        {
            [name] = value, ["NOE_GITHUB_WEBHOOK_SECRET"] = "test-webhook-value", ["NOE_CODEALTA_READ_USER_HOME"] = "1",
            ["NOE_DEFAULT_PROVIDER"] = "google-genai", ["NOE_DEFAULT_MODEL"] = "test-model",
        };
        // Injected CodeAlta providers select the legacy bridge, which still honours its environment.
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(config, env.GetValueOrDefault, ct: Ct,
            configureModelProviders: static _ => { });
        var services = app.Services;
        Assert.IsType<CodeAltaSessionDispatcher>(services.GetRequiredService<ISessionBridgeDispatcher>());
        Assert.IsType<CodeAltaWebBridgeAdapter>(services.GetRequiredService<INoeLiveChatDispatcher>());
        var options = services.GetRequiredService<CodeAltaBridgeOptions>();
        Assert.True(options.ReadsUserHome);
        Assert.Equal("gemini", options.DefaultProvider);
        Assert.Equal("test-model", options.DefaultModel);
        Assert.True(services.GetRequiredService<IVaultHealthProbe>().IsReady);
        Assert.IsType<VaultServiceSecretRedactor>(services.GetRequiredService<ISecretRedactor>());
        Assert.True(services.GetRequiredService<ShareSnapshotFreezer>().CanFreeze);
        Assert.Equal("test-webhook-value", Assert.Single(services.GetRequiredService<GitHubIngressOptions>().WebhookSecrets));
        Assert.Equal("test-webhook-value"u8.ToArray(), Assert.Single(
            await services.GetRequiredService<IGitHubWebhookSecretSource>().GetSecretsAsync(Ct)));
    }

    [Fact]
    public async Task OnboardingSecretsEnableClientsAndOnlySuccessfulProbesReportVerified()
    {
        var config = ProductionConfig(Path.Combine(_root, "onboarding"), gitHub: false);
        config.GitHub.AppId = 12345;
        var env = new Dictionary<string, string?> { ["NOE_VAULT_AUTO_KEY"] = "1" };
        await using (var app = await NoeServerRunner.CreateProductionApplicationAsync(config, env.GetValueOrDefault, ct: Ct))
        {
            var services = app.Services;
            var inventory = StubProbe(services, Agent37ManagementClient.HttpClientName, HttpStatusCode.OK);
            var deliveries = StubProbe(services, GitHubAppClient.HttpClientName, HttpStatusCode.OK);
            await app.StartAsync(Ct);
            try
            {
                var readiness = services.GetRequiredService<INoeRuntimeReadinessProvider>();
                var empty = await readiness.CheckAsync(Ct);
                Assert.Contains("Agent 37 inventory not configured", empty.ChatStatus);
                Assert.Contains("GitHub delivery API not configured", empty.ChatStatus);
                Assert.Null(inventory.RequestPath);
                Assert.Null(deliveries.RequestPath);

                var vault = services.GetRequiredService<IVaultService>();
                async Task Save(string name, string value)
                {
                    var saved = await vault.WriteAsync(new(PrincipalKind.System), SecretScope.Global, null, name,
                        System.Text.Encoding.UTF8.GetBytes(value), Ct);
                    Assert.True(saved.IsSuccess);
                }

                await Save("AGENT37_MANAGEMENT_TOKEN", "initial-token");
                var options = services.GetRequiredService<Agent37ClientOptions>();
                Assert.Equal("initial-token", options.RequireApiKey());
                await Save("AGENT37_MANAGEMENT_TOKEN", "rotated-token");
                Assert.Equal("rotated-token", options.RequireApiKey());
                await Save("GITHUB_WEBHOOK_SECRET", "hook-secret");
                using var key = RSA.Create(2048);
                await Save("GITHUB_APP_PRIVATE_KEY", key.ExportPkcs8PrivateKeyPem());
                var hooks = services.GetRequiredService<IGitHubWebhookSecretSource>();
                Assert.Equal("hook-secret"u8.ToArray(), Assert.Single(await hooks.GetSecretsAsync(Ct)));

                var verified = await readiness.CheckAsync(Ct);
                Assert.True(verified.Onboarding.Agent37, verified.ChatStatus);
                Assert.True(verified.Onboarding.GitHub, verified.ChatStatus);
                Assert.EndsWith("/instances", inventory.RequestPath);
                Assert.Equal("/app/hook/deliveries?per_page=1", deliveries.RequestPath);
                Assert.Contains("Agent 37 inventory verified", verified.ChatStatus);
                Assert.Contains("GitHub delivery API verified", verified.ChatStatus);
                Assert.DoesNotContain("rotated-token", verified.ChatStatus);

                deliveries.Status = HttpStatusCode.Forbidden;
                var failed = await readiness.CheckAsync(Ct);
                Assert.False(failed.Onboarding.GitHub);
                Assert.Contains("GitHub delivery API configured (verification failed)", failed.ChatStatus);
            }
            finally { await app.StopAsync(Ct); }
        }

        await using (var restarted = await NoeServerRunner.CreateProductionApplicationAsync(config, env.GetValueOrDefault, ct: Ct))
            Assert.Equal("rotated-token", restarted.Services.GetRequiredService<Agent37ClientOptions>().RequireApiKey());
        env["AGENT37_API_KEY"] = "operator-key";
        await using var overridden = await NoeServerRunner.CreateProductionApplicationAsync(config, env.GetValueOrDefault, ct: Ct);
        Assert.Equal("operator-key", overridden.Services.GetRequiredService<Agent37ClientOptions>().RequireApiKey());
    }

    private static ProbeHandler StubProbe(IServiceProvider services, string name, HttpStatusCode status)
    {
        var handler = new ProbeHandler(status);
        services.GetRequiredService<IOptionsMonitor<HttpClientFactoryOptions>>().Get(name)
            .HttpMessageHandlerBuilderActions.Add(builder => builder.PrimaryHandler = handler);
        return handler;
    }

    private sealed class ProbeHandler(HttpStatusCode status) : HttpMessageHandler
    {
        internal HttpStatusCode Status { get; set; } = status;
        internal string? RequestPath { get; private set; }

        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            RequestPath = request.RequestUri!.PathAndQuery;
            return Task.FromResult(new HttpResponseMessage(Status) { Content = new StringContent("[]", null, "application/json") });
        }
    }

    [Fact]
    public async Task Production_EnvironmentWebhookAcceptsSignedDeliveryOnlyOnPublicListener()
    {
        const string secret = "wiring-test-webhook";
        const string payload = """{"zen":"Test delivery"}""";
        var config = ProductionConfig(Path.Combine(_root, "webhook"), gitHub: false);
        await using var app = await NoeServerRunner.CreateProductionApplicationAsync(config,
            name => name == "NOE_GITHUB_WEBHOOK_SECRET" ? secret : null, ct: Ct);
        await app.StartAsync(Ct);
        try
        {
            using var http = new HttpClient();
            var statuses = new List<HttpStatusCode>();
            foreach (var address in app.Urls)
            {
                using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(address), GitHubWebhookEndpoint.Route))
                {
                    Content = new StringContent(payload, System.Text.Encoding.UTF8, "application/json"),
                };
                request.Headers.Add(GitHubWebhookHeaders.Event, "ping");
                request.Headers.Add(GitHubWebhookHeaders.Delivery, "host-delivery");
                request.Headers.Add(GitHubWebhookHeaders.Signature256,
                    GitHubWebhookHeaders.ComputeSignature(System.Text.Encoding.UTF8.GetBytes(payload), secret));
                using var response = await http.SendAsync(request, Ct);
                statuses.Add(response.StatusCode);
            }
            Assert.Equal([HttpStatusCode.Accepted, HttpStatusCode.NotFound], statuses.Order());
        }
        finally { await app.StopAsync(Ct); }
    }

    [Theory]
    [InlineData("*", true)]
    [InlineData("0.0.0.0", true)]
    [InlineData("[::]", true)]
    [InlineData("[::ffff:0.0.0.0]", true)]
    [InlineData("127.0.0.1", false)]
    [InlineData("[::1]", false)]
    [InlineData("192.168.1.10", false)]
    [InlineData("localhost", false)]
    public void ListenEndpoint_IsAnyAddress_CoversEveryWildcardBind(string host, bool expected)
    {
        var endpoint = NoeListenEndpoint.Parse($"http://{host}:8443");
        Assert.Equal(expected, endpoint.IsAnyAddress);
    }

    [Fact]
    public async Task Production_WildcardBinds_NeverEnterTheHostAllowLists_AndWarnWhenEmpty()
    {
        var config = ProductionConfig(Path.Combine(_root, "wildcard-node"), gitHub: false,
            privateListen: "http://0.0.0.0:18555", publicListen: "http://[::]:18556");

        var warnings = NoeServerRunner.GetHostAllowListWarnings(config);
        Assert.Equal(2, warnings.Count);
        Assert.Contains(warnings, w => w.Contains("web.private_hostname", StringComparison.Ordinal) && w.Contains("421", StringComparison.Ordinal));
        Assert.Contains(warnings, w => w.Contains("web.public_hostname", StringComparison.Ordinal) && w.Contains("421", StringComparison.Ordinal));

        await using (var app = await NoeServerRunner.CreateProductionApplicationAsync(config, static _ => null, null, Ct))
        {
            var guards = app.Services.GetRequiredService<HostOriginCsrfGuard>().Options;
            Assert.DoesNotContain(guards.AllowedHosts, h => h.StartsWith("0.0.0.0", StringComparison.Ordinal) || h.StartsWith("[::]", StringComparison.Ordinal));
            Assert.Empty(guards.PublicHosts);
        }

        config.Web.PublicHostname = "hooks.example";
        config.Web.AllowedHosts = ["noe.internal.example"];
        Assert.Empty(NoeServerRunner.GetHostAllowListWarnings(config));
        config.Web.AllowedHosts.Clear();
        config.Web.PublicBaseUrl = "https://noe.internal.example";
        Assert.Empty(NoeServerRunner.GetHostAllowListWarnings(config));
        config.Web.PublicBaseUrl = null;
        config.Web.PrivateHostname = "noe.internal.example";
        Assert.Empty(NoeServerRunner.GetHostAllowListWarnings(config));
        await using (var named = await NoeServerRunner.CreateProductionApplicationAsync(config, static _ => null, null, Ct))
        {
            var guards = named.Services.GetRequiredService<HostOriginCsrfGuard>().Options;
            Assert.Contains("noe.internal.example", guards.AllowedHosts);
            Assert.Equal("hooks.example", Assert.Single(guards.PublicHosts));
            Assert.DoesNotContain(guards.AllowedHosts, h => h.StartsWith("0.0.0.0", StringComparison.Ordinal) || h.StartsWith("[::]", StringComparison.Ordinal));
        }

        // A specific address is still allowed (as host:port); loopback binds keep their loopback names.
        Assert.Empty(NoeServerRunner.GetHostAllowListWarnings(ProductionConfig(Path.Combine(_root, "loopback-node"), gitHub: false)));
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

    private NoeConfig ProductionConfig(string home, bool gitHub, string privateListen = "http://127.0.0.1:0",
        string publicListen = "http://127.0.0.1:0")
    {
        var github = gitHub ? "[github]\napp_id = 12345\nwebhook_secret = \"github-webhook\"\n" : string.Empty;
        var result = new NoeConfigLoader(static _ => null, Path.Combine(_root, "home")).Parse($"""
            [node]
            role = "anchor"
            name = "wiring-node"
            data_dir = "{home.Replace("\\", "\\\\", StringComparison.Ordinal)}"
            shutdown_timeout_seconds = 5
            [web]
            private_listen = "{privateListen}"
            public_listen = "{publicListen}"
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

[CollectionDefinition("Host process environment", DisableParallelization = true)]
public sealed class HostProcessEnvironmentCollection;

public sealed partial class HostWiringTests
{
    /// <summary>
    /// FX-HOST-WIRE2: ambient process state (environment variables, the working directory) never reconfigures the host.
    /// These mutate process-wide state, so they run outside the parallel phase.
    /// </summary>
    [Collection("Host process environment")]
    public sealed class ProcessEnvironment : IDisposable
    {
        private readonly string _root = Directory.CreateTempSubdirectory("noe-host-env-").FullName;

        public void Dispose()
        {
            try
            {
                Directory.Delete(_root, recursive: true);
            }
            catch (IOException)
            {
            }
        }

        [Fact]
        public async Task DevelopmentEnvironmentVariables_NeverSelectDevelopment_OrTheDeveloperExceptionPage()
        {
            using var _ = new EnvironmentScope(("ASPNETCORE_ENVIRONMENT", "Development"), ("DOTNET_ENVIRONMENT", "Development"));
            await using var app = NoeServerRunner.BuildDemoApplication(DemoConfig("env-dev"));
            Assert.Equal(Environments.Production, app.Environment.EnvironmentName);

            const string marker = "host-wiring-exception-detail-7731";
            app.MapGet("/_test/throw", (RequestDelegate)(static _ => throw new InvalidOperationException(marker)));
            await app.StartAsync(Ct);
            try
            {
                using var http = new HttpClient { BaseAddress = new Uri(Address(app)) };
                using var response = await http.GetAsync("/_test/throw", Ct);
                Assert.Equal(HttpStatusCode.InternalServerError, response.StatusCode);
                Assert.DoesNotContain(marker, await response.Content.ReadAsStringAsync(Ct), StringComparison.Ordinal);
            }
            finally
            {
                await app.StopAsync(Ct);
            }
        }

        [Fact]
        public async Task KestrelEndpointAndHostingUrlVariables_NeverAddAListener()
        {
            using var _ = new EnvironmentScope(
                ("Kestrel__Endpoints__Rogue__Url", "http://127.0.0.1:0"),
                ("ASPNETCORE_URLS", "http://127.0.0.1:0"),
                ("ASPNETCORE_PREFERHOSTINGURLS", "true"));
            await using var app = NoeServerRunner.BuildDemoApplication(DemoConfig("env-kestrel"));

            await app.StartAsync(Ct);
            try
            {
                var address = Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses);
                using var http = new HttpClient { BaseAddress = new Uri(address) };
                using var response = await http.GetAsync("/settings", Ct);
                Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            }
            finally
            {
                await app.StopAsync(Ct);
            }
        }

        [Fact]
        public async Task StaticAssets_AreServed_WhenStartedFromAnEmptyWorkingDirectory()
        {
            var original = Directory.GetCurrentDirectory();
            var empty = Directory.CreateDirectory(Path.Combine(_root, "empty-cwd")).FullName;
            Directory.SetCurrentDirectory(empty);
            try
            {
                await using var app = NoeServerRunner.BuildDemoApplication(DemoConfig("cwd"));
                Assert.Equal(Environments.Production, app.Environment.EnvironmentName);
                Assert.Equal(
                    Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory),
                    Path.TrimEndingDirectorySeparator(app.Environment.ContentRootPath));

                await app.StartAsync(Ct);
                try
                {
                    using var http = new HttpClient { BaseAddress = new Uri(Address(app)) };
                    Assert.Contains("href=\"/css/noe.bundle.css?v=", await http.GetStringAsync("/", Ct), StringComparison.Ordinal);
                    foreach (var asset in (string[])["/css/noe.bundle.css", "/css/noe.css", "/css/tokens.css", "/css/t3-motion.css", "/js/noe-ui.js", "/js/noe-monaco.js", "/js/noe-voice.js", "/manifest.webmanifest", "/sw.js", "/_content/Noe.Web/css/noe.css"])
                    {
                        using var response = await http.GetAsync(asset, Ct);
                        Assert.True(response.StatusCode == HttpStatusCode.OK, $"GET {asset} -> {(int)response.StatusCode}");
                    }

                    using var css = await http.GetAsync("/css/noe.css", Ct);
                    Assert.Equal("text/css", css.Content.Headers.ContentType?.MediaType);
                }
                finally
                {
                    await app.StopAsync(Ct);
                }

                Assert.Empty(Directory.EnumerateFileSystemEntries(empty));
            }
            finally
            {
                Directory.SetCurrentDirectory(original);
            }
        }

        private NoeConfig DemoConfig(string name) => NoeServerRunner.CreateDemoConfig("127.0.0.1", 0, Path.Combine(_root, name));

        private static string Address(WebApplication app) =>
            Assert.Single(app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses);

        /// <summary>Sets process environment variables and restores the previous values on dispose.</summary>
        private sealed class EnvironmentScope : IDisposable
        {
            private readonly List<(string Name, string? Value)> _previous = [];

            public EnvironmentScope(params (string Name, string? Value)[] variables)
            {
                foreach (var (name, value) in variables)
                {
                    _previous.Add((name, Environment.GetEnvironmentVariable(name)));
                    Environment.SetEnvironmentVariable(name, value);
                }
            }

            public void Dispose()
            {
                foreach (var (name, value) in _previous)
                {
                    Environment.SetEnvironmentVariable(name, value);
                }
            }
        }
    }
}
