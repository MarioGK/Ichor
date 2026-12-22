using System.Globalization;
using CodeAlta.Agent;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection.Extensions;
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
using Noe.Web.Blazor.State;
using Noe.Web.Projections;
using Noe.Providers.Registry;
using Noe.Queues;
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
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;
using Noe.Web.Pty;
using Noe.Web.Push;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Host.Hosting;

public sealed partial class NoeServerRunner
{
    /// <summary>
    /// Creates or migrates <c>noe.db</c> (with its pre-migration backup) and creates <c>noe-stream.db</c> concurrently.
    /// Must run before any SQLite writer is constructed: both take the same per-database owner lock.
    /// </summary>
    public static async Task InitializeDatabasesAsync(NoePaths paths, NoeConfig config, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(paths);
        ArgumentNullException.ThrowIfNull(config);
        paths.EnsureCreated();
        var initializer = new NoeDbInitializer(CreateWriterOptions(config.Storage));
        await Task.WhenAll(
            initializer.InitializeAsync(paths.MainDatabase, paths.Backups, ct),
            initializer.EnsureStreamDatabaseInitializedAsync(paths.StreamDatabase, StreamSchemaSql.InitializeStreamDbAsync, ct))
            .ConfigureAwait(false);
    }

    private static void AddProductionServices(IServiceCollection services, NoeConfig config, NoePaths paths,
        NoeNodeIdentity identity, IReadOnlyList<NoeListenerDescriptor> listeners, string? agent37ApiKey, string? webhookSecret,
        Func<string, string?> getEnvironmentVariable, Action<ModelProviderRegistry>? configureModelProviders)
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
        services.AddSingleton(sp => new NoeFileLog(paths.Logs, sp.GetRequiredService<IConfiguration>()));
        services.AddSingleton<ILoggerProvider>(sp => sp.GetRequiredService<NoeFileLog>());
        services.AddSingleton<INoeLogReader, NoeLogReader>();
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
        services.AddHostedService<StorageRetentionHostedService>();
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
        services.AddNoeIdentitySessions(configureGuards: guards => ConfigureProductionGuards(guards, config, listeners));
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
}
