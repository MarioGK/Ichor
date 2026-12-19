using System.Globalization;
using System.Text.Json;
using BenchmarkDotNet.Attributes;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.State;
using Noe.Web.Fleet;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Benchmarks.UiAndFleetBenchmarks;

/// <summary>
/// Full-stack empirical performance suite covering Fleet Telemetry SQLite aggregation (50k historical rows),
/// 3-level Project Bot → Agents → Child Threads tree reads (49 total threads + 200 messages + workboard links),
/// <see cref="NoeAppState"/> realtime event bursts, multi-team <see cref="NoeRealtimeBroker"/> fan-out isolation,
/// and Blazor <see cref="HtmlRenderer"/> SSR for <see cref="FleetDashboard"/> and <see cref="ProjectBot"/> with
/// <see cref="SidePane"/> (Threads tree tab).
/// </summary>
[MemoryDiagnoser]
public class UiAndFleetSuite
{
    private const int HistoricalSpendRows = 50_000;
    private const int HistoricalNoeRows = 8_000;
    private const int RecentSpendRows = 120;
    private const int AgentCount = 8;
    private const int ChildrenPerAgent = 5;
    private const int SeededTreeMessages = 200;
    private const int BurstEventCount = 250;
    private const int TeamCount = 10;
    private const int SubscribersPerTeam = 10;

    private static readonly DateTimeOffset FixedNow = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
    private static readonly WorkspaceId FleetWorkspace = new("ws-bench-fleet");
    private static readonly WorkspaceId TreeWorkspace = new("ws-bench-tree");
    private static readonly WorkspaceId StateWorkspace = new("ws-bench-state");
    private static readonly ProjectId TreeProject = new("prj-bench-tree");
    private static readonly ThreadId TreeBotThread = new("thr-bench-tree-bot");
    private static readonly ProjectId StateProject = new("prj-bench-state");
    private static readonly ThreadId StateBotThread = new("thr-bench-state-bot");

    private static readonly ViewerContext TreeViewer = new(
        SeededIds.UserMario,
        "Mario Karaziaki",
        "mario",
        TreeWorkspace,
        WorkspaceRole.Owner);

    private static readonly ViewerContext StateViewer = new(
        SeededIds.UserMario,
        "Mario Karaziaki",
        "mario",
        StateWorkspace,
        WorkspaceRole.Owner);

    private static readonly string[] AllSpendSources =
    [
        "agent37",
        "t3-code",
        "noe",
        "opencode",
        "claude",
        "codex",
        "antigravity"
    ];

    private static readonly (string Source, string Provider, string Model, string CostUsd)[] ExternalSpendCatalog =
    [
        ("agent37", "anthropic", "claude-opus-4-6", "0.025"),
        ("t3-code", "openai", "gpt-5.4", "0.018"),
        ("opencode", "anthropic", "claude-sonnet-4-6", "0.012"),
        ("claude", "anthropic", "claude-opus-4-6", "0.030"),
        ("codex", "openai", "gpt-5.4-codex", "0.015"),
        ("antigravity", "google", "gemini-3.5-pro", "0.010")
    ];

    private static readonly string[] NoeModels =
    [
        "openai/gpt-5.4",
        "anthropic/claude-opus-4-6",
        "google/gemini-3.5-pro"
    ];

    // ------------------------------------------------------------------ 1. FleetTelemetry state

    private DirectoryInfo? _fleetDir;
    private SqliteLiveWorkspaceStore? _fleetStore;
    private FleetTelemetryService _fleetService = null!;

    // ------------------------------------------------------------------ 2. ThreadTree state

    private DirectoryInfo? _treeDir;
    private SqliteLiveWorkspaceStore? _treeStore;
    private LiveProjectThreadTreeService _threadTreeService = null!;

    // ------------------------------------------------------------------ 3. NoeAppState realtime burst state

    private DirectoryInfo? _stateDir;
    private ServiceProvider? _stateServices;
    private NoeAppState _appState = null!;
    private NoeRealtimeEvent[] _burstEvents = null!;
    private int _stateNotifications;

    // ------------------------------------------------------------------ 4. Multi-team broker fan-out state

    private NoeRealtimeBroker? _multiTeamBroker;
    private WorkspaceId[] _teamWorkspaces = null!;
    private NoeRealtimeEvent[] _teamEvents = null!;
    private INoeRealtimeSubscription[][] _teamSubscriptions = null!;
    private IAsyncEnumerator<NoeRealtimeEvent>[][] _teamReaders = null!;

    // ------------------------------------------------------------------ 5a. Blazor FleetDashboard SSR state

    private ServiceProvider? _fleetRenderServices;
    private ILoggerFactory _fleetLoggerFactory = null!;
    private Dictionary<string, object?> _fleetRenderParameters = null!;

    // ------------------------------------------------------------------ 5b. Blazor ProjectBot + SidePane Threads SSR state

    private DirectoryInfo? _botRenderDir;
    private ServiceProvider? _botRenderServices;
    private ILoggerFactory _botLoggerFactory = null!;
    private Dictionary<string, object?> _botRenderParameters = null!;

    // ================================================================== 1. FleetTelemetry_Snapshot_50kHistoricalRows

    [GlobalSetup(Target = nameof(FleetTelemetry_Snapshot_50kHistoricalRows))]
    public async Task SetupFleetTelemetry()
    {
        _fleetDir = Directory.CreateTempSubdirectory("noe-bench-fleet-");
        var clock = new FixedTimeProvider(FixedNow);
        _fleetStore = new SqliteLiveWorkspaceStore(Path.Combine(_fleetDir.FullName, "fleet.db"), clock);
        _ = new LiveWorkboardStore(_fleetStore, new LiveProjectRepoStore(_fleetStore));
        _fleetService = new FleetTelemetryService(_fleetStore);

        SeedFleetDatabase(_fleetStore.DatabasePath, FleetWorkspace, FixedNow);

        FleetNodeUtilizationDto[] nodes =
        [
            new("alpha", "alpha.lan", "control-plane", true, 42.5, 24_576, 65_536, 310.0, 1000.0, 1.45, 14, 2, 4, 864_000, FixedNow),
            new("gamma", "gamma.lan", "gpu-worker", true, 68.2, 61_440, 131_072, 740.0, 2000.0, 3.12, 19, 3, 6, 432_000, FixedNow),
            new("delta", "delta.lan", "worker", true, 35.8, 18_432, 65_536, 220.0, 1000.0, 0.94, 9, 1, 3, 604_800, FixedNow),
            new("mariogk-desktop", "mariogk-desktop.lan", "workstation", true, 27.4, 20_480, 65_536, 512.0, 2000.0, 0.72, 6, 0, 2, 172_800, FixedNow)
        ];

        foreach (var node in nodes)
        {
            await _fleetService.RecordNodeHeartbeatAsync(FleetWorkspace, node).ConfigureAwait(false);
        }

        var snapshot = await _fleetService.GetSnapshotAsync(FleetWorkspace).ConfigureAwait(false);
        if (snapshot.Nodes.Count != 5 ||
            snapshot.SpendBySource.Count != AllSpendSources.Length ||
            snapshot.TotalTodayUsd <= 0m ||
            snapshot.TotalMonthUsd <= 0m ||
            snapshot.DailyTrendUsd.Count != 30)
        {
            throw new InvalidOperationException(
                $"Fleet telemetry benchmark seed validation failed (nodes={snapshot.Nodes.Count}, sources={snapshot.SpendBySource.Count}).");
        }
    }

    [GlobalCleanup(Target = nameof(FleetTelemetry_Snapshot_50kHistoricalRows))]
    public void CleanupFleetTelemetry()
    {
        _fleetStore?.Dispose();
        _fleetStore = null;
        DeleteTempDirectory(ref _fleetDir);
    }

    [Benchmark]
    public Task<FleetSnapshotDto> FleetTelemetry_Snapshot_50kHistoricalRows() =>
        _fleetService.GetSnapshotAsync(FleetWorkspace);

    // ================================================================== 2. ThreadTree_GetTree_3Level_48Threads

    [GlobalSetup(Target = nameof(ThreadTree_GetTree_3Level_48Threads))]
    public async Task SetupThreadTree()
    {
        _treeDir = Directory.CreateTempSubdirectory("noe-bench-ttree-");
        var clock = new FixedTimeProvider(FixedNow);
        _treeStore = new SqliteLiveWorkspaceStore(Path.Combine(_treeDir.FullName, "tree.db"), clock);
        _ = new LiveWorkboardStore(_treeStore, new LiveProjectRepoStore(_treeStore));
        _threadTreeService = new LiveProjectThreadTreeService(_treeStore);

        SeedThreeLevelThreadTree(_treeStore.DatabasePath, TreeWorkspace, TreeProject, TreeBotThread, FixedNow);

        var tree = await _threadTreeService.GetTreeAsync(TreeViewer, TreeProject).ConfigureAwait(false);
        int childCount = tree?.Roots.FirstOrDefault()?.Children.Sum(static a => a.Children.Count) ?? 0;
        int totalMessages = tree is null ? 0 : CountMessages(tree.Roots);
        int linkedAgents = tree?.Roots.FirstOrDefault()?.Children.Count(static a => a.WorkItemId is not null) ?? 0;

        if (tree is null ||
            tree.AgentCount != AgentCount ||
            tree.TotalThreadCount != AgentCount + (AgentCount * ChildrenPerAgent) ||
            childCount != AgentCount * ChildrenPerAgent ||
            totalMessages != SeededTreeMessages ||
            linkedAgents != AgentCount)
        {
            throw new InvalidOperationException(
                $"Thread tree seed validation failed (agents={tree?.AgentCount}, total={tree?.TotalThreadCount}, children={childCount}, msgs={totalMessages}, linked={linkedAgents}).");
        }
    }

    [GlobalCleanup(Target = nameof(ThreadTree_GetTree_3Level_48Threads))]
    public void CleanupThreadTree()
    {
        _treeStore?.Dispose();
        _treeStore = null;
        DeleteTempDirectory(ref _treeDir);
    }

    [Benchmark]
    public Task<ProjectThreadTreeProjection?> ThreadTree_GetTree_3Level_48Threads() =>
        _threadTreeService.GetTreeAsync(TreeViewer, TreeProject);

    // ================================================================== 3. NoeAppState_RealtimeBurst_250Events

    [GlobalSetup(Target = nameof(NoeAppState_RealtimeBurst_250Events))]
    public async Task SetupAppStateRealtimeBurst()
    {
        _stateDir = Directory.CreateTempSubdirectory("noe-bench-appstate-");
        var dbPath = Path.Combine(_stateDir.FullName, "state.db");

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(dbPath);
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<WorkboardOrchestrationService>();
        services.AddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewerAccessor(StateViewer));
        services.AddNoeBlazorUi();

        _stateServices = services.BuildServiceProvider();

        var store = _stateServices.GetRequiredService<SqliteLiveWorkspaceStore>();
        SeedAppStateWorkspace(store.DatabasePath, StateWorkspace, StateProject, StateBotThread, FixedNow);

        var workboard = _stateServices.GetRequiredService<WorkboardOrchestrationService>();
        var steps = Enumerable.Range(1, 8).Select(i => $"{i}. Execute verification step {i} across api and web");
        var items = await workboard.TriageBrainDumpAsync(
            StateViewer,
            StateProject,
            "Benchmark sprint:\n" + string.Join('\n', steps)).ConfigureAwait(false);

        if (items.Count != 8)
        {
            throw new InvalidOperationException($"Expected 8 seeded work items, found {items.Count}.");
        }

        _appState = _stateServices.GetRequiredService<NoeAppState>();
        await _appState.EnsureInitializedAsync().ConfigureAwait(false);
        if (!await _appState.FocusProjectAsync("noe").ConfigureAwait(false) || _appState.Workboard is null)
        {
            throw new InvalidOperationException("Failed to initialize and focus NoeAppState for realtime burst benchmark.");
        }

        _burstEvents = BuildMixedRealtimeBurst(StateWorkspace, StateProject, StateBotThread, items, FixedNow);
        if (_burstEvents.Length != BurstEventCount)
        {
            throw new InvalidOperationException($"Expected {BurstEventCount} realtime burst events, built {_burstEvents.Length}.");
        }

        _stateNotifications = 0;
        _appState.Changed += OnStateChanged;

        // Sanity-check one full burst so steady-state stream entries exist and notifications fire as expected.
        for (int i = 0; i < _burstEvents.Length; i++)
        {
            _appState.ApplyRealtimeEvent(_burstEvents[i]);
        }

        if (_stateNotifications < BurstEventCount || _appState.Stream.Count == 0)
        {
            throw new InvalidOperationException($"NoeAppState burst sanity check failed (notifications={_stateNotifications}, stream={_appState.Stream.Count}).");
        }
    }

    [GlobalCleanup(Target = nameof(NoeAppState_RealtimeBurst_250Events))]
    public async Task CleanupAppStateRealtimeBurst()
    {
        if (_appState is not null)
        {
            _appState.Changed -= OnStateChanged;
            await _appState.DisposeAsync().ConfigureAwait(false);
        }

        if (_stateServices is not null)
        {
            await _stateServices.DisposeAsync().ConfigureAwait(false);
            _stateServices = null;
        }

        DeleteTempDirectory(ref _stateDir);
    }

    [Benchmark]
    public int NoeAppState_RealtimeBurst_250Events()
    {
        int before = _stateNotifications;
        var events = _burstEvents;
        var state = _appState;
        for (int i = 0; i < events.Length; i++)
        {
            state.ApplyRealtimeEvent(events[i]);
        }

        return _stateNotifications - before;
    }

    private void OnStateChanged(NoeStateChange _) => _stateNotifications++;

    // ================================================================== 4. NoeRealtimeBroker_MultiTeamFanOut_10Teams_10SubsEach

    [GlobalSetup(Target = nameof(NoeRealtimeBroker_MultiTeamFanOut_10Teams_10SubsEach))]
    public async Task SetupMultiTeamBroker()
    {
        _multiTeamBroker = new NoeRealtimeBroker(options: new NoeRealtimeOptions
        {
            ChannelCapacity = 512,
            CoalesceWindow = TimeSpan.FromMilliseconds(16)
        });

        _teamWorkspaces = new WorkspaceId[TeamCount];
        _teamEvents = new NoeRealtimeEvent[TeamCount];
        _teamSubscriptions = new INoeRealtimeSubscription[TeamCount][];
        _teamReaders = new IAsyncEnumerator<NoeRealtimeEvent>[TeamCount][];

        for (int t = 0; t < TeamCount; t++)
        {
            var ws = new WorkspaceId($"ws-bench-team-{t:D2}");
            var proj = new ProjectId($"prj-bench-team-{t:D2}");
            var thread = new ThreadId($"thr-bench-team-{t:D2}");

            _teamWorkspaces[t] = ws;
            _teamEvents[t] = new NoeRealtimeEvent(
                0,
                "work_item.heartbeat",
                ws,
                proj,
                thread,
                $$"""{"team":{{t}},"workItemId":"wi-team-{{t:D2}}","liveStatusLine":"step verified"}""",
                FixedNow);

            _teamSubscriptions[t] = new INoeRealtimeSubscription[SubscribersPerTeam];
            _teamReaders[t] = new IAsyncEnumerator<NoeRealtimeEvent>[SubscribersPerTeam];

            for (int s = 0; s < SubscribersPerTeam; s++)
            {
                var filter = new NoeRealtimeSubscriptionFilter(
                    ws,
                    new UserId($"usr-team-{t:D2}-sub-{s:D2}"),
                    proj,
                    thread);
                var sub = await _multiTeamBroker.SubscribeAsync(filter).ConfigureAwait(false);
                _teamSubscriptions[t][s] = sub;
                _teamReaders[t][s] = sub.ReadAllAsync(CancellationToken.None).GetAsyncEnumerator();
            }
        }

        if (_multiTeamBroker.ActiveWorkspaceCount != TeamCount ||
            _multiTeamBroker.ActiveSubscriptionCount != TeamCount * SubscribersPerTeam)
        {
            throw new InvalidOperationException(
                $"Multi-team broker seed failed (workspaces={_multiTeamBroker.ActiveWorkspaceCount}, subs={_multiTeamBroker.ActiveSubscriptionCount}).");
        }
    }

    [GlobalCleanup(Target = nameof(NoeRealtimeBroker_MultiTeamFanOut_10Teams_10SubsEach))]
    public async Task CleanupMultiTeamBroker()
    {
        if (_teamReaders is not null)
        {
            for (int t = 0; t < _teamReaders.Length; t++)
            {
                if (_teamReaders[t] is null) continue;
                for (int s = 0; s < _teamReaders[t].Length; s++)
                {
                    if (_teamReaders[t][s] is { } reader)
                        await reader.DisposeAsync().ConfigureAwait(false);
                }
            }
        }

        if (_teamSubscriptions is not null)
        {
            for (int t = 0; t < _teamSubscriptions.Length; t++)
            {
                if (_teamSubscriptions[t] is null) continue;
                for (int s = 0; s < _teamSubscriptions[t].Length; s++)
                {
                    if (_teamSubscriptions[t][s] is { } sub)
                        await sub.DisposeAsync().ConfigureAwait(false);
                }
            }
        }

        if (_multiTeamBroker is not null)
        {
            await _multiTeamBroker.DisposeAsync().ConfigureAwait(false);
            _multiTeamBroker = null;
        }
    }

    [Benchmark]
    public async Task<int> NoeRealtimeBroker_MultiTeamFanOut_10Teams_10SubsEach()
    {
        var broker = _multiTeamBroker!;
        for (int t = 0; t < TeamCount; t++)
        {
            await broker.PublishLocalAsync(_teamEvents[t]).ConfigureAwait(false);
        }

        int delivered = 0;
        for (int t = 0; t < TeamCount; t++)
        {
            var expectedWorkspace = _teamWorkspaces[t];
            var readers = _teamReaders[t];
            for (int s = 0; s < SubscribersPerTeam; s++)
            {
                var reader = readers[s];
                if (!await reader.MoveNextAsync().ConfigureAwait(false))
                {
                    throw new InvalidOperationException($"Missing event for team {expectedWorkspace.Value}.");
                }

                var current = reader.Current;
                if (current.WorkspaceId != expectedWorkspace || current.EventName != "work_item.heartbeat")
                {
                    throw new InvalidOperationException(
                        $"Cross-team leakage detected: expected {expectedWorkspace.Value}, received {current.WorkspaceId.Value} ({current.EventName}).");
                }

                delivered++;
            }
        }

        return delivered;
    }

    // ================================================================== 5a. BlazorHtmlRenderer_FleetDashboard

    [GlobalSetup(Target = nameof(BlazorHtmlRenderer_FleetDashboard))]
    public async Task SetupFleetDashboardRender()
    {
        _fleetRenderServices = new ServiceCollection()
            .AddLogging()
            .BuildServiceProvider();
        _fleetLoggerFactory = _fleetRenderServices.GetRequiredService<ILoggerFactory>();

        var baseline = FleetDashboard.CreateBaselinePreview();
        var today = DateOnly.FromDateTime(FixedNow.UtcDateTime);
        var trend = Enumerable.Range(-29, 30)
            .Select(offset => new DailySpendPointDto(
                today.AddDays(offset),
                offset == 0 ? baseline.TodaySpendUsd : 18.50m + ((offset + 30) % 7) * 4.25m))
            .ToArray();

        SpendBreakdownItemDto[] sourceBreakdown =
        [
            new("agent37", "anthropic", "claude-opus-4-6", 18.40m, 312.80m, 912.40m, 14_200_000, 4_200_000, 1240, FixedNow),
            new("t3-code", "openai", "gpt-5.4", 12.15m, 224.50m, 640.10m, 10_100_000, 4_100_000, 980, FixedNow),
            new("noe", "google", "gemini-3.5-pro", 9.60m, 198.20m, 510.75m, 15_400_000, 6_400_000, 1540, FixedNow),
            new("opencode", "anthropic", "claude-sonnet-4-6", 6.80m, 134.90m, 388.20m, 7_200_000, 2_400_000, 720, FixedNow),
            new("claude", "anthropic", "claude-opus-4-6", 5.25m, 118.40m, 320.00m, 6_100_000, 2_100_000, 615, FixedNow),
            new("codex", "openai", "gpt-5.4-codex", 4.10m, 74.60m, 210.50m, 9_500_000, 3_400_000, 460, FixedNow),
            new("antigravity", "google", "gemini-3.5-pro", 3.45m, 62.10m, 175.30m, 8_200_000, 3_000_000, 388, FixedNow)
        ];

        FleetNodeUtilizationDto[] liveNodes =
        [
            new("alpha", "alpha", "control-plane", true, 42.5, 24_576, 65_536, 310.0, 1000.0, 1.45, 14, 2, 4, 864_000, FixedNow),
            new("gamma", "gamma", "gpu-worker", true, 68.2, 61_440, 131_072, 740.0, 2000.0, 3.12, 19, 3, 6, 432_000, FixedNow),
            new("delta", "delta", "worker", true, 35.8, 18_432, 65_536, 220.0, 1000.0, 0.94, 9, 1, 3, 604_800, FixedNow),
            new("mariogk-desktop", "mariogk-desktop", "workstation", true, 27.4, 20_480, 65_536, 512.0, 2000.0, 0.72, 6, 0, 2, 172_800, FixedNow)
        ];

        var liveDto = new FleetSnapshotDto(
            FleetWorkspace,
            FixedNow,
            liveNodes.Sum(static n => n.RunningThreads),
            liveNodes.Length,
            sourceBreakdown.Sum(static s => s.TodayUsd),
            sourceBreakdown.Sum(static s => s.MonthUsd),
            liveNodes,
            sourceBreakdown,
            sourceBreakdown,
            trend);

        var snapshot = baseline with { Live = liveDto };
        _fleetRenderParameters = new Dictionary<string, object?>
        {
            [nameof(FleetDashboard.InitialSnapshot)] = snapshot
        };

        string html = await RenderHtmlAsync<FleetDashboard>(_fleetRenderServices, _fleetLoggerFactory, _fleetRenderParameters).ConfigureAwait(false);
        if (!html.Contains("data-server=\"alpha\"", StringComparison.Ordinal) ||
            !html.Contains("data-server=\"mariogk-desktop\"", StringComparison.Ordinal) ||
            !html.Contains("<rect ", StringComparison.Ordinal))
        {
            throw new InvalidOperationException("FleetDashboard SSR benchmark validation failed.");
        }
    }

    [GlobalCleanup(Target = nameof(BlazorHtmlRenderer_FleetDashboard))]
    public async Task CleanupFleetDashboardRender()
    {
        if (_fleetRenderServices is not null)
        {
            await _fleetRenderServices.DisposeAsync().ConfigureAwait(false);
            _fleetRenderServices = null;
        }
    }

    [Benchmark]
    public Task<int> BlazorHtmlRenderer_FleetDashboard() =>
        RenderLengthAsync<FleetDashboard>(_fleetRenderServices!, _fleetLoggerFactory, _fleetRenderParameters);

    // ================================================================== 5b. BlazorHtmlRenderer_ProjectBotWithThreads

    [GlobalSetup(Target = nameof(BlazorHtmlRenderer_ProjectBotWithThreads))]
    public async Task SetupProjectBotWithThreadsRender()
    {
        _botRenderDir = Directory.CreateTempSubdirectory("noe-bench-botrender-");
        var dbPath = Path.Combine(_botRenderDir.FullName, "render.db");
        const string inspectedChildId = "thr-child-00-0";

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeLiveProjections(dbPath);
        services.AddSingleton<LiveProjectRepoStore>();
        services.AddSingleton<LiveWorkboardStore>();
        services.AddSingleton<WorkboardOrchestrationService>();
        services.AddSingleton<INoeWorkboardService>(sp => sp.GetRequiredService<WorkboardOrchestrationService>());
        services.AddSingleton<INoeProjectThreadTreeService, LiveProjectThreadTreeService>();
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewerAccessor(TreeViewer));
        services.AddSingleton<NavigationManager>(new BenchNavigationManager($"/p/noe/t/{inspectedChildId}"));
        services.AddNoeBlazorUi();

        _botRenderServices = services.BuildServiceProvider();
        _botLoggerFactory = _botRenderServices.GetRequiredService<ILoggerFactory>();

        var store = _botRenderServices.GetRequiredService<SqliteLiveWorkspaceStore>();
        _ = _botRenderServices.GetRequiredService<LiveWorkboardStore>();
        SeedThreeLevelThreadTree(store.DatabasePath, TreeWorkspace, TreeProject, TreeBotThread, FixedNow);

        var state = _botRenderServices.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync().ConfigureAwait(false);
        if (!await state.FocusProjectAsync("noe").ConfigureAwait(false))
        {
            throw new InvalidOperationException("Failed to focus project 'noe' for ProjectBot + SidePane SSR benchmark.");
        }

        state.OpenSidePane(NoeSidePaneTab.Workers);

        _botRenderParameters = new Dictionary<string, object?>
        {
            [nameof(ProjectBot.Slug)] = "noe",
            [nameof(ProjectBot.WorkerThreadId)] = inspectedChildId
        };

        string html = await RenderHtmlAsync<ProjectBot>(_botRenderServices, _botLoggerFactory, _botRenderParameters).ConfigureAwait(false);
        if (!html.Contains("data-noe-thread-tree=\"true\"", StringComparison.Ordinal) ||
            !html.Contains("noe-ttree__branch", StringComparison.Ordinal) ||
            !html.Contains("noe-ttree__inspector", StringComparison.Ordinal) ||
            !html.Contains(inspectedChildId, StringComparison.Ordinal))
        {
            throw new InvalidOperationException("ProjectBot + SidePane (Threads tree tab) SSR validation failed.");
        }
    }

    [GlobalCleanup(Target = nameof(BlazorHtmlRenderer_ProjectBotWithThreads))]
    public async Task CleanupProjectBotWithThreadsRender()
    {
        if (_botRenderServices is not null)
        {
            await _botRenderServices.DisposeAsync().ConfigureAwait(false);
            _botRenderServices = null;
        }

        DeleteTempDirectory(ref _botRenderDir);
    }

    [Benchmark]
    public Task<int> BlazorHtmlRenderer_ProjectBotWithThreads() =>
        RenderLengthAsync<ProjectBot>(_botRenderServices!, _botLoggerFactory, _botRenderParameters);

    // ================================================================== Seeding & helper utilities

    private static void SeedFleetDatabase(string databasePath, WorkspaceId workspaceId, DateTimeOffset now)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Pooling = false
        }.ToString());
        db.Open();

        using var tx = db.BeginTransaction();
        long nowMs = now.ToUnixTimeMilliseconds();
        const long dayMs = 86_400_000L;

        using (var setupCmd = db.CreateCommand())
        {
            setupCmd.Transaction = tx;
            setupCmd.CommandText = """
                INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                VALUES($ws,'prj-fleet','noe','Noe','/srv/git/noe','#3d9cff','active',$now,$now);
                INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms)
                VALUES
                  ('thr-fleet-bot',$ws,'prj-fleet','thr-fleet-bot','Noe Bot','Bot','Idle',$now,$now),
                  ('thr-fleet-w1',$ws,'prj-fleet','thr-fleet-w1','Fleet Worker 1','Subagent','Working',$now,$now),
                  ('thr-fleet-w2',$ws,'prj-fleet','thr-fleet-w2','Fleet Worker 2','Subagent','Working',$now,$now),
                  ('thr-fleet-w3',$ws,'prj-fleet','thr-fleet-w3','Fleet Worker 3','Subagent','Queued',$now,$now);
                """;
            setupCmd.Parameters.AddWithValue("$ws", workspaceId.Value);
            setupCmd.Parameters.AddWithValue("$now", nowMs);
            setupCmd.ExecuteNonQuery();
        }

        // 1) Historical Noe spend rows (8,000 rows, >45 days old) in app_usage.
        using (var usageCmd = db.CreateCommand())
        {
            usageCmd.Transaction = tx;
            usageCmd.CommandText = """
                INSERT INTO app_usage(workspace_id,thread_id,model,input,output,cached,cost,created_at_ms)
                VALUES($ws,$thread,$model,$input,$output,$cached,$cost,$ts);
                """;
            var wsParam = usageCmd.Parameters.Add("$ws", SqliteType.Text);
            var threadParam = usageCmd.Parameters.Add("$thread", SqliteType.Text);
            var modelParam = usageCmd.Parameters.Add("$model", SqliteType.Text);
            var inputParam = usageCmd.Parameters.Add("$input", SqliteType.Integer);
            var outputParam = usageCmd.Parameters.Add("$output", SqliteType.Integer);
            var cachedParam = usageCmd.Parameters.Add("$cached", SqliteType.Integer);
            var costParam = usageCmd.Parameters.Add("$cost", SqliteType.Real);
            var tsParam = usageCmd.Parameters.Add("$ts", SqliteType.Integer);

            wsParam.Value = workspaceId.Value;
            threadParam.Value = "thr-fleet-bot";

            for (int i = 0; i < HistoricalNoeRows; i++)
            {
                modelParam.Value = NoeModels[i % NoeModels.Length];
                inputParam.Value = 1_200 + (i % 500);
                outputParam.Value = 400 + (i % 200);
                cachedParam.Value = 250;
                costParam.Value = 0.0125;
                tsParam.Value = nowMs - (46L + (i % 90)) * dayMs;
                usageCmd.ExecuteNonQuery();
            }

            // Recent Noe spend rows (part of the 120 recent rows across all 7 sources).
            for (int i = 0; i < RecentSpendRows; i++)
            {
                if (AllSpendSources[i % AllSpendSources.Length] != "noe")
                    continue;

                int dayOffset = i % 28;
                modelParam.Value = NoeModels[i % NoeModels.Length];
                inputParam.Value = 4_500 + (i * 17);
                outputParam.Value = 1_400 + (i * 9);
                cachedParam.Value = 600;
                costParam.Value = 0.45;
                tsParam.Value = nowMs - dayOffset * dayMs;
                usageCmd.ExecuteNonQuery();
            }
        }

        // 2) Historical external spend rows (42,000 rows, >45 days old) + recent external rows in app_fleet_spend.
        int historicalExternalRows = HistoricalSpendRows - HistoricalNoeRows;
        using (var spendCmd = db.CreateCommand())
        {
            spendCmd.Transaction = tx;
            spendCmd.CommandText = """
                INSERT INTO app_fleet_spend(workspace_id,source,provider,model,cost_usd,input_tokens,output_tokens,project_slug,thread_ref,occurred_at_ms)
                VALUES($ws,$source,$provider,$model,$cost,$input,$output,'noe',NULL,$ts);
                """;
            var wsParam = spendCmd.Parameters.Add("$ws", SqliteType.Text);
            var sourceParam = spendCmd.Parameters.Add("$source", SqliteType.Text);
            var providerParam = spendCmd.Parameters.Add("$provider", SqliteType.Text);
            var modelParam = spendCmd.Parameters.Add("$model", SqliteType.Text);
            var costParam = spendCmd.Parameters.Add("$cost", SqliteType.Text);
            var inputParam = spendCmd.Parameters.Add("$input", SqliteType.Integer);
            var outputParam = spendCmd.Parameters.Add("$output", SqliteType.Integer);
            var tsParam = spendCmd.Parameters.Add("$ts", SqliteType.Integer);

            wsParam.Value = workspaceId.Value;

            for (int i = 0; i < historicalExternalRows; i++)
            {
                var entry = ExternalSpendCatalog[i % ExternalSpendCatalog.Length];
                sourceParam.Value = entry.Source;
                providerParam.Value = entry.Provider;
                modelParam.Value = entry.Model;
                costParam.Value = entry.CostUsd;
                inputParam.Value = 1_800 + (i % 600);
                outputParam.Value = 500 + (i % 250);
                tsParam.Value = nowMs - (46L + (i % 90)) * dayMs;
                spendCmd.ExecuteNonQuery();
            }

            // Recent external spend rows (remainder of the 120 recent rows across all 7 sources).
            for (int i = 0; i < RecentSpendRows; i++)
            {
                string src = AllSpendSources[i % AllSpendSources.Length];
                if (src == "noe")
                    continue;

                var entry = Array.Find(ExternalSpendCatalog, c => c.Source == src);
                int dayOffset = i % 28;
                sourceParam.Value = entry.Source;
                providerParam.Value = entry.Provider;
                modelParam.Value = entry.Model;
                costParam.Value = (0.35m + (i % 5) * 0.15m).ToString(CultureInfo.InvariantCulture);
                inputParam.Value = 6_000 + (i * 23);
                outputParam.Value = 1_800 + (i * 11);
                tsParam.Value = nowMs - dayOffset * dayMs;
                spendCmd.ExecuteNonQuery();
            }
        }

        tx.Commit();
    }

    private static void SeedThreeLevelThreadTree(
        string databasePath,
        WorkspaceId workspaceId,
        ProjectId projectId,
        ThreadId botThreadId,
        DateTimeOffset now)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Pooling = false
        }.ToString());
        db.Open();

        using var tx = db.BeginTransaction();
        long nowMs = now.ToUnixTimeMilliseconds();

        using (var projCmd = db.CreateCommand())
        {
            projCmd.Transaction = tx;
            projCmd.CommandText = """
                INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
                VALUES($ws,$proj,'noe','Noe','/srv/git/noe','#3d9cff','active',$now,$now);
                """;
            projCmd.Parameters.AddWithValue("$ws", workspaceId.Value);
            projCmd.Parameters.AddWithValue("$proj", projectId.Value);
            projCmd.Parameters.AddWithValue("$now", nowMs);
            projCmd.ExecuteNonQuery();
        }

        var allThreadIds = new List<string>(1 + AgentCount + (AgentCount * ChildrenPerAgent));
        string[] agentStatuses = ["Working", "Working", "Waiting", "Working", "Idle", "Working", "Waiting", "Idle"];
        string[] childKinds = ["Subagent", "Side", "Fork"];
        string[] childStatuses = ["Working", "Idle", "Waiting"];

        using (var threadCmd = db.CreateCommand())
        {
            threadCmd.Transaction = tx;
            threadCmd.CommandText = """
                INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
                VALUES($id,$ws,$proj,$id,$title,$kind,$status,$ts,$ts,$parent);
                """;
            var idParam = threadCmd.Parameters.Add("$id", SqliteType.Text);
            var wsParam = threadCmd.Parameters.Add("$ws", SqliteType.Text);
            var projParam = threadCmd.Parameters.Add("$proj", SqliteType.Text);
            var titleParam = threadCmd.Parameters.Add("$title", SqliteType.Text);
            var kindParam = threadCmd.Parameters.Add("$kind", SqliteType.Text);
            var statusParam = threadCmd.Parameters.Add("$status", SqliteType.Text);
            var tsParam = threadCmd.Parameters.Add("$ts", SqliteType.Integer);
            var parentParam = threadCmd.Parameters.Add("$parent", SqliteType.Text);

            wsParam.Value = workspaceId.Value;
            projParam.Value = projectId.Value;

            // Level 0: Project Bot
            idParam.Value = botThreadId.Value;
            titleParam.Value = "Noe Bot";
            kindParam.Value = "Bot";
            statusParam.Value = "Working";
            tsParam.Value = nowMs;
            parentParam.Value = DBNull.Value;
            threadCmd.ExecuteNonQuery();
            allThreadIds.Add(botThreadId.Value);

            // Level 1: 8 Agents
            for (int a = 0; a < AgentCount; a++)
            {
                string agentId = $"thr-agent-{a:D2}";
                idParam.Value = agentId;
                titleParam.Value = $"Specialist Agent {a + 1}";
                kindParam.Value = (a & 1) == 0 ? "Subagent" : "Specialist";
                statusParam.Value = agentStatuses[a % agentStatuses.Length];
                tsParam.Value = nowMs - (a + 1) * 5_000L;
                parentParam.Value = botThreadId.Value;
                threadCmd.ExecuteNonQuery();
                allThreadIds.Add(agentId);

                // Level 2: 5 Child Threads per Agent (40 total)
                for (int c = 0; c < ChildrenPerAgent; c++)
                {
                    string childId = $"thr-child-{a:D2}-{c}";
                    idParam.Value = childId;
                    titleParam.Value = $"Child Task {a + 1}.{c + 1}";
                    kindParam.Value = childKinds[(a + c) % childKinds.Length];
                    statusParam.Value = childStatuses[(a + c) % childStatuses.Length];
                    tsParam.Value = nowMs - ((a * ChildrenPerAgent + c + 1) * 1_500L);
                    parentParam.Value = agentId;
                    threadCmd.ExecuteNonQuery();
                    allThreadIds.Add(childId);
                }
            }
        }

        // 200 messages distributed across all 49 threads.
        using (var msgCmd = db.CreateCommand())
        {
            msgCmd.Transaction = tx;
            msgCmd.CommandText = """
                INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
                VALUES($id,$thread,$ws,$role,$authorId,$authorName,$md,'send','complete',$ts,$ts);
                """;
            var idParam = msgCmd.Parameters.Add("$id", SqliteType.Text);
            var threadParam = msgCmd.Parameters.Add("$thread", SqliteType.Text);
            var wsParam = msgCmd.Parameters.Add("$ws", SqliteType.Text);
            var roleParam = msgCmd.Parameters.Add("$role", SqliteType.Text);
            var authorIdParam = msgCmd.Parameters.Add("$authorId", SqliteType.Text);
            var authorNameParam = msgCmd.Parameters.Add("$authorName", SqliteType.Text);
            var mdParam = msgCmd.Parameters.Add("$md", SqliteType.Text);
            var tsParam = msgCmd.Parameters.Add("$ts", SqliteType.Integer);

            wsParam.Value = workspaceId.Value;

            for (int m = 0; m < SeededTreeMessages; m++)
            {
                string targetThread = allThreadIds[m % allThreadIds.Count];
                bool isUser = (m & 1) == 0;
                idParam.Value = $"blk-tree-{m:D4}";
                threadParam.Value = targetThread;
                roleParam.Value = isUser ? "user" : "assistant";
                authorIdParam.Value = isUser ? TreeViewer.UserId.Value : "bot-noe";
                authorNameParam.Value = isUser ? TreeViewer.DisplayName : "Noe Bot";
                mdParam.Value = isUser
                    ? $"Verify tree node `{targetThread}` step {m + 1} with bounded SQLite indexes."
                    : $"Completed check {m + 1} on `{targetThread}`: zero regressions detected.";
                tsParam.Value = nowMs - (SeededTreeMessages - m) * 1_000L;
                msgCmd.ExecuteNonQuery();
            }
        }

        // Workboard links for all 8 Agents + 4 child threads.
        using (var wiCmd = db.CreateCommand())
        {
            wiCmd.Transaction = tx;
            wiCmd.CommandText = """
                INSERT INTO app_work_items(
                    work_item_id,workspace_id,project_id,title,goal,status,target_repos_json,depends_on_json,
                    worker_thread_id,requires_approval,step_order,live_status_line,revision,created_at_utc,
                    updated_at_utc,bot_thread_id,auto_spawn,mission_id,mission_title)
                VALUES($id,$ws,$proj,$title,$goal,$status,$repos,'[]',$worker,0,$step,$line,1,$ts,$ts,$bot,1,'msn-tree','Ship Fleet & Thread Tree');
                """;
            var idParam = wiCmd.Parameters.Add("$id", SqliteType.Text);
            var wsParam = wiCmd.Parameters.Add("$ws", SqliteType.Text);
            var projParam = wiCmd.Parameters.Add("$proj", SqliteType.Text);
            var titleParam = wiCmd.Parameters.Add("$title", SqliteType.Text);
            var goalParam = wiCmd.Parameters.Add("$goal", SqliteType.Text);
            var statusParam = wiCmd.Parameters.Add("$status", SqliteType.Text);
            var reposParam = wiCmd.Parameters.Add("$repos", SqliteType.Text);
            var workerParam = wiCmd.Parameters.Add("$worker", SqliteType.Text);
            var stepParam = wiCmd.Parameters.Add("$step", SqliteType.Integer);
            var lineParam = wiCmd.Parameters.Add("$line", SqliteType.Text);
            var tsParam = wiCmd.Parameters.Add("$ts", SqliteType.Integer);
            var botParam = wiCmd.Parameters.Add("$bot", SqliteType.Text);

            wsParam.Value = workspaceId.Value;
            projParam.Value = projectId.Value;
            tsParam.Value = nowMs;
            botParam.Value = botThreadId.Value;

            for (int a = 0; a < AgentCount; a++)
            {
                idParam.Value = $"wi-agent-{a:D2}";
                titleParam.Value = $"Agent Track {a + 1}";
                goalParam.Value = $"Deliver track {a + 1} with tests";
                statusParam.Value = a < 5 ? "Running" : "Done";
                reposParam.Value = (a & 1) == 0 ? """["api","web"]""" : """["web"]""";
                workerParam.Value = $"thr-agent-{a:D2}";
                stepParam.Value = a + 1;
                lineParam.Value = $"dotnet test · {(a + 1) * 18}/144 passing";
                wiCmd.ExecuteNonQuery();
            }

            for (int c = 0; c < 4; c++)
            {
                idParam.Value = $"wi-child-{c:D2}";
                titleParam.Value = $"Child Audit {c + 1}";
                goalParam.Value = $"Audit child thread {c + 1}";
                statusParam.Value = "Running";
                reposParam.Value = """["api"]""";
                workerParam.Value = $"thr-child-{c:D2}-0";
                stepParam.Value = AgentCount + c + 1;
                lineParam.Value = $"Benchmark iteration {c + 1}/4 green";
                wiCmd.ExecuteNonQuery();
            }
        }

        tx.Commit();
    }

    private static void SeedAppStateWorkspace(
        string databasePath,
        WorkspaceId workspaceId,
        ProjectId projectId,
        ThreadId botThreadId,
        DateTimeOffset now)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Pooling = false
        }.ToString());
        db.Open();

        using var tx = db.BeginTransaction();
        long nowMs = now.ToUnixTimeMilliseconds();

        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES($ws,$proj,'noe','Noe','/srv/git/noe','#3d9cff','active',$now,$now);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,parent_thread_id)
            VALUES($bot,$ws,$proj,$bot,'Noe Bot','Bot','Working',$now,$now,NULL);
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES('blk-seed-0',$bot,$ws,'assistant','bot-noe','Noe Bot','Ready for realtime burst benchmark.','send','complete',$now,$now);
            """;
        cmd.Parameters.AddWithValue("$ws", workspaceId.Value);
        cmd.Parameters.AddWithValue("$proj", projectId.Value);
        cmd.Parameters.AddWithValue("$bot", botThreadId.Value);
        cmd.Parameters.AddWithValue("$now", nowMs);
        cmd.ExecuteNonQuery();

        tx.Commit();
    }

    private static NoeRealtimeEvent[] BuildMixedRealtimeBurst(
        WorkspaceId workspaceId,
        ProjectId projectId,
        ThreadId botThreadId,
        IReadOnlyList<WorkItemSummary> workItems,
        DateTimeOffset start)
    {
        var events = new List<NoeRealtimeEvent>(BurstEventCount);
        long seq = 1;
        const int waves = 5;

        // 5 waves × 50 events = 250 mixed events:
        //   36 token.delta + 1 block.final + 9 work_item.heartbeat + 4 work_item.updated per wave.
        for (int w = 0; w < waves; w++)
        {
            string blockId = $"blk-burst-{w}";

            for (int d = 0; d < 36; d++)
            {
                var at = start.AddMilliseconds(seq * 16);
                events.Add(new NoeRealtimeEvent(
                    seq++,
                    NoeStreamKinds.TokenDelta,
                    workspaceId,
                    projectId,
                    botThreadId,
                    JsonSerializer.Serialize(new
                    {
                        threadId = botThreadId.Value,
                        blockId,
                        text = $"tok{d} "
                    }),
                    at));
            }

            events.Add(new NoeRealtimeEvent(
                seq++,
                NoeStreamKinds.BlockFinal,
                workspaceId,
                projectId,
                botThreadId,
                JsonSerializer.Serialize(new
                {
                    threadId = botThreadId.Value,
                    blockId,
                    markdown = $"Completed streaming wave {w + 1} with 36 token deltas."
                }),
                start.AddMilliseconds(seq * 16)));

            for (int h = 0; h < 9; h++)
            {
                var wi = workItems[(w + h) % workItems.Count];
                events.Add(new NoeRealtimeEvent(
                    seq++,
                    "work_item.heartbeat",
                    workspaceId,
                    projectId,
                    wi.WorkerThreadId,
                    JsonSerializer.Serialize(new
                    {
                        workItemId = wi.WorkItemId,
                        liveStatusLine = $"Wave {w + 1} heartbeat {h + 1}/9 · all checks green"
                    }),
                    start.AddMilliseconds(seq * 16)));
            }

            for (int u = 0; u < 4; u++)
            {
                var wi = workItems[(w + u) % workItems.Count];
                // Alternate between done and running so repeated invocations exercise transitions without unbounded drift.
                string status = (u & 1) == 0 ? "done" : "running";
                events.Add(new NoeRealtimeEvent(
                    seq++,
                    "work_item.updated",
                    workspaceId,
                    projectId,
                    wi.WorkerThreadId,
                    JsonSerializer.Serialize(new
                    {
                        workItemId = wi.WorkItemId,
                        status,
                        revision = wi.Revision + w + u + 1,
                        liveStatusLine = status == "done" ? "Step complete · verified" : "Step resumed for next pass"
                    }),
                    start.AddMilliseconds(seq * 16)));
            }
        }

        return [.. events];
    }

    private static int CountMessages(IReadOnlyList<ProjectThreadTreeNode> nodes)
    {
        int total = 0;
        for (int i = 0; i < nodes.Count; i++)
        {
            var node = nodes[i];
            total += node.MessageCount;
            if (node.Children.Count > 0)
            {
                total += CountMessages(node.Children);
            }
        }

        return total;
    }

    private static async Task<string> RenderHtmlAsync<TComponent>(
        IServiceProvider services,
        ILoggerFactory loggerFactory,
        Dictionary<string, object?> parameters)
        where TComponent : IComponent
    {
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = ParameterView.FromDictionary(parameters);
            var root = await renderer.RenderComponentAsync<TComponent>(view).ConfigureAwait(false);
            return root.ToHtmlString();
        }).ConfigureAwait(false);
    }

    private static async Task<int> RenderLengthAsync<TComponent>(
        IServiceProvider services,
        ILoggerFactory loggerFactory,
        Dictionary<string, object?> parameters)
        where TComponent : IComponent
    {
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = ParameterView.FromDictionary(parameters);
            var root = await renderer.RenderComponentAsync<TComponent>(view).ConfigureAwait(false);
            return root.ToHtmlString().Length;
        }).ConfigureAwait(false);
    }

    private static void DeleteTempDirectory(ref DirectoryInfo? directory)
    {
        if (directory is null)
            return;

        try
        {
            if (directory.Exists)
                directory.Delete(recursive: true);
        }
        catch (IOException)
        {
        }
        finally
        {
            directory = null;
        }
    }

    private sealed class FixedTimeProvider(DateTimeOffset utcNow) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => utcNow;
    }

    private sealed class FixedViewerAccessor(ViewerContext viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) =>
            ValueTask.FromResult<ViewerContext?>(viewer);
    }

    private sealed class BenchNavigationManager : NavigationManager
    {
        public BenchNavigationManager(string relativeUri) =>
            Initialize("http://localhost/", "http://localhost/" + relativeUri.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options) =>
            Uri = ToAbsoluteUri(uri).ToString();
    }
}
