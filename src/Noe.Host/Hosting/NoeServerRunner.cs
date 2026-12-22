using System.Diagnostics;
using System.Globalization;
using System.Net;
using System.Text;
using CodeAlta.Agent;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Hosting.StaticWebAssets;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Primitives;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Sandboxes;
using Noe.Abstractions.Ui;
using Noe.Agents.Orchestration;
using Noe.Agents.Stacks;
using Noe.Authority.ModeA;
using Noe.CodeAlta.Bridge;
using Noe.Compaction.Adapters;
using Noe.Compaction.Background;
using Noe.Compaction.Handoff;
using Noe.Compaction.Transfer;
using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data;
using Noe.Data.Backup;
using Noe.Data.Journals;
using Noe.Data.Writers;
using Noe.Events.Bus;
using Noe.Events.Execution;
using Noe.Execution.Admission;
using Noe.Execution.Events;
using Noe.Git.Worktrees;
using Noe.GitHub.Ingress;
using Noe.GitHub.Merge;
using Noe.GitHub.Verification;
using Noe.Host.Agents;
using Noe.Host.Agents.Providers;
using Noe.Host.Agents.Servers;
using Noe.Host.Cli.Core;
using Noe.Host.Cli.Diagnostics;
using Noe.Host.Config;
using Noe.Identity.Multiplayer;
using Noe.Identity.Sessions;
using Noe.Identity.Shares;
using Noe.Ledger;
using Noe.Mesh.Oplog;
using Noe.Mesh.Replication;
using Noe.Mesh.Transport;
using Noe.Policy.Service;
using Noe.Primitives;
using Noe.Provider.OpenCode;
using Noe.Provider.Pi;
using Noe.Providers.Claude;
using Noe.Providers.Codex;
using Noe.Providers.Registry;
using Noe.Queues.Engine;
using Noe.Queues.Stream;
using Noe.Registry.Mcp;
using Noe.Registry.Skills;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.Bootstrap;
using Noe.Sandboxes.Budget;
using Noe.Sandboxes.Lifecycle;
using Noe.Sandboxes.Placement;
using Noe.Sandboxes.Snapshots;
using Noe.Secrets.Service;
using Noe.Vpn;
using Noe.Web;
using Noe.Web.Assets;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Endpoints;
using Noe.Web.Fleet;
using Noe.Web.Middleware;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Pty;
using Noe.Web.Push;
using Noe.Web.Realtime;
using Noe.Web.Streaming;
using Noe.Web.Voice;

namespace Noe.Host.Hosting;

/// <summary>Durable identity of this node: its peer id and the incarnation its oplog entries are stamped with.</summary>
/// <param name="PeerId">Stable peer id (authority, admission and mesh).</param>
/// <param name="Incarnation">Oplog incarnation; changes only when a restore installs a new one.</param>
public sealed record NoeNodeIdentity(PeerId PeerId, PeerIncarnationId Incarnation)
{
    public PeerIncarnation ToPeerIncarnation() => new(PeerId, Incarnation);
}

/// <summary>
/// <c>noe up</c>: builds and runs the Noe web host. <c>--demo</c> is a loopback-only, in-memory, seeded node that needs no
/// <c>noe.toml</c> and no credentials; the production node initializes <c>noe.db</c> and <c>noe-stream.db</c> before the
/// host starts and wires the durable SQLite-backed modules.
/// </summary>
public sealed partial class NoeServerRunner : INoeServerRunner
{
    /// <summary>Default <c>--demo</c> port (the desktop loopback port).</summary>
    public const int DefaultDemoPort = NoeWebConfig.DefaultDesktopLoopbackPort;

    /// <summary><c>node.name</c> of a demo node.</summary>
    public const string DemoNodeName = "noe-demo";

    /// <summary>Environment variable that enables the Agent 37 sandbox provider in production.</summary>
    public const string Agent37ApiKeyVariable = "AGENT37_API_KEY";

    /// <summary>Files under the data dir that keep the node identity until the authority store records it.</summary>
    public const string PeerIdFileName = "node-peer-id";

    public const string IncarnationFileName = "node-incarnation";

    private static readonly string[] RootStaticAssetPrefixes =
        ["/css/", "/js/", "/fonts/", "/icons/", "/vendor/", "/favicon.ico", "/manifest.webmanifest", "/sw.js", "/offline.html"];

    private static readonly string[] LoopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

    private const string WebStaticAssetsBase = "_content/Noe.Web";

    private readonly NoeCliContext _context;

    public NoeServerRunner(NoeCliContext context)
    {
        _context = context ?? throw new ArgumentNullException(nameof(context));
    }

    /// <summary>
    /// Maps the Kestrel listener that accepted the request to the guard/share surface. The public webhook listener is
    /// <see cref="NoeRequestSurface.Public"/>, the desktop loopback listener <see cref="NoeRequestSurface.Loopback"/>, the
    /// private UI listener <see cref="NoeRequestSurface.Private"/>; an untagged connection (no Noe listener accepted it)
    /// and anything unknown are treated as public.
    /// </summary>
    public static NoeRequestSurface MapSurface(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        return context.TryGetNoeListener() switch
        {
            NoeListenerKind.PublicWebhook => NoeRequestSurface.Public,
            NoeListenerKind.Loopback => NoeRequestSurface.Loopback,
            NoeListenerKind.PrivateUi => NoeRequestSurface.Private,
            _ => NoeRequestSurface.Public,
        };
    }

    public Task<int> RunAsync(NoeUpOptions options, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(options);
        return options.Demo ? RunDemoAsync(options, ct) : RunProductionAsync(options, ct);
    }

    // ---------------------------------------------------------------- demo

    /// <summary>
    /// Normalizes a <c>--demo</c> bind address. Only <c>127.0.0.1</c>, <c>localhost</c> (both bind <c>127.0.0.1</c>),
    /// <c>::1</c> and <c>[::1]</c> (bind <c>[::1]</c>) are accepted; <see langword="null"/> means <c>127.0.0.1</c>.
    /// </summary>
    public static bool TryResolveDemoBindHost(string? bind, out string host)
    {
        var trimmed = bind?.Trim();
        if (string.IsNullOrEmpty(trimmed) || trimmed == "127.0.0.1" || string.Equals(trimmed, "localhost", StringComparison.OrdinalIgnoreCase))
        {
            host = "127.0.0.1";
            return true;
        }

        if (trimmed is "::1" or "[::1]")
        {
            host = "[::1]";
            return true;
        }

        host = string.Empty;
        return false;
    }

    /// <summary>
    /// The demo configuration: one plain-http private listener on loopback, no public or extra loopback listener,
    /// telemetry export off.
    /// </summary>
    /// <param name="bindHost">A host from <see cref="TryResolveDemoBindHost"/>.</param>
    /// <param name="port">Listener port; 0 picks a free port.</param>
    /// <param name="dataDir">Data directory for <c>noe.lock</c>.</param>
    public static NoeConfig CreateDemoConfig(string bindHost, int port, string dataDir)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(bindHost);
        ArgumentException.ThrowIfNullOrWhiteSpace(dataDir);
        ArgumentOutOfRangeException.ThrowIfNegative(port);
        ArgumentOutOfRangeException.ThrowIfGreaterThan(port, 65535);
        if (!TryResolveDemoBindHost(bindHost, out var host))
        {
            throw new ArgumentException("Demo mode binds loopback only (127.0.0.1, localhost, ::1).", nameof(bindHost));
        }

        return new NoeConfig
        {
            Node = new NoeNodeConfig
            {
                Name = DemoNodeName,
                Role = NoeNodeRole.Desktop,
                DataDir = Path.GetFullPath(dataDir),
            },
            Web = new NoeWebConfig
            {
                PrivateListen = $"http://{host}:{port.ToString(CultureInfo.InvariantCulture)}",
                PublicListen = null,
                LoopbackPort = null,
                Protocols = NoeHttpProtocols.Http1AndHttp2,
            },
            Telemetry = new NoeTelemetryConfig { Enabled = false },
        };
    }

    /// <summary>
    /// Builds (does not start) the demo host: seeded in-memory projections and event stream, anonymous loopback viewing
    /// and local admin, demo bot replies and the demo PTY. No GitHub, Agent 37, provider registry or SQLite writer.
    /// </summary>
    public static WebApplication BuildDemoApplication(NoeConfig config, string[]? args = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        var privateEndpoint = NoeListenEndpoint.Parse(config.Web.PrivateListen);
        if (!string.IsNullOrEmpty(config.Web.PublicListen) || config.Web.LoopbackPort is > 0
            || !IsLoopbackListenHost(privateEndpoint.Host))
        {
            throw new ArgumentException("A demo host has exactly one loopback listener.", nameof(config));
        }

        var app = NoeHostBuilder.CreateWebApplication(args ?? [], config, services =>
        {
            services.AddSingleton(TimeProvider.System);
            services.TryAddSingleton<CloneLockRegistry>();
            services.AddNoePolicy();
            services.AddNoeVaultService();
            services.TryAddSingleton<ISecretRedactor, VaultServiceSecretRedactor>();
            services.AddNoeShareSnapshots();
            services.AddNoeIdentitySessions(configureGuards: guards =>
            {
                guards.AllowAnonymousLoopbackDemo = true;
                guards.StaticPathPrefixes.Add("/favicon.ico");
                AddLoopbackHosts(guards, privateEndpoint.Port);
            });
            services.AddNoeMultiplayer();
            services.AddNoeDiagnostics(o => o.AllowAnonymousLocalAdmin = true);
            services.AddNoeSeededProjections();
            services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
            services.AddNoeInMemoryEventStream();
            services.AddSingleton<INoeStreamPosition>(sp => sp.GetRequiredService<InMemoryNoeEventStream>());
            AddInteractiveWeb(services, NoePaths.FromConfig(config).Root, isDemo: true);
            services.TryAddSingleton<INoeQueue, DemoUnavailableNoeQueue>();
            services.AddNoeWebPush();
            services.AddNoeDemoWebPty();
        });

        MapPipeline(app, mapGitHubWebhook: false);
        return app;
    }

    private async Task<int> RunDemoAsync(NoeUpOptions options, CancellationToken ct)
    {
        var error = _context.Error;
        if (options.PublicPort is not null)
        {
            error.WriteLine("Security error: --demo never opens a public listener; remove --public-port.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        if (!TryResolveDemoBindHost(options.Bind, out var host))
        {
            error.WriteLine($"Security error: --demo binds loopback only; '{options.Bind}' is not 127.0.0.1, localhost or ::1.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var port = options.Port ?? DefaultDemoPort;
        if (port is < 0 or > 65535)
        {
            error.WriteLine($"--port must be between 1 and 65535 (got {port.ToString(CultureInfo.InvariantCulture)}).");
            return NoeCliExitCodes.UsageOrValidation;
        }

        // `noe up` always passes the resolved data dir; only an explicit, non-default one is kept. Otherwise the demo
        // runs in a fresh private temp dir so it never touches (or locks) a real node's data.
        string? tempDir = null;
        string dataDir;
        if (IsExplicitDataDir(options.DataDir))
        {
            dataDir = Path.GetFullPath(options.DataDir!);
        }
        else
        {
            tempDir = CreatePrivateTempDirectory();
            dataDir = tempDir;
        }

        try
        {
            var config = CreateDemoConfig(host, port, dataDir);
            await using var app = BuildDemoApplication(config);
            return await RunUntilShutdownAsync(app, "Noe demo", options.OpenBrowser, pidPaths: null, ct).ConfigureAwait(false);
        }
        finally
        {
            if (tempDir is not null)
            {
                TryDeleteDirectory(tempDir);
            }
        }
    }

    // ---------------------------------------------------------------- production

    /// <summary>
    /// Creates or migrates <c>noe.db</c> (with its pre-migration backup) and creates <c>noe-stream.db</c>. Must run
    /// before any SQLite writer is constructed: both take the same per-database owner lock.
    /// </summary>
    public static async Task InitializeDatabasesAsync(NoePaths paths, NoeConfig config, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(paths);
        ArgumentNullException.ThrowIfNull(config);
        paths.EnsureCreated();
        var initializer = new NoeDbInitializer(CreateWriterOptions(config.Storage));
        await initializer.InitializeAsync(paths.MainDatabase, paths.Backups, ct).ConfigureAwait(false);
        await initializer.EnsureStreamDatabaseInitializedAsync(paths.StreamDatabase, StreamSchemaSql.InitializeStreamDbAsync, ct)
            .ConfigureAwait(false);
    }

    /// <summary>
    /// Resolves this node's identity: the peer id the authority store recorded (else the one kept beside it, else a new
    /// one) and the incarnation a restore installed (else the kept one, else a new one). New values are written to the
    /// data dir (0600) so a restart reuses them.
    /// </summary>
    public static NoeNodeIdentity ResolveNodeIdentity(NoePaths paths)
    {
        ArgumentNullException.ThrowIfNull(paths);
        var stored = ReadAuthorityLocalState(paths.MainDatabase);

        var peerId = stored.TryGetValue("local_peer_id", out var peerText) && PeerId.TryParse(peerText, out var storedPeer)
            ? storedPeer
            : ReadOrCreateIdentityFile(paths, PeerIdFileName, static text => PeerId.TryParse(text, out var p) ? p : null,
                static () => PeerId.New(), static p => p.Value);

        var incarnation = stored.TryGetValue("peer_incarnation", out var incarnationText)
            && PeerIncarnationId.TryParse(incarnationText, out var storedIncarnation)
                ? storedIncarnation
                : ReadOrCreateIdentityFile(paths, IncarnationFileName,
                    static text => PeerIncarnationId.TryParse(text, out var i) ? i : null,
                    static () => PeerIncarnationId.New(), static i => i.ToString());

        return new NoeNodeIdentity(peerId, incarnation);
    }

    /// <summary>
    /// Initializes both databases, resolves the node identity and builds (does not start) the production host.
    /// </summary>
    /// <param name="config">A validated configuration.</param>
    /// <param name="getEnvironmentVariable">Lookup for host and provider credentials.</param>
    /// <param name="args">Host arguments (e.g. <c>--environment Development</c>).</param>
    /// <param name="ct">Cancels database initialization.</param>
    /// <param name="configureModelProviders">Optional additional CodeAlta providers, including offline executors.</param>
    public static async Task<WebApplication> CreateProductionApplicationAsync(NoeConfig config,
        Func<string, string?>? getEnvironmentVariable = null, string[]? args = null, CancellationToken ct = default,
        Action<ModelProviderRegistry>? configureModelProviders = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        var errors = NoeConfigValidator.Validate(config);
        if (errors.Count > 0)
        {
            throw new NoeConfigException(errors);
        }

        if (config.Authority.Mode == NoeAuthorityMode.Quorum)
        {
            throw new NotSupportedException(
                "authority.mode = \"quorum\" needs voter endpoints, which [authority].voters does not carry yet; run this node in anchor mode.");
        }

        var paths = NoePaths.FromConfig(config);
        await InitializeDatabasesAsync(paths, config, ct).ConfigureAwait(false);
        var identity = ResolveNodeIdentity(paths);
        return BuildProductionApplication(config, identity, getEnvironmentVariable, args, configureModelProviders);
    }

    /// <summary>
    /// Builds (does not start) the production host. Call <see cref="InitializeDatabasesAsync"/> first;
    /// <see cref="CreateProductionApplicationAsync"/> does both in order.
    /// </summary>
    public static WebApplication BuildProductionApplication(NoeConfig config, NoeNodeIdentity identity,
        Func<string, string?>? getEnvironmentVariable = null, string[]? args = null,
        Action<ModelProviderRegistry>? configureModelProviders = null)
    {
        ArgumentNullException.ThrowIfNull(config);
        ArgumentNullException.ThrowIfNull(identity);
        if (config.Authority.Mode == NoeAuthorityMode.Quorum)
        {
            throw new NotSupportedException(
                "authority.mode = \"quorum\" needs voter endpoints, which [authority].voters does not carry yet; run this node in anchor mode.");
        }

        getEnvironmentVariable ??= Environment.GetEnvironmentVariable;
        var paths = NoePaths.FromConfig(config);
        var webhookSecret = getEnvironmentVariable("NOE_GITHUB_WEBHOOK_SECRET");
        var agent37ApiKey = getEnvironmentVariable(Agent37ApiKeyVariable);

        var app = NoeHostBuilder.CreateWebApplication(args ?? [], config, services =>
            AddProductionServices(services, config, paths, identity, agent37ApiKey, webhookSecret,
                getEnvironmentVariable, configureModelProviders));

        if (string.IsNullOrWhiteSpace(agent37ApiKey) && app.Services.GetService<Agent37ClientOptions>() is { } agent37)
            agent37.ApiKeyProvider = app.Services.GetRequiredService<VaultIntegrationSecrets>().GetAgent37Key;

        foreach (var warning in GetHostAllowListWarnings(config))
        {
            LogHostAllowListWarning(app.Logger, warning);
        }

        MapPipeline(app, mapGitHubWebhook: app.Services.GetService<GitHubIngressOptions>() is not null);
        return app;
    }

    /// <summary>GitHub ingress, verification and merge are wired when an App id or a webhook secret is configured.</summary>
    public static bool IsGitHubEnabled(NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        return config.GitHub.AppId is not null || !string.IsNullOrWhiteSpace(config.GitHub.WebhookSecret);
    }

    /// <summary>Maps <c>[storage]</c> onto writer options, clamped into the ranges the writer accepts.</summary>
    public static SqliteWriterOptions CreateWriterOptions(NoeStorageConfig storage)
    {
        ArgumentNullException.ThrowIfNull(storage);
        var delay = storage.WriterMaxBatchDelayMs <= 0
            ? TimeSpan.Zero
            : TimeSpan.FromMilliseconds(Math.Clamp(storage.WriterMaxBatchDelayMs, 1, 2));
        return new SqliteWriterOptions
        {
            MaxBatchSize = Math.Clamp(storage.WriterMaxBatch, 1, 256),
            MaxBatchBytes = Math.Clamp(storage.WriterMaxBatchBytes, 1, 1 << 20),
            MaxBatchDelay = delay,
            CacheSizeMb = Math.Max(1, storage.CacheSizeMb),
            MmapSizeMb = Math.Max(0, storage.MmapSizeMb),
            JournalSizeLimitMb = Math.Max(0, storage.JournalSizeLimitMb),
        };
    }

    private static void AddProductionServices(IServiceCollection services, NoeConfig config, NoePaths paths,
        NoeNodeIdentity identity, string? agent37ApiKey, string? webhookSecret, Func<string, string?> getEnvironmentVariable,
        Action<ModelProviderRegistry>? configureModelProviders)
    {
        var root = paths.Root;
        var localPeer = identity.PeerId;
        var incarnation = identity.ToPeerIncarnation();
        var mainConnectionString = new SqliteConnectionStringBuilder
        {
            DataSource = paths.MainDatabase,
            Mode = SqliteOpenMode.ReadWrite,
            Pooling = false,
        }.ToString();

        services.AddSingleton(TimeProvider.System);
        services.AddSingleton(identity);
        services.TryAddSingleton<CloneLockRegistry>();

        // First hosted service after the lifecycle lock: schemas no module creates itself.
        services.AddHostedService<NoeSqliteStoreSchemaInitializer>();

        // Storage. The writers open their databases lazily (first resolution, never before the host builds).
        services.AddNoeData(root);
        services.AddNoeSqliteWriters(root, CreateWriterOptions(config.Storage));
        services.AddNoeEventStream();
        services.TryAddSingleton<INoeStreamPosition, SqliteEventStreamPositionAdapter>();
        services.AddNoeQueueEngine();
        services.AddNoeJournals(o => o.DataDirectory = root);
        services.AddSqliteJournalReferenceStore();
        services.AddNoeBackupRestore();
        services.AddNoeLedger();

        services.AddNoePolicy();
        var keyFile = getEnvironmentVariable("NOE_VAULT_KEY_FILE");
        var masterKey = getEnvironmentVariable("NOE_VAULT_MASTER_KEY");
        var auto = getEnvironmentVariable("NOE_VAULT_AUTO_KEY");
        var autoKey = auto == "1" || string.Equals(auto, "true", StringComparison.OrdinalIgnoreCase);
        var hasVault = autoKey || !string.IsNullOrWhiteSpace(keyFile) || !string.IsNullOrWhiteSpace(masterKey);
        services.AddSingleton<VaultIntegrationSecrets>();
        if (hasVault)
        {
            services.AddSingleton<ISecretRedactor, VaultServiceSecretRedactor>();
            services.AddNoeProductionVault(o =>
            {
                o.DataDirectory = root;
                o.KeyFile = keyFile;
                o.MasterKey = masterKey;
                o.AllowAutoGeneratedKeyFile = autoKey;
            });
        }
        else
        {
            services.AddSingleton<ISecretRedactor>(UnconfiguredSecretRedactor.Instance);
            services.AddSingleton<IVaultHealthProbe, UnconfiguredVaultHealthProbe>();
        }

        // Noe's native agents serve live chat and workers. The CodeAlta bridge is kept only for callers that inject
        // CodeAlta model providers (offline executors in compatibility tests).
        var legacyCodeAlta = configureModelProviders is not null;
        if (legacyCodeAlta)
        {
            services.AddNoeCodeAltaBridge(new CodeAltaBridgeOptions
            {
                DataDir = root,
                DefaultWorkspaceRoot = Path.Combine(root, "workspaces"),
                EnvironmentLookup = getEnvironmentVariable,
                DefaultProvider = getEnvironmentVariable("NOE_DEFAULT_PROVIDER"),
                DefaultModel = getEnvironmentVariable("NOE_DEFAULT_MODEL"),
                ReadsUserHome = string.Equals(getEnvironmentVariable("NOE_CODEALTA_READ_USER_HOME"), "1", StringComparison.OrdinalIgnoreCase),
                ConfigureModelProviders = configureModelProviders,
            });
            CodeAltaWebBridgeAdapter.Register(services);
        }
        else
        {
            // The coordinator never runs work itself. Model calls and project file tools go to connected servers.
            services.AddNoeServers();
            services.AddNoeNativeAgents(root);
        }
        services.AddNoeLiveProjections(paths.MainDatabase);
        if (legacyCodeAlta)
        {
            // Resolve the pool only when a callback runs. Its constructor consumes the subscription service.
            services.AddSingleton<CodeAltaTeamRuntimePool>();
            services.AddSingleton<Func<WorkspaceId, Task>>(sp =>
                team => sp.GetRequiredService<CodeAltaTeamRuntimePool>().InvalidateTeamAsync(team));
            services.AddSingleton<Func<WorkspaceId, string, string, bool?>>(sp =>
                (team, key, model) => sp.GetRequiredService<CodeAltaTeamRuntimePool>().GetAudioSupport(team, key, model));
        }
        services.AddNoeProductionShareSnapshots(root);
        services.AddNoeIdentitySessions(configureGuards: guards => ConfigureProductionGuards(guards, config));
        services.AddNoeIdentityJsonStore(Path.Combine(root, "identity.json"));
        services.AddNoeMultiplayer();
        services.AddNoeSqliteMultiplayerStore();

        // Authority (Mode A; Mode B is refused before this point) and thread transfer.
        var localRole = ToNodeRole(config.Node.Role);
        services.AddNoeAuthorityModeA(new ModeAOptions(
            localPeer,
            localRole,
            InitialAnchor: localRole == NodeRole.Anchor ? localPeer : default,
            ResolvePeerRole: static _ => null,
            CoCommit: SqliteTransferStore.CoCommitAsync));
        services.TryAddSingleton<ITransferSourceRuntime, UnconfiguredTransferSourceRuntime>();
        services.TryAddSingleton<ITransferDestinationRuntime, UnconfiguredTransferDestinationRuntime>();
        services.AddNoeThreadTransfer(Path.Combine(root, "transfer-spool"));
        services.AddNoeSqliteHandoffDeliveryStore();

        // Execution and events.
        services.TryAddSingleton<ISessionBridgeDispatcher, UnconfiguredSessionBridgeDispatcher>();
        services.AddNoeCommandAdmission(localPeer);
        services.AddNoeExecutionEvents();
        services.AddNoeSqliteExecutionStateStore();
        services.AddNoeEventBus();
        services.AddNoeSqliteEventBusStores();
        services.AddNoeDurableEvents(o => o.Storage = DurableEventsStorage.Sqlite);

        // Mesh: transport, replication and oplog, fail-closed until a wire transport and domain replayer exist.
        services.TryAddSingleton<IPeerWireDialer, UnconfiguredPeerWireDialer>();
        services.TryAddSingleton<UnconfiguredOplogDeltaReplayer>();
        services.TryAddSingleton<IOplogDeltaReplayer>(sp => sp.GetRequiredService<UnconfiguredOplogDeltaReplayer>());
        services.TryAddSingleton<ISnapshotStateApplier>(sp => sp.GetRequiredService<UnconfiguredOplogDeltaReplayer>());
        services.AddNoeMeshTransportAndReplication(incarnation);
        services.AddNoeMeshOplog(incarnation);
        services.TryAddSingleton<ISandboxPeerStateObserver, SandboxPeerStateObserverAdapter>();
        services.AddNoeVpn(o =>
        {
            o.ManagementUrl = new Uri(config.Mesh.ManagementUrl, UriKind.Absolute);
            o.DeploymentMode = config.Mesh.Deployment switch
            {
                NoeMeshDeployment.SelfHosted => MeshDeploymentMode.SelfHosted,
                NoeMeshDeployment.Direct => MeshDeploymentMode.Direct,
                _ => MeshDeploymentMode.CloudByop,
            };
            o.DataDirectory = Path.Combine(root, "netbird");
        });

        // Sandboxes.
        var agent37Provider = ToAgent37ProviderOptions(config.Sandboxes.Agent37);
        services.TryAddSingleton(agent37Provider);
        services.AddNoeSandboxBootstrap();
        services.AddNoeSandboxBudgetSqlite();
        services.AddNoeSandboxPlacement();
        services.AddNoeSqlitePlacementPersistence();
        services.AddNoeSandboxSnapshotsSqlite();
        services.TryAddSingleton<ISandboxDrainHook, UnconfiguredSandboxDrainHook>();
        var enableAgent37 = hasVault || !string.IsNullOrWhiteSpace(agent37ApiKey);
        if (!enableAgent37)
        {
            // No Agent 37: the lifecycle arbiter still needs a managed provider and a heartbeat; both refuse everything.
            services.TryAddKeyedSingleton<ISandboxProvider>("managed", static (_, _) => new UnconfiguredSandboxProvider());
            services.TryAddSingleton<ISandboxHeartbeat, UnconfiguredSandboxHeartbeat>();
        }

        services.AddNoeSandboxLifecycle(agent37Provider);
        if (enableAgent37)
        {
            services.AddNoeAgent37(o =>
            {
                o.Provider = agent37Provider;
                // A vault-backed delegate is bound to the application service provider after Build.
                o.ApiKeyProvider = () => agent37ApiKey ?? string.Empty;
            });
            if (!legacyCodeAlta) services.AddNoeAgent37Servers(root, identity.PeerId.Value);
        }

        // Registry and agents.
        services.AddNoeSkills(o => o.StoreFilePath = Path.Combine(root, "skills.json"));
        services.AddNoeMcpRegistry(o => o.StoreFilePath = Path.Combine(root, "mcp.json"));
        services.TryAddSingleton<IBranchRunner, UnconfiguredBranchRunner>();
        services.AddNoeAgentOrchestration();
        services.TryAddSingleton<ITaskFolderStore>(_ => new SqliteTaskFolderStore(mainConnectionString));
        services.TryAddSingleton<IPrStackStore>(_ => new SqlitePrStackStore(mainConnectionString));
        services.AddNoeStackedPrsAndTaskFolders(o => o.WorktreeRoot = Path.Combine(root, "worktrees"));

        // Compaction (adapters before the providers that consume them) and providers.
        services.TryAddSingleton<ICompactionSessionSource, HostCompactionSessionSource>();
        services.AddNoeCompactionAdapters();
        if (legacyCodeAlta)
        {
            services.AddSingleton<CodeAltaLiveCompactionSessions>();
            services.AddSingleton(sp => ActivatorUtilities.CreateInstance<BackgroundCompactionService>(sp,
                sp.GetRequiredService<CodeAltaLiveCompactionSessions>()));
        }
        services.AddNoeBackgroundCompaction();
        services.AddSingleton<ProjectBotMemoryProvider>();
        services.AddSingleton<Func<WorkspaceId, ProjectId, CancellationToken, Task<string>>>(sp =>
            sp.GetRequiredService<ProjectBotMemoryProvider>().ReadAsync);
        services.AddSingleton<ProjectBotCompactionCoordinator>();
        // The native engine registered its own in-place compaction hook above.
        if (legacyCodeAlta) services.AddSingleton<WorkboardCompactionHook>(sp => async (project, bot, count, afterAdoption, ct) =>
        {
            if (sp.GetRequiredService<LiveWorkboardStore>().BotWorkspace(project, bot) is not { } workspace ||
                await sp.GetRequiredService<CodeAltaLiveCompactionSessions>().GetCurrentAsync(bot, ct) is not { } context)
                return;
            // ProjectBotMemoryProvider reads the soul, checklist and repository map before and
            // after compaction. Only mark the board compacted when the coordinator adopted it.
            var coordinator = sp.GetRequiredService<ProjectBotCompactionCoordinator>();
            if (coordinator.TryTrigger(workspace, project, context, count, out var completion, ct) &&
                await completion is not null)
                afterAdoption();
        });
        services.AddNoePiProvider();
        services.AddNoeCodexProvider();
        services.AddNoeOpenCodeProvider();
        services.AddNoeClaudeCodeProvider(o => o.ConfigDirectory = Path.Combine(root, "claude-config"));
        services.AddNoeProviders();

        // GitHub (conditional).
        if (hasVault || IsGitHubEnabled(config) || !string.IsNullOrWhiteSpace(webhookSecret))
        {
            services.TryAddSingleton<IFreezeStateProvider, HostFreezeStateProvider>();
            services.TryAddSingleton<IMergeContextProvider, HostMergeContextProvider>();
            if (string.IsNullOrWhiteSpace(webhookSecret))
                services.AddSingleton<IGitHubWebhookSecretSource>(sp => sp.GetRequiredService<VaultIntegrationSecrets>());
            services.AddSingleton<IGitHubAppPrivateKeySource>(sp => sp.GetRequiredService<VaultIntegrationSecrets>());
            services.AddNoeGitHubIngress(
                ingress =>
                {
                    ingress.PayloadDirectory = Path.Combine(paths.Blobs, "github-webhooks");
                    ingress.MaxBodyBytes = Math.Min(config.GitHub.WebhookMaxBodyBytes, GitHubIngressOptions.DefaultMaxBodyBytes);
                    ingress.AppId = config.GitHub.AppId;
                    if (!string.IsNullOrWhiteSpace(webhookSecret))
                        ingress.WebhookSecrets.Add(webhookSecret);
                    ingress.RequirePublicListener = !string.IsNullOrEmpty(config.Web.PublicListen);
                    ingress.IsPublicListener = static context => context.TryGetNoeListener() == NoeListenerKind.PublicWebhook;

                    // The onboarding wizard may supply the credentials after startup.
                    ingress.ReconcileOnStartup = false;
                },
                client =>
                {
                    client.ApiBase = new Uri(config.GitHub.ApiBase, UriKind.Absolute);
                    client.AppId = config.GitHub.AppId?.ToString(CultureInfo.InvariantCulture);
                });
            services.AddNoeSqliteVerificationRounds();
            services.AddNoeGitHubMerge();
        }

        // Web.
        AddInteractiveWeb(services, root, isDemo: false);
        services.AddScoped<INoeProjectCreationService, LiveProjectCreationAdapter>();
        services.AddScoped<INoeNeedsYouResponder, LiveNeedsYouResponderAdapter>();
        services.AddScoped<INoeProjectFileService, LiveProjectFileService>();
        services.TryAddSingleton(new NoeGitPanelOptions { WorktreeRoot = Path.Combine(root, "worktrees", "git-panel") });
        services.AddScoped<INoeProjectGitService, LiveProjectGitService>();
        services.TryAddSingleton(NoeReviewOptions.FromApiBase(config.GitHub.ApiBase));
        services.TryAddSingleton<INoeReviewCredentialStore, VaultReviewCredentialStore>();
        services.TryAddSingleton<WorkspaceGitHubCli>();
        services.TryAddSingleton<INoeReviewGitHubCli>(sp => sp.GetRequiredService<WorkspaceGitHubCli>());
        services.TryAddSingleton<INoeProjectReviewService, LiveProjectReviewService>();
        services.AddScoped<INoeBotRuleEditor, LiveBotRuleEditorAdapter>();
        services.TryAddSingleton(new TopicConnectionManagerOptions());
        services.TryAddSingleton(sp => new TopicConnectionManager(
            sp.GetService<TimeProvider>(), sp.GetRequiredService<TopicConnectionManagerOptions>()));
        services.TryAddSingleton<ITopicConnectionManager>(sp => sp.GetRequiredService<TopicConnectionManager>());
        services.AddNoeWebPush();
        services.AddNoeLocalWebPty();
        services.AddNoeDiagnostics(o => o.AllowAnonymousLocalAdmin = false);
    }

    private async Task<int> RunProductionAsync(NoeUpOptions options, CancellationToken ct)
    {
        var error = _context.Error;
        var loader = _context.CreateConfigLoader();
        var load = loader.Load(string.IsNullOrWhiteSpace(options.ConfigPath) ? null : options.ConfigPath);
        if (!load.IsValid)
        {
            foreach (var configError in load.Errors)
            {
                error.WriteLine(configError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        var config = load.Config;
        if (!TryApplyOverrides(config, options, out var overrideError))
        {
            error.WriteLine(overrideError);
            return NoeCliExitCodes.UsageOrValidation;
        }

        var errors = NoeConfigValidator.Validate(config, load.SourcePath ?? NoePaths.ConfigFileName);
        if (errors.Count > 0)
        {
            foreach (var configError in errors)
            {
                error.WriteLine(configError.ToString());
            }

            return NoeCliExitCodes.UsageOrValidation;
        }

        if (config.Authority.Mode == NoeAuthorityMode.Quorum)
        {
            error.WriteLine("authority.mode = \"quorum\" needs voter endpoints, which [authority].voters does not carry yet; run this node in anchor mode.");
            return NoeCliExitCodes.UsageOrValidation;
        }

        var paths = NoePaths.FromConfig(config);
        WebApplication app;
        try
        {
            app = await CreateProductionApplicationAsync(config, _context.GetEnvironmentVariable, args: null, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return NoeCliExitCodes.Error;
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or InvalidDataException or SqliteException
                                       or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            error.WriteLine($"noe up failed before start: {ex.Message}");
            return NoeCliExitCodes.Error;
        }

        await using (app.ConfigureAwait(false))
        {
            return await RunUntilShutdownAsync(app, "Noe", options.OpenBrowser, options.NoPidFile ? null : paths, ct).ConfigureAwait(false);
        }
    }

    private static bool TryApplyOverrides(NoeConfig config, NoeUpOptions options, out string error)
    {
        if (!string.IsNullOrWhiteSpace(options.DataDir))
        {
            config.Node.DataDir = Path.GetFullPath(options.DataDir);
        }

        if (options.Role is { } roleText)
        {
            if (!CoreCliValidation.TryParseAnyNodeRole(roleText, out var role, out var roleError))
            {
                error = roleError;
                return false;
            }

            config.Node.Role = role;
        }

        if (options.Bind is not null || options.Port is not null)
        {
            var current = NoeListenEndpoint.Parse(config.Web.PrivateListen);
            config.Web.PrivateListen = new NoeListenEndpoint(current.Scheme, options.Bind ?? current.Host, options.Port ?? current.Port).ToString();
        }

        if (options.PublicPort is { } publicPort)
        {
            var current = NoeListenEndpoint.Parse(string.IsNullOrEmpty(config.Web.PublicListen)
                ? NoeWebConfig.DefaultPublicListen
                : config.Web.PublicListen);
            config.Web.PublicListen = new NoeListenEndpoint(current.Scheme, options.Bind ?? current.Host, publicPort).ToString();
        }

        error = string.Empty;
        return true;
    }

    /// <summary>
    /// Fills the production Host allow-lists: the configured hostnames plus each listener's own bind host. A wildcard
    /// bind address (<c>*</c>, <c>0.0.0.0</c>, <c>[::]</c>) is never added: it is not a name a legitimate client sends,
    /// and some browsers route <c>0.0.0.0</c> to the local machine, so allowing it would reopen DNS rebinding.
    /// </summary>
    private static void ConfigureProductionGuards(NoeHostGuardOptions guards, NoeConfig config)
    {
        guards.StaticPathPrefixes.Add("/favicon.ico");
        var web = config.Web;
        var privateEndpoint = NoeListenEndpoint.Parse(web.PrivateListen);
        AddHost(guards.AllowedHosts, web.PrivateHostname);
        if (!privateEndpoint.IsAnyAddress)
        {
            if (IsLoopbackListenHost(privateEndpoint.Host))
            {
                AddLoopbackHosts(guards, privateEndpoint.Port);
            }
            else
            {
                AddHost(guards.AllowedHosts, privateEndpoint.Host, privateEndpoint.Port);
            }
        }

        if (web.LoopbackPort is { } loopbackPort and > 0)
        {
            guards.AddLoopbackHosts(loopbackPort);
        }

        if (!string.IsNullOrEmpty(web.PublicListen))
        {
            AddHost(guards.PublicHosts, web.PublicHostname);
            var publicEndpoint = NoeListenEndpoint.Parse(web.PublicListen);
            if (!publicEndpoint.IsAnyAddress)
            {
                AddHost(guards.PublicHosts, publicEndpoint.Host, publicEndpoint.Port);
            }
        }

        if (config.Share.PublicRoute && !guards.PublicPathPrefixes.Contains(NoeListeners.SharePathPrefix))
        {
            guards.PublicPathPrefixes.Add(NoeListeners.SharePathPrefix);
        }
    }

    private static void AddHost(IList<string> hosts, string? host, int? port = null)
    {
        if (string.IsNullOrWhiteSpace(host))
        {
            return;
        }

        var trimmed = host.Trim();
        var bracketed = IPAddress.TryParse(trimmed.Trim('[', ']'), out var ip) && ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6
            ? $"[{ip}]"
            : trimmed;
        var entry = port is { } p and > 0 ? $"{bracketed}:{p.ToString(CultureInfo.InvariantCulture)}" : bracketed;
        if (!hosts.Contains(entry, StringComparer.OrdinalIgnoreCase))
        {
            hosts.Add(entry);
        }
    }

    /// <summary>
    /// Startup warnings for listeners whose Host allow-list is empty: a wildcard bind (<c>*</c>, <c>0.0.0.0</c>,
    /// <c>[::]</c>) contributes no allowed host, so without <c>web.private_hostname</c> / <c>web.public_hostname</c>
    /// every request to that listener (health probes aside) is answered <c>421 Misdirected Request</c>.
    /// </summary>
    public static IReadOnlyList<string> GetHostAllowListWarnings(NoeConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        var web = config.Web;
        var warnings = new List<string>(2);

        var privateEndpoint = NoeListenEndpoint.Parse(web.PrivateListen);
        if (privateEndpoint.IsAnyAddress && string.IsNullOrWhiteSpace(web.PrivateHostname)
            && web.AllowedHosts.Count == 0 && string.IsNullOrWhiteSpace(web.PublicBaseUrl))
        {
            warnings.Add($"web.private_listen = \"{web.PrivateListen}\" binds every interface but web.private_hostname is not set: "
                + "the private listener's Host allow-list is empty, so every UI request to it answers 421 Misdirected Request. "
                + "Set web.private_hostname to the name clients use (a wildcard bind address is never an allowed Host).");
        }

        if (!string.IsNullOrEmpty(web.PublicListen))
        {
            var publicEndpoint = NoeListenEndpoint.Parse(web.PublicListen);
            if (publicEndpoint.IsAnyAddress && string.IsNullOrWhiteSpace(web.PublicHostname))
            {
                warnings.Add($"web.public_listen = \"{web.PublicListen}\" binds every interface but web.public_hostname is not set: "
                    + "the public listener's Host allow-list is empty, so every webhook delivery to it answers 421 Misdirected Request. "
                    + "Set web.public_hostname to the name webhook senders use (a wildcard bind address is never an allowed Host).");
            }
        }

        return warnings;
    }

    [LoggerMessage(EventId = 1, Level = LogLevel.Warning, Message = "{Warning}")]
    private static partial void LogHostAllowListWarning(ILogger logger, string warning);

    private static NodeRole ToNodeRole(NoeNodeRole role) => role switch
    {
        NoeNodeRole.Anchor => NodeRole.Anchor,
        NoeNodeRole.Desktop => NodeRole.Desktop,
        NoeNodeRole.Sandbox => NodeRole.Sandbox,
        _ => NodeRole.Worker,
    };

    private static Agent37ProviderOptions ToAgent37ProviderOptions(NoeAgent37Config agent37) => new(
        ApiBase: agent37.ApiBase,
        GuestPort: agent37.GuestPort,
        NativeAutoSleep: agent37.NativeAutoSleep,
        NativeIdleTimeoutSeconds: agent37.NativeIdleTimeoutSeconds,
        NativeAutoWake: agent37.NativeAutoWake,
        NativeAutoDeleteSeconds: null,
        IdleSleepMinutes: agent37.IdleSleepMinutes,
        IdleDeleteDays: agent37.IdleDeleteDays,
        HeartbeatMinutesWhileHeld: agent37.HeartbeatMinutesWhileHeld,
        MonthlyBudgetUsd: agent37.MonthlyBudgetUsd,
        SoftCapPercent: agent37.SoftCapPct);

    // ---------------------------------------------------------------- shared

    private static void AddInteractiveWeb(IServiceCollection services, string dataDir, bool isDemo)
    {
        const int maximumReceiveMessageSize = 4 * 1024 * 1024;
        services.AddRazorComponents().AddInteractiveServerComponents()
            .AddHubOptions(o => o.MaximumReceiveMessageSize = maximumReceiveMessageSize);
        services.AddSignalR(o => o.MaximumReceiveMessageSize = maximumReceiveMessageSize);
        services.AddAntiforgery();
        services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = isDemo;
            if (isDemo)
            {
                o.LocalWorkspaceId = SeededIds.Workspace.Value;
                o.LocalUserId = SeededIds.UserMario.Value;
            }
        });
        services.Configure<NoeWebStreamingOptions>(o =>
        {
            o.ResolveSurface = MapSurface;
            o.DemoBotReplies = isDemo;
        });
        services.AddSingleton<NoeDemoState>();
        services.AddSingleton<NoeStreamPublisher>();
        services.AddNoeBlazorUi();
        services.AddSingleton<NoeStylesheetBundleHolder>();
        services.AddNoeRealtime(o =>
        {
            o.HubPath = NoeRealtimeHub.DefaultPath;
            // The publisher already flushes tails every 40 ms. Merging pairs halves the renders and still reads as live text.
            o.CoalesceWindow = TimeSpan.FromMilliseconds(80);
        });
        services.AddScoped<INoeBlazorViewerAccessor, NoeCircuitViewerAccessor>();
        services.AddNoeWebVoice(dataDir);
    }

    private static void MapPipeline(WebApplication app, bool mapGitHubWebhook)
    {
        app.UseNoeHostGuards(o => o.ResolveSurface = MapSurface);
        app.UseNoeHttpContextUserBridge();
        app.UseWebSockets();
        UseStaticAssets(app);
        app.UseAntiforgery();
        app.MapNoeVersionEndpoints();
        app.MapNoeRealtimeHub();
        app.MapNoeWorkboardEndpoints();
        if (app.Services.GetRequiredService<IServiceProviderIsService>().IsService(typeof(INoeProjectThreadTreeService)))
            app.MapNoeProjectThreadTreeEndpoints();
        app.MapNoeBotIntelligenceEndpoints();
        // Team subscriptions require a signed-in user. Demo has no team store and must reject these requests
        // before minimal APIs attempt to bind an unregistered service as a request body.
        if (app.Services.GetRequiredService<IServiceProviderIsService>().IsService(typeof(INoeTeamSubscriptionService)))
            app.MapNoeTeamSubscriptionEndpoints();
        else
            app.MapMethods("/api/teams/{**path}", ["GET", "POST", "PUT", "DELETE"], () => Results.Unauthorized());
        if (app.Services.GetRequiredService<IServiceProviderIsService>().IsService(typeof(FleetTelemetryService)))
        {
            app.MapNoeFleetEndpoints();
            app.MapNoeServerEndpoints();
        }
        else
            app.MapMethods("/api/fleet/{**path}", ["GET", "POST"], () => Results.Unauthorized());
        app.MapNoeVoiceEndpoints();
        app.MapNoeAuthEndpoints();
        app.MapNoeAppPagesAndCommands();
        app.MapNoePushEndpoints();
        app.MapNoePtyEndpoints();
        app.MapNoeDiagnosticsEndpoints();
        app.MapRazorComponents<Noe.Web.Blazor.App>().AddInteractiveServerRenderMode();
        // The interactive router handles unknown links. Direct browser visits also need a usable 404.
        app.MapFallback((HttpContext context) =>
        {
            var request = context.Request;
            if (HttpMethods.IsGet(request.Method) && !request.Path.StartsWithSegments("/api") &&
                !request.Path.StartsWithSegments("/cmd") && !request.Path.StartsWithSegments("/auth") &&
                request.GetTypedHeaders().Accept?.Any(a => a.MediaType.Value == "text/html" && a.Quality != 0) == true)
                return (IResult)new Microsoft.AspNetCore.Http.HttpResults.RazorComponentResult<Noe.Web.Blazor.MissingRoute>
                    { StatusCode = StatusCodes.Status404NotFound };
            return Results.NotFound();
        });
        if (mapGitHubWebhook)
        {
            app.MapNoeGitHubWebhook();
        }
    }

    /// <summary>
    /// Serves the <c>Noe.Web</c> static web assets. <see cref="StaticAssetsEndpointRouteBuilderExtensions.MapStaticAssets"/>
    /// serves the fingerprinted <c>_content/Noe.Web/*</c> routes; the shell links the un-prefixed root paths
    /// (<c>/css/*</c>, <c>/js/*</c>, <c>/fonts/*</c>, <c>/icons/*</c>, <c>/vendor/*</c> and the PWA files), which are served from
    /// the same files. Outside Development a build-output run reads the static web assets runtime manifest itself.
    /// </summary>
    private static void UseStaticAssets(WebApplication app)
    {
        if (!app.Environment.IsDevelopment() && ResolveStaticWebAssetsRuntimeManifest(app) is { } runtimeManifest)
        {
            if (string.IsNullOrEmpty(app.Configuration[WebHostDefaults.StaticWebAssetsKey]))
            {
                app.Configuration[WebHostDefaults.StaticWebAssetsKey] = runtimeManifest;
            }
            StaticWebAssetsLoader.UseStaticWebAssets(app.Environment, app.Configuration);
        }

        var contentTypes = new FileExtensionContentTypeProvider();
        contentTypes.Mappings[".js"] = "application/javascript";
        contentTypes.Mappings[".css"] = "text/css";
        contentTypes.Mappings[".ttf"] = "font/ttf";
        contentTypes.Mappings[".ts"] = "text/plain";
        contentTypes.Mappings[".wasm"] = "application/wasm";
        contentTypes.Mappings[".webmanifest"] = "application/manifest+json";
        var aliases = new RootAliasFileProvider(app.Environment.WebRootFileProvider, WebStaticAssetsBase, RootStaticAssetPrefixes);
        app.UseStaticFiles(new StaticFileOptions
        {
            ContentTypeProvider = contentTypes,
            FileProvider = aliases,
            OnPrepareResponse = static file =>
            {
                var path = file.Context.Request.Path;
                var headers = file.Context.Response.Headers;
                headers.CacheControl = StaticCacheControl(path);
                if (path.Equals("/sw.js", StringComparison.Ordinal))
                {
                    headers["Service-Worker-Allowed"] = "/";
                    headers["X-Content-Type-Options"] = "nosniff";
                }
                else if (path.Equals("/manifest.webmanifest", StringComparison.Ordinal))
                {
                    headers["X-Content-Type-Options"] = "nosniff";
                }
            },
        });

        // Development links each sheet, so an edit shows on the next reload.
        if (!app.Environment.IsDevelopment())
        {
            var webRoot = app.Environment.WebRootFileProvider;
            app.Services.GetRequiredService<NoeStylesheetBundleHolder>().Bundle = NoeStylesheetBundle.TryCreate(path =>
                path.StartsWith("/_content/", StringComparison.Ordinal) ? webRoot.GetFileInfo(path) : aliases.GetFileInfo(path));
        }
        app.MapNoeStylesheetBundle();

        // The vendored license has no extension for the static-file MIME lookup.
        const string licensePath = "/vendor/monaco/LICENSE";
        app.MapMethods(licensePath, ["GET", "HEAD"], () =>
        {
            var license = aliases.GetFileInfo(licensePath);
            return license.Exists ? Results.Stream(license.CreateReadStream(), "text/plain") : Results.NotFound();
        });

        var manifest = ResolveStaticWebAssetsEndpointsManifest(app);
        if (manifest is not null)
        {
            app.MapStaticAssets(manifest);
        }
    }

    /// <summary>
    /// These URLs carry no version, so scripts and styles must be revalidated (a cheap 304). Without a policy browsers guess a
    /// lifetime, and a deploy can then run old scripts against new markup. Fonts never change under the same name.
    /// </summary>
    internal static string StaticCacheControl(PathString path) =>
        path.StartsWithSegments("/fonts") ? "public, max-age=2592000"
        : path.StartsWithSegments("/icons") ? "public, max-age=86400"
        : path.StartsWithSegments("/js/wterm") ? "public, max-age=86400"
        : path.StartsWithSegments("/vendor") ? "public, max-age=3600"
        : "no-cache";

    private static string? ResolveStaticWebAssetsRuntimeManifest(WebApplication app)
    {
        var configured = app.Configuration[WebHostDefaults.StaticWebAssetsKey];
        if (!string.IsNullOrEmpty(configured) && File.Exists(configured))
        {
            return configured;
        }

        string appManifest = Path.Combine(AppContext.BaseDirectory, $"{app.Environment.ApplicationName}.staticwebassets.runtime.json");
        if (File.Exists(appManifest))
        {
            return appManifest;
        }

        string hostManifest = Path.Combine(AppContext.BaseDirectory, "noe.staticwebassets.runtime.json");
        return File.Exists(hostManifest) ? hostManifest : null;
    }

    private static string? ResolveStaticWebAssetsEndpointsManifest(WebApplication app)
    {
        string appManifest = Path.Combine(AppContext.BaseDirectory, $"{app.Environment.ApplicationName}.staticwebassets.endpoints.json");
        if (File.Exists(appManifest))
        {
            return appManifest;
        }

        string hostManifest = Path.Combine(AppContext.BaseDirectory, "noe.staticwebassets.endpoints.json");
        return File.Exists(hostManifest) ? hostManifest : null;
    }

    private async Task<int> RunUntilShutdownAsync(WebApplication app, string label, bool openBrowser, NoePaths? pidPaths,
        CancellationToken ct)
    {
        try
        {
            await app.StartAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return NoeCliExitCodes.Error;
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or InvalidDataException or SqliteException
                                       or UnauthorizedAccessException)
        {
            _context.Error.WriteLine($"{label} failed to start: {ex.Message}");
            return NoeCliExitCodes.Error;
        }

        var urls = app.Services.GetRequiredService<Microsoft.AspNetCore.Hosting.Server.IServer>()
            .Features.Get<IServerAddressesFeature>()?.Addresses.ToArray() ?? [];
        foreach (var url in urls)
        {
            _context.Out.WriteLine($"{label} listening on {url}");
        }

        string? pidNonce = null;
        if (pidPaths is not null)
        {
            pidNonce = TryWritePidFile(pidPaths);
        }

        try
        {
            if (openBrowser && urls.Length > 0)
            {
                TryOpenBrowser(urls[0]);
            }

            await app.WaitForShutdownAsync(ct).ConfigureAwait(false);
            return NoeCliExitCodes.Success;
        }
        finally
        {
            if (pidPaths is not null && pidNonce is not null)
            {
                TryDeletePidFile(pidPaths, pidNonce);
            }
        }
    }

    private static void AddLoopbackHosts(NoeHostGuardOptions guards, int port)
    {
        if (port > 0)
        {
            guards.AddLoopbackHosts(port);
            return;
        }

        // Port 0: the OS picks the port at bind time, so loopback hosts are allowed on any port.
        foreach (var host in LoopbackHosts)
        {
            if (!guards.AllowedHosts.Contains(host))
            {
                guards.AllowedHosts.Add(host);
            }
        }
    }

    private static bool IsLoopbackListenHost(string host) =>
        string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase)
        || (IPAddress.TryParse(host.Trim('[', ']'), out var ip) && IPAddress.IsLoopback(ip));

    private bool IsExplicitDataDir(string? dataDir)
    {
        if (string.IsNullOrWhiteSpace(dataDir))
        {
            return false;
        }

        var comparison = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        var requested = Path.TrimEndingDirectorySeparator(Path.GetFullPath(dataDir));
        var defaultDir = Path.TrimEndingDirectorySeparator(_context.ResolveDataDir());
        return !string.Equals(requested, defaultDir, comparison);
    }

    /// <summary>Creates a fresh directory under the temp path that only the current user can open (0700 on Unix).</summary>
    public static string CreatePrivateTempDirectory()
    {
        if (OperatingSystem.IsWindows())
        {
            var path = Path.Combine(Path.GetTempPath(), "noe-demo-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(path);
            return path;
        }

        return Directory.CreateTempSubdirectory("noe-demo-").FullName;
    }

    private static void TryDeleteDirectory(string path)
    {
        try
        {
            if (Directory.Exists(path))
            {
                Directory.Delete(path, recursive: true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best effort: the OS temp cleaner removes a leftover demo dir.
        }
    }

    private static Dictionary<string, string> ReadAuthorityLocalState(string databasePath)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!File.Exists(databasePath))
        {
            return values;
        }

        var connectionString = new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
        }.ToString();
        using var connection = new SqliteConnection(connectionString);
        connection.Open();
        using (var exists = connection.CreateCommand())
        {
            exists.CommandText = "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'authority_local_state'";
            if (exists.ExecuteScalar() is null)
            {
                return values;
            }
        }

        using var command = connection.CreateCommand();
        command.CommandText = "SELECT key, value FROM authority_local_state WHERE key IN ('local_peer_id', 'peer_incarnation')";
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            if (!reader.IsDBNull(0) && !reader.IsDBNull(1))
            {
                values[reader.GetString(0)] = reader.GetString(1);
            }
        }

        return values;
    }

    private static T ReadOrCreateIdentityFile<T>(NoePaths paths, string fileName, Func<string, T?> parse, Func<T> create,
        Func<T, string> format)
        where T : struct
    {
        var path = Path.Combine(paths.Root, fileName);
        if (File.Exists(path) && parse(File.ReadAllText(path).Trim()) is { } existing)
        {
            return existing;
        }

        var value = create();
        WritePrivateFile(path, format(value));
        return value;
    }

    private static void WritePrivateFile(string path, string content)
    {
        var temp = path + ".tmp-" + Guid.NewGuid().ToString("N");
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows())
        {
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }

        using (var stream = new FileStream(temp, options))
        {
            stream.Write(Encoding.UTF8.GetBytes(content));
            stream.Flush(flushToDisk: true);
        }

        File.Move(temp, path, overwrite: true);
    }

    private string? TryWritePidFile(NoePaths paths)
    {
        var nonce = Convert.ToHexStringLower(System.Security.Cryptography.RandomNumberGenerator.GetBytes(16));
        using var process = Process.GetCurrentProcess();
        var content = string.Create(CultureInfo.InvariantCulture,
            $"pid={Environment.ProcessId}\nnonce={nonce}\nstarted_at_utc={process.StartTime.ToUniversalTime():O}\nprocess_name={process.ProcessName}\n");
        try
        {
            WritePrivateFile(PidFileDaemonController.GetPidFilePath(paths), content);
            return nonce;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _context.Error.WriteLine($"Warning: could not write the PID file: {ex.Message}");
            return null;
        }
    }

    private static void TryDeletePidFile(NoePaths paths, string nonce)
    {
        var path = PidFileDaemonController.GetPidFilePath(paths);
        try
        {
            // Another `noe up` may have replaced the file; only remove our own.
            if (File.Exists(path)
                && PidFileDaemonController.TryParsePidFile(File.ReadAllText(path), out var metadata, out _)
                && string.Equals(metadata.Nonce, nonce, StringComparison.Ordinal))
            {
                File.Delete(path);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Best effort: `noe down` and `noe status` detect a stale PID file.
        }
    }

    private void TryOpenBrowser(string url)
    {
        try
        {
            using var _ = Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or InvalidOperationException or PlatformNotSupportedException)
        {
            _context.Error.WriteLine($"Could not open a browser ({ex.GetType().Name}); open {url} manually.");
        }
    }

    /// <summary>
    /// Serves a fixed set of root paths (<c>/css/*</c>, <c>/sw.js</c>, ...) from <paramref name="basePath"/> of an inner
    /// provider. Any other path is not found, so nothing else under the web root becomes reachable.
    /// </summary>
    private sealed class RootAliasFileProvider(IFileProvider inner, string basePath, string[] prefixes) : IFileProvider
    {
        public IFileInfo GetFileInfo(string subpath) =>
            TryMap(subpath, out var mapped) ? inner.GetFileInfo(mapped) : new NotFoundFileInfo(subpath);

        public IDirectoryContents GetDirectoryContents(string subpath) => NotFoundDirectoryContents.Singleton;

        public IChangeToken Watch(string filter) => NullChangeToken.Singleton;

        private bool TryMap(string subpath, out string mapped)
        {
            mapped = string.Empty;
            if (string.IsNullOrEmpty(subpath) || subpath.Contains("..", StringComparison.Ordinal) || subpath.Contains('\\'))
            {
                return false;
            }

            var path = subpath.StartsWith('/') ? subpath : "/" + subpath;
            foreach (var prefix in prefixes)
            {
                var match = prefix.EndsWith('/')
                    ? path.StartsWith(prefix, StringComparison.Ordinal) && path.Length > prefix.Length
                    : string.Equals(path, prefix, StringComparison.Ordinal);
                if (match)
                {
                    // The stylesheet uses family directories. Also accept the flat font URLs.
                    if (path.EndsWith(".woff2", StringComparison.Ordinal) && path.LastIndexOf('/') == "/fonts".Length)
                    {
                        if (path.StartsWith("/fonts/jetbrains-mono-", StringComparison.Ordinal))
                            path = path.Insert("/fonts/".Length, "jetbrains-mono/");
                        else if (path.StartsWith("/fonts/instrument-sans-", StringComparison.Ordinal))
                            path = path.Insert("/fonts/".Length, "instrument-sans/");
                    }
                    mapped = basePath + path;
                    return true;
                }
            }

            return false;
        }
    }
}
