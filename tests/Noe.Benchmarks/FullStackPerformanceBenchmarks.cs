using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using BenchmarkDotNet.Attributes;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Provider.Antigravity;
using Noe.Provider.Antigravity.Protocol;
using Noe.Provider.Antigravity.Transport;
using Noe.Provider.OpenCode.Lifecycle;
using Noe.Providers.Claude.Transport;
using Noe.Providers.Codex.Protocol;
using Noe.Providers.DirectApi;
using Noe.Providers.Profiles;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Endpoints;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Realtime;
using Noe.Web.Streaming;

namespace Noe.Benchmarks.FullStackPerformanceBenchmarks;

/// <summary>
/// Layer 1 (Database): SQLite live workspace project/thread/message queries, Workboard snapshot reads,
/// Bot Soul snapshot reads, and Team Subscription catalog reads.
/// </summary>
[MemoryDiagnoser]
public class DbLayerBenchmarks
{
    private const int SeededMessageCount = 60;

    private static readonly ViewerContext Viewer = new(
        SeededIds.UserMario,
        "Mario Karaziaki",
        "mario",
        SeededIds.Workspace,
        WorkspaceRole.Owner);

    private static readonly ProjectId Project = SeededIds.ProjectNoe;
    private static readonly ThreadId BotThread = SeededIds.ThreadNoeBot;

    private DirectoryInfo _directory = null!;
    private SqliteLiveWorkspaceStore _store = null!;
    private ServiceProvider _services = null!;
    private SqliteNoeProjectionReader _projectionReader = null!;
    private WorkboardOrchestrationService _workboard = null!;
    private LiveBotSoulStore _soulStore = null!;
    private TeamSubscriptionService _teamSubscriptions = null!;
    private ViewerContext _teamViewer = null!;

    [GlobalSetup]
    public async Task Setup()
    {
        _directory = Directory.CreateTempSubdirectory("noe-bench-fullstack-db-");
        _store = new SqliteLiveWorkspaceStore(Path.Combine(_directory.FullName, "live.db"));

        SeedWorkspaceTables(_store.DatabasePath);

        var identity = new InMemoryIdentityStore();
        await identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new IdentityUserRecord(
                new UserAccount(Viewer.UserId, Viewer.DisplayName, Viewer.Handle, "#3b82f6", DateTimeOffset.UtcNow),
                PassphraseVerifier: null));
            return true;
        }, CancellationToken.None).ConfigureAwait(false);

        var sessions = new IdentitySessionService(
            identity,
            Options.Create(new IdentitySessionOptions()),
            TimeProvider.System);

        var teamStore = new LiveTeamSubscriptionStore(_store);
        _teamSubscriptions = new TeamSubscriptionService(teamStore, identity, sessions);

        var team = await _teamSubscriptions.CreateTeamAsync(
            Viewer,
            new CreateTeamRequest("Bench Lab", "codex", "gpt-5.5-codex")).ConfigureAwait(false);
        _teamViewer = Viewer with { WorkspaceId = team.TeamId };

        await _teamSubscriptions.UpsertSubscriptionAsync(_teamViewer, new UpsertTeamSubscriptionRequest(
            ProviderKey: "codex",
            ProviderType: "codex-cli",
            DisplayName: "Codex CLI",
            Kind: TeamSubscriptionKind.CodexCli,
            DefaultModelId: "gpt-5.5-codex",
            EnabledModelIds: ["gpt-5.5-codex", "gpt-5.5-mini"])).ConfigureAwait(false);
        await _teamSubscriptions.UpsertSubscriptionAsync(_teamViewer, new UpsertTeamSubscriptionRequest(
            ProviderKey: "claude",
            ProviderType: "claude-code",
            DisplayName: "Claude Code CLI",
            Kind: TeamSubscriptionKind.ClaudeCodeCli,
            DefaultModelId: "claude-opus-5-5",
            EnabledModelIds: ["claude-opus-5-5", "claude-sonnet-5"])).ConfigureAwait(false);
        await _teamSubscriptions.UpsertSubscriptionAsync(_teamViewer, new UpsertTeamSubscriptionRequest(
            ProviderKey: "homelab",
            ProviderType: "openai-chat",
            DisplayName: "HomeLab vLLM",
            Kind: TeamSubscriptionKind.OpenAiCompatibleEndpoint,
            ApiBaseUrl: "https://llm.homelab/v1",
            DefaultModelId: "qwen3-coder",
            EnabledModelIds: ["qwen3-coder", "deepseek-v4-flash"])).ConfigureAwait(false);

        _services = new ServiceCollection()
            .AddSingleton(_store)
            .AddSingleton<LiveProjectRepoStore>()
            .AddSingleton<LiveWorkboardStore>()
            .AddSingleton<WorkboardOrchestrationService>()
            .AddSingleton<LiveBotSoulStore>()
            .AddSingleton(teamStore)
            .AddSingleton(_teamSubscriptions)
            .AddSingleton<SqliteNoeProjectionReader>()
            .BuildServiceProvider();

        _projectionReader = _services.GetRequiredService<SqliteNoeProjectionReader>();
        _workboard = _services.GetRequiredService<WorkboardOrchestrationService>();
        _soulStore = _services.GetRequiredService<LiveBotSoulStore>();

        await _workboard.AttachRepositoryAsync(Viewer, Project, new AttachProjectRepoRequest("api", "/srv/git/api")).ConfigureAwait(false);
        await _workboard.AttachRepositoryAsync(Viewer, Project, new AttachProjectRepoRequest("web", "/srv/git/web")).ConfigureAwait(false);

        string[] aliases = ["primary", "api", "web"];
        var steps = Enumerable.Range(0, 12)
            .Select(i => $"Verify search indexing step {i + 1} in {aliases[i % aliases.Length]}");
        await _workboard.TriageBrainDumpAsync(Viewer, Project, "Benchmark mission:\n" + string.Join('\n', steps)).ConfigureAwait(false);

        _soulStore.AddRule(Viewer.WorkspaceId, Project, "always", "Always run dotnet test before committing.", BotRuleSource.AutoCaptured, pinned: true, actor: Viewer.UserId.Value);
        _soulStore.AddRule(Viewer.WorkspaceId, Project, "never", "Never skip benchmark regression checks.", BotRuleSource.Manual, pinned: false, actor: Viewer.UserId.Value);
        _soulStore.AddRule(Viewer.WorkspaceId, Project, "sempre", "Sempre valide os endpoints SignalR antes de abrir PR.", BotRuleSource.AutoCaptured, pinned: false, actor: Viewer.UserId.Value);

        // Sanity-check every seeded read path before timing begins.
        var sidebar = await _projectionReader.GetSidebarAsync(Viewer.WorkspaceId).ConfigureAwait(false);
        var chat = await _projectionReader.GetChatPageAsync(Project, BotThread, limit: 50).ConfigureAwait(false);
        var workboard = await _workboard.GetWorkboardAsync(Viewer, Project).ConfigureAwait(false);
        var soul = _soulStore.Get(Viewer.WorkspaceId, Project);
        var catalog = await _teamSubscriptions.GetTeamCatalogAsync(_teamViewer).ConfigureAwait(false);

        if (sidebar.Projects.Count < 3 || chat is null || chat.Blocks.Count != 50 ||
            workboard is null || workboard.Items.Count != 12 || soul.Rules.Count < 3 ||
            catalog.Subscriptions.Count != 3)
        {
            throw new InvalidOperationException("Full-stack DB benchmark seed validation failed.");
        }
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        _services.Dispose();
        if (_directory.Exists)
        {
            _directory.Delete(recursive: true);
        }
    }

    [Benchmark]
    public ValueTask<SidebarProjection> SqliteLiveWorkspaceStore_QueryProjectsAndThreads() =>
        _projectionReader.GetSidebarAsync(Viewer.WorkspaceId);

    [Benchmark]
    public ValueTask<ChatPageProjection?> SqliteLiveWorkspaceStore_QueryThreadMessages() =>
        _projectionReader.GetChatPageAsync(Project, BotThread, limit: 50);

    [Benchmark]
    public Task<WorkboardSnapshot?> LiveWorkboardStore_SnapshotRead() =>
        _workboard.GetWorkboardAsync(Viewer, Project);

    [Benchmark]
    public BotSoulSnapshot LiveBotSoulStore_SnapshotRead() =>
        _soulStore.Get(Viewer.WorkspaceId, Project);

    [Benchmark]
    public Task<TeamModelCatalogSnapshot> LiveTeamSubscriptionStore_CatalogRead() =>
        _teamSubscriptions.GetTeamCatalogAsync(_teamViewer);

    private static void SeedWorkspaceTables(string databasePath)
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = databasePath,
            Pooling = false,
        }.ToString());
        db.Open();

        using var tx = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;

        const long nowMs = 1_797_680_000_000L;

        cmd.CommandText = """
            INSERT INTO app_projects(workspace_id,project_id,slug,name,repo_path,accent,status,created_at_ms,updated_at_ms)
            VALUES
              ($ws,$p0,'noe','Noe','/srv/git/noe','#3b82f6','active',$now,$now),
              ($ws,$p1,'api','API Service','/srv/git/api','#10b981','active',$now,$now),
              ($ws,$p2,'web','Web Console','/srv/git/web','#f59e0b','active',$now,$now);
            INSERT INTO app_threads(thread_id,workspace_id,project_id,slug,title,kind,status,created_at_ms,updated_at_ms,visibility)
            VALUES
              ($bot,$ws,$p0,$bot,'Noe · Bot','Bot','Idle',$now,$now,'Active'),
              ('thr-worker-1',$ws,$p0,'thr-worker-1','Search index worker','Subagent','Working',$now,$now,'Active'),
              ('thr-worker-2',$ws,$p0,'thr-worker-2','UI polish worker','Subagent','Idle',$now,$now,'Active');
            """;
        cmd.Parameters.AddWithValue("$ws", Viewer.WorkspaceId.Value);
        cmd.Parameters.AddWithValue("$p0", Project.Value);
        cmd.Parameters.AddWithValue("$p1", "prj-bench-api");
        cmd.Parameters.AddWithValue("$p2", "prj-bench-web");
        cmd.Parameters.AddWithValue("$bot", BotThread.Value);
        cmd.Parameters.AddWithValue("$now", nowMs);
        cmd.ExecuteNonQuery();

        SqliteLiveWorkspaceStore.EnsureProjectBots(tx);

        cmd.Parameters.Clear();
        cmd.CommandText = """
            INSERT INTO app_messages(message_id,thread_id,workspace_id,role,author_id,author_name,markdown,kind,status,created_at_ms,updated_at_ms)
            VALUES($id,$thread,$ws,$role,$authorId,$authorName,$markdown,'send','complete',$ts,$ts);
            """;
        var idParam = cmd.Parameters.Add("$id", SqliteType.Text);
        var threadParam = cmd.Parameters.Add("$thread", SqliteType.Text);
        var wsParam = cmd.Parameters.Add("$ws", SqliteType.Text);
        var roleParam = cmd.Parameters.Add("$role", SqliteType.Text);
        var authorIdParam = cmd.Parameters.Add("$authorId", SqliteType.Text);
        var authorNameParam = cmd.Parameters.Add("$authorName", SqliteType.Text);
        var markdownParam = cmd.Parameters.Add("$markdown", SqliteType.Text);
        var tsParam = cmd.Parameters.Add("$ts", SqliteType.Integer);

        threadParam.Value = BotThread.Value;
        wsParam.Value = Viewer.WorkspaceId.Value;

        for (int i = 0; i < SeededMessageCount; i++)
        {
            bool isUser = (i & 1) == 0;
            idParam.Value = $"blk-bench-{i:D4}";
            roleParam.Value = isUser ? "user" : "assistant";
            authorIdParam.Value = isUser ? Viewer.UserId.Value : "bot-noe";
            authorNameParam.Value = isUser ? Viewer.DisplayName : "Noe Bot";
            markdownParam.Value = isUser
                ? $"Check mission step {i + 1} across `api` and `web` repositories."
                : $"Completed verification step {i + 1}: 0 errors, latency under budget.";
            tsParam.Value = nowMs + i * 1_000L;
            cmd.ExecuteNonQuery();
        }

        tx.Commit();
    }
}

/// <summary>
/// Layer 2 (Real-Time SignalR Broker &amp; Refresh): 100-subscriber fan-out, 60fps (16ms) <c>token.delta</c>
/// burst coalescing, and <see cref="NoeBuildVersion"/> <c>/_noe/version</c> JSON payload serialization.
/// </summary>
[MemoryDiagnoser]
public class RealtimeAndRefreshBenchmarks
{
    private const int SubscriberCount = 100;
    private const int BurstSize = 32;

    private static readonly WorkspaceId Workspace = SeededIds.Workspace;
    private static readonly ProjectId Project = SeededIds.ProjectNoe;
    private static readonly ThreadId Thread = SeededIds.ThreadNoeBot;

    private NoeRealtimeBroker _broker = null!;
    private readonly IAsyncEnumerator<NoeRealtimeEvent>[] _readers = new IAsyncEnumerator<NoeRealtimeEvent>[SubscriberCount];
    private NoeRealtimeEvent _delta = null!;
    private NoeRealtimeEvent _final = null!;

    [GlobalSetup(Targets = [nameof(NoeRealtimeBroker_FanOut_100Subscribers), nameof(NoeRealtimeBroker_TokenDelta_60fpsCoalesce_100Subscribers)])]
    public async Task SetupBroker()
    {
        _broker = new NoeRealtimeBroker(options: new NoeRealtimeOptions
        {
            CoalesceWindow = TimeSpan.FromMilliseconds(16),
            ChannelCapacity = 512,
        });

        for (int i = 0; i < SubscriberCount; i++)
        {
            var filter = new NoeRealtimeSubscriptionFilter(Workspace, new UserId($"usr-bench-100-{i}"), Project, Thread);
            var subscription = await _broker.SubscribeAsync(filter).ConfigureAwait(false);
            _readers[i] = subscription.ReadAllAsync(CancellationToken.None).GetAsyncEnumerator();
        }

        var json = NoeStreamingJsonContext.Default;
        _delta = new NoeRealtimeEvent(
            0,
            NoeStreamKinds.TokenDelta,
            Workspace,
            Project,
            Thread,
            JsonSerializer.Serialize(new TokenDeltaPayload(Thread.Value, "blk-fs-1", "tok "), json.TokenDeltaPayload),
            default);
        _final = new NoeRealtimeEvent(
            0,
            NoeStreamKinds.BlockFinal,
            Workspace,
            Project,
            Thread,
            JsonSerializer.Serialize(new BlockFinalPayload(Thread.Value, "blk-fs-1", "done"), json.BlockFinalPayload),
            default);
    }

    [GlobalCleanup(Targets = [nameof(NoeRealtimeBroker_FanOut_100Subscribers), nameof(NoeRealtimeBroker_TokenDelta_60fpsCoalesce_100Subscribers)])]
    public async Task CleanupBroker()
    {
        foreach (var reader in _readers)
        {
            await reader.DisposeAsync().ConfigureAwait(false);
        }

        await _broker.DisposeAsync().ConfigureAwait(false);
    }

    [Benchmark]
    public async Task<int> NoeRealtimeBroker_FanOut_100Subscribers()
    {
        await _broker.PublishLocalAsync(_final).ConfigureAwait(false);
        int delivered = 0;
        foreach (var reader in _readers)
        {
            if (!await reader.MoveNextAsync().ConfigureAwait(false) || reader.Current.EventName != NoeStreamKinds.BlockFinal)
            {
                throw new InvalidOperationException("Expected one block.final per subscriber.");
            }

            delivered++;
        }

        return delivered;
    }

    [Benchmark]
    public async Task<int> NoeRealtimeBroker_TokenDelta_60fpsCoalesce_100Subscribers()
    {
        for (int i = 0; i < BurstSize; i++)
        {
            await _broker.PublishLocalAsync(_delta).ConfigureAwait(false);
        }

        await _broker.PublishLocalAsync(_final).ConfigureAwait(false);

        int coalescedDeliveries = 0;
        foreach (var reader in _readers)
        {
            while (await reader.MoveNextAsync().ConfigureAwait(false))
            {
                string kind = reader.Current.EventName;
                if (kind == NoeStreamKinds.TokenDelta)
                {
                    coalescedDeliveries++;
                    continue;
                }

                if (kind == NoeStreamKinds.BlockFinal)
                {
                    break;
                }

                throw new InvalidOperationException($"Unexpected realtime event '{kind}'.");
            }
        }

        return coalescedDeliveries;
    }

    [Benchmark]
    public int NoeBuildVersion_SerializeVersionPayload()
    {
        var buffer = new ArrayBufferWriter<byte>(128);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("version", NoeBuildVersion.Current);
            writer.WriteString("startedAtUtc", NoeBuildVersion.StartedAtUtcIso8601);
            writer.WriteEndObject();
        }

        return buffer.WrittenCount;
    }

    [Benchmark]
    public string NoeBuildVersion_ResolveStamp() =>
        NoeBuildVersion.Resolve(
            environmentVersion: null,
            entryAssembly: typeof(RealtimeAndRefreshBenchmarks).Assembly,
            webAssembly: typeof(NoeBuildVersion).Assembly,
            startedAtUtc: NoeBuildVersion.ProcessStartedAtUtc);
}

/// <summary>
/// Layer 3 (Blazor UI &amp; Bot Intelligence): bilingual EN+PT-BR <see cref="RuleIntentDetector"/> capture,
/// <see cref="NoeMissionChecklist"/> grouping, <see cref="NoeMarkdownSegments"/> C# &amp; Markdown code-fence
/// parsing, and Blazor <see cref="HtmlRenderer"/> rendering of <see cref="MissionChecklistDrawer"/> and
/// <see cref="VoiceComposer"/>.
/// </summary>
[MemoryDiagnoser]
public class UiAndIntelligenceBenchmarks
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);

    private const string BilingualBrainDump = """
        The release candidate looks solid. Always run the full benchmark suite before tagging a release.
        Whenever you touch SQLite migrations, verify WAL integrity and foreign keys.
        Never commit secrets or unredacted environment variables.
        Every morning, run a dependency vulnerability scan and summarize open advisories.
        Learn a skill for diagnosing flaky SignalR reconnect tests.
        A compilação ficou verde. Sempre execute os testes antes do commit.
        Sempre que abrir um PR, inclua o resumo das medições de latência.
        Nunca pule a revisão de segurança. A partir de agora, documente decisões de arquitetura em Markdown.
        Cria uma rotina para auditar o uso de memória toda segunda-feira.
        Cria uma skill para analisar perfis do BenchmarkDotNet.
        When will the deployment finish? Quando vai terminar a compilação?
        """;

    private const string RichMarkdownDocument = """
        # Full-Stack Streaming Audit

        Verified zero-allocation hot paths across **SQLite**, **SignalR**, and **Blazor Interactive Server**:

        - Coalesced 60fps `token.delta` bursts under 16ms frame windows.
        - Rendered `MissionChecklistDrawer` and `VoiceComposer` via `HtmlRenderer`.

        ```csharp
        public async ValueTask<int> DrainCoalescedAsync(IAsyncEnumerator<NoeRealtimeEvent> reader)
        {
            var frames = 0;
            while (await reader.MoveNextAsync())
            {
                if (reader.Current.EventName == NoeStreamKinds.BlockFinal)
                    break;
                frames++;
            }
            return frames;
        }
        ```

        Documentation snippet embedded as a Markdown fence:

        ```markdown
        ## Release Checklist
        1. Run `./scripts/run-benchmarks.sh`
        2. Inspect **Mean** and **Allocated** columns
        3. Verify `GET /_noe/version` returns updated stamp
        ```

        And sample wire telemetry:

        ```json
        {"version":"1.0.0-20261219120000","startedAtUtc":"2026-12-19T12:00:00.0000000Z"}
        ```
        """;

    private WorkboardSnapshot _snapshot = null!;
    private ServiceProvider _blazorServices = null!;
    private ILoggerFactory _loggerFactory = null!;
    private Dictionary<string, object?> _drawerParameters = null!;
    private Dictionary<string, object?> _voiceParameters = null!;

    [GlobalSetup]
    public void Setup()
    {
        var pid = SeededIds.ProjectNoe;
        WorkItemSummary Item(string id, string title, WorkItemStatus status, string? missionId, string? missionTitle, int step,
            string? heartbeat = null, ThreadId? worker = null, string? reason = null) =>
            new(
                id,
                pid,
                title,
                title,
                status,
                ["api", "web"],
                [],
                worker,
                null,
                status == WorkItemStatus.NeedsYou,
                reason,
                status == WorkItemStatus.Done ? "Verified · 0 warnings" : null,
                4,
                Now.AddHours(-3),
                Now.AddMinutes(-step),
                missionId,
                missionTitle,
                step,
                heartbeat,
                heartbeat is null ? null : Now.AddSeconds(-15));

        _snapshot = new WorkboardSnapshot(
            pid,
            "noe",
            SeededIds.ThreadNoeBot,
            [
                new ProjectRepoSummary("repo-primary", pid, "primary", "/srv/git/noe", null, "main", true, Now.AddDays(-5)),
                new ProjectRepoSummary("repo-api", pid, "api", "/srv/git/api", null, "main", false, Now.AddDays(-3)),
                new ProjectRepoSummary("repo-web", pid, "web", "/srv/git/web", null, "develop", false, Now.AddDays(-3)),
            ],
            [
                Item("wi-1", "Design WebAuthn schema", WorkItemStatus.Done, "m-passkey", "Ship passkey login", 1),
                Item("wi-2", "Implement passkey endpoints", WorkItemStatus.Running, "m-passkey", "Ship passkey login", 2, "dotnet test · 142/180 passing", new ThreadId("thr-worker-2")),
                Item("wi-3", "Approve DB migration", WorkItemStatus.NeedsYou, "m-passkey", "Ship passkey login", 3, reason: "Migration alters production index"),
                Item("wi-4", "Tune SignalR 60fps coalescer", WorkItemStatus.Done, "m-realtime", "Cut streaming latency", 1),
                Item("wi-5", "Benchmark 100-subscriber fan-out", WorkItemStatus.Running, "m-realtime", "Cut streaming latency", 2, "BenchmarkDotNet iteration 3/3", new ThreadId("thr-worker-5")),
                Item("wi-6", "Verify OpenCode SSE stall recovery", WorkItemStatus.Queued, "m-realtime", "Cut streaming latency", 3),
                Item("wi-7", "Wire voice tier fallback tests", WorkItemStatus.Done, "m-voice", "3-tier voice composer", 1),
                Item("wi-8", "Validate HomeLab STT proxy health", WorkItemStatus.Inbox, "m-voice", "3-tier voice composer", 2),
                Item("wi-9", "Write release notes", WorkItemStatus.Inbox, null, null, 0),
                Item("wi-10", "Bump Monaco worker bundle", WorkItemStatus.Done, null, null, 0),
                Item("wi-11", "Retire legacy benchmark baseline", WorkItemStatus.Archived, null, null, 0),
            ],
            14,
            Now.AddMinutes(-20));

        _blazorServices = new ServiceCollection()
            .AddLogging()
            .BuildServiceProvider();
        _loggerFactory = _blazorServices.GetRequiredService<ILoggerFactory>();

        _drawerParameters = new Dictionary<string, object?>
        {
            ["Snapshot"] = _snapshot,
            ["Expanded"] = true,
            ["Clock"] = Now,
        };

        _voiceParameters = new Dictionary<string, object?>
        {
            ["Capabilities"] = new VoiceCapabilitiesDto(
                ModelSupportsAudio: true,
                ActiveProviderId: "openai",
                ActiveModelId: "gpt-5.5-audio",
                HomeLabProxyConfigured: true,
                HomeLabProxyModel: "whisper-large-v3",
                MaxAudioBytes: 10 * 1024 * 1024,
                SupportedMediaTypes: ["audio/webm", "audio/ogg"],
                RecommendedTier: VoiceInputTier.ModelAudio),
            ["BrowserSttAvailable"] = true,
        };
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        _blazorServices.Dispose();
    }

    [Benchmark]
    public RuleIntentScan RuleIntentDetector_Scan_EnAndPtBr() =>
        RuleIntentDetector.Scan(BilingualBrainDump);

    [Benchmark]
    public NoeChecklistView NoeMissionChecklist_BuildGrouping() =>
        NoeMissionChecklist.Build(_snapshot);

    [Benchmark]
    public IReadOnlyList<NoeMarkdownSegment> NoeMarkdownSegments_SplitCSharpAndMarkdownFences() =>
        NoeMarkdownSegments.Split(RichMarkdownDocument);

    [Benchmark]
    public Task<int> BlazorHtmlRenderer_MissionChecklistDrawer() =>
        RenderComponentLengthAsync<MissionChecklistDrawer>(_drawerParameters);

    [Benchmark]
    public Task<int> BlazorHtmlRenderer_VoiceComposer() =>
        RenderComponentLengthAsync<VoiceComposer>(_voiceParameters);

    private async Task<int> RenderComponentLengthAsync<TComponent>(Dictionary<string, object?> parameters)
        where TComponent : IComponent
    {
        await using var renderer = new HtmlRenderer(_blazorServices, _loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = ParameterView.FromDictionary(parameters);
            var root = await renderer.RenderComponentAsync<TComponent>(view).ConfigureAwait(false);
            return root.ToHtmlString().Length;
        }).ConfigureAwait(false);
    }
}

/// <summary>
/// Layer 4 (Agent &amp; Provider Communication): OpenCode direct SSE decoding (100 token events),
/// Claude NDJSON frame splitting, Codex JSON-RPC 2.0 encode/decode, Antigravity ACP JSON-RPC 2.0 round-trip
/// &amp; isolated environment/version gating, and DirectApi SSE token decoding.
/// </summary>
[MemoryDiagnoser]
public class AgentAndProviderBenchmarks
{
    private const int TokenEventCount = 100;

    private const string CodexNotificationLine =
        """{"jsonrpc":"2.0","method":"item/agentMessage/delta","params":{"threadId":"thr-codex-bench","itemId":"item-1","delta":"All full-stack benchmarks passed."}}""";

    private const string CodexResponseLine =
        """{"jsonrpc":"2.0","id":42,"result":{"turn":{"id":"turn-bench-1","status":"inProgress"}}}""";

    private OpenCodeSseReader _openCodeReader = null!;
    private byte[] _openCodeSsePayload = null!;

    private ClaudeLineSplitter _claudeSplitter = null!;
    private byte[] _claudeNdjsonPayload = null!;
    private List<ClaudeStreamLine> _claudeLines = null!;

    private LoopbackAcpTransport _antigravityTransport = null!;
    private AntigravityAcpConnection _antigravityConnection = null!;
    private ProviderInstanceId _antigravityInstanceId;
    private string _antigravityStateRoot = null!;
    private Dictionary<string, string> _antigravityHostEnv = null!;

    private DirectApiSseParser _directApiParser = null!;
    private byte[] _directApiSsePayload = null!;
    private EndpointWireProfile _chatWireProfile = null!;
    private ProviderInstanceId _directApiInstanceId;
    private ThreadId _threadId;
    private OwnerEpoch _ownerEpoch;
    private RunId _runId;

    [GlobalSetup]
    public void Setup()
    {
        _openCodeReader = new OpenCodeSseReader(TimeProvider.System);
        var openCodeBuilder = new StringBuilder(TokenEventCount * 160);
        for (int i = 1; i <= TokenEventCount; i++)
        {
            openCodeBuilder.Append("id: evt-").Append(i).Append('\n');
            openCodeBuilder.Append("event: message.part.updated\n");
            openCodeBuilder.Append("data: {\"type\":\"message.part.updated\",\"properties\":{\"part\":{\"id\":\"prt-1\",\"type\":\"text\",\"delta\":\"token-\"}}}\n\n");
        }

        _openCodeSsePayload = Encoding.UTF8.GetBytes(openCodeBuilder.ToString());

        _claudeSplitter = new ClaudeLineSplitter(maxLineBytes: 1 * 1024 * 1024);
        _claudeLines = new List<ClaudeStreamLine>(TokenEventCount + 4);
        var claudeBuilder = new StringBuilder(TokenEventCount * 140);
        for (int i = 0; i < TokenEventCount; i++)
        {
            claudeBuilder.Append("{\"type\":\"stream_event\",\"event\":{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"chunk \"}}}\n");
        }

        _claudeNdjsonPayload = Encoding.UTF8.GetBytes(claudeBuilder.ToString());

        _antigravityTransport = new LoopbackAcpTransport();
        _antigravityConnection = new AntigravityAcpConnection(
            _antigravityTransport,
            TimeSpan.FromSeconds(10),
            TimeProvider.System,
            new NullAcpClientHandler());
        _antigravityConnection.Start();
        _antigravityInstanceId = new ProviderInstanceId("antigravity-bench");
        _antigravityStateRoot = Path.Combine(Path.GetTempPath(), "noe-bench-antigravity-state");
        _antigravityHostEnv = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["PATH"] = "/usr/local/bin:/usr/bin:/bin",
            ["LANG"] = "en_US.UTF-8",
            ["TERM"] = "xterm-256color",
            ["GEMINI_API_KEY"] = "should-never-leak",
        };

        var directApiBuilder = new StringBuilder((TokenEventCount + 2) * 140);
        for (int i = 0; i < TokenEventCount; i++)
        {
            directApiBuilder.Append("data: {\"id\":\"chatcmpl-fs\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"tok \"},\"finish_reason\":null}]}\n\n");
        }

        directApiBuilder.Append("data: {\"id\":\"chatcmpl-fs\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n");
        directApiBuilder.Append("data: [DONE]\n\n");
        _directApiSsePayload = Encoding.UTF8.GetBytes(directApiBuilder.ToString());

        _directApiParser = new DirectApiSseParser();
        _chatWireProfile = EndpointWireCatalog.CreateDefault()
            .Resolve(KnownModels.DeepSeekFlash, "deepseek", new DateOnly(2026, 12, 18));
        _directApiInstanceId = new ProviderInstanceId("bench-direct-api");
        _threadId = new ThreadId("thr-bench-direct");
        _ownerEpoch = new OwnerEpoch(1);
        _runId = new RunId("run-bench-direct");
    }

    [GlobalCleanup]
    public async Task Cleanup()
    {
        await _antigravityConnection.DisposeAsync().ConfigureAwait(false);
        _openCodeReader.Dispose();
    }

    [Benchmark]
    public async Task<int> OpenCodeSseReader_Decode100TokenEvents()
    {
        using var stream = new MemoryStream(_openCodeSsePayload, writable: false);
        int bytesDecoded = 0;
        await foreach (var frame in _openCodeReader
            .ReadStreamAsync(stream, Timeout.InfiniteTimeSpan, initialLastEventId: "evt-0", CancellationToken.None)
            .ConfigureAwait(false))
        {
            bytesDecoded += frame.Data.Length;
        }

        return bytesDecoded;
    }

    [Benchmark]
    public int ClaudeLineSplitter_Split100NdjsonFrames()
    {
        _claudeLines.Clear();
        ReadOnlySpan<byte> payload = _claudeNdjsonPayload;
        for (int offset = 0; offset < payload.Length; offset += 256)
        {
            int size = Math.Min(256, payload.Length - offset);
            _claudeSplitter.Push(payload.Slice(offset, size), _claudeLines);
        }

        _claudeSplitter.Finish(_claudeLines);
        return _claudeLines.Count;
    }

    [Benchmark]
    public int CodexJsonRpcProtocol_EncodeAndDecode()
    {
        string requestJson = CodexJsonRpcProtocol.BuildTurnStart(
            id: 42,
            threadId: "thr-codex-bench",
            cwd: "/workspace/noe",
            model: "gpt-5.5-codex",
            approvalPolicy: "on-request",
            sandboxPolicyType: "workspace-write",
            summary: "concise",
            promptText: "Run full-stack benchmarks and verify zero regressions.");

        bool okNotify = CodexJsonRpcProtocol.TryParseInboundLine(CodexNotificationLine, out var notifyFrame, out _);
        bool okResponse = CodexJsonRpcProtocol.TryParseInboundLine(CodexResponseLine, out var responseFrame, out _);
        if (!okNotify || !okResponse)
        {
            throw new InvalidOperationException("Expected valid Codex JSON-RPC frames.");
        }

        return requestJson.Length + notifyFrame.RawJson.Length + responseFrame.RawJson.Length;
    }

    [Benchmark]
    public async Task<bool> AntigravityAcpConnection_JsonRpcRoundTrip()
    {
        var response = await _antigravityConnection.RequestAsync(
            "session/prompt",
            new JsonObject
            {
                ["sessionId"] = "agy-ses-bench",
                ["prompt"] = "Verify benchmark harness status.",
            },
            CancellationToken.None,
            bounded: false).ConfigureAwait(false);

        return response.IsSuccess;
    }

    [Benchmark]
    public int AntigravityEnvironmentAndVersionGate()
    {
        bool eagerMcp = AntigravityVersion.IsAtLeast("1.5.29", AntigravityFeatureGates.EagerMcpServers);
        var isolated = AntigravityEnvironmentBuilder.Build(
            _antigravityInstanceId,
            _antigravityStateRoot,
            hostEnvironment: _antigravityHostEnv);
        return isolated.Variables.Count + (eagerMcp ? 1 : 0);
    }

    [Benchmark]
    public async Task<int> DirectApiSseParser_Decode100TokenEvents()
    {
        using var stream = new MemoryStream(_directApiSsePayload, writable: false);
        var transcript = new DirectApiTurnTranscript();
        int count = 0;
        await foreach (var _ in _directApiParser.ParseStreamAsync(
            stream,
            _chatWireProfile,
            _directApiInstanceId,
            _threadId,
            _ownerEpoch,
            _runId,
            transcript,
            contextWindowTokens: 128_000,
            CancellationToken.None).ConfigureAwait(false))
        {
            count++;
        }

        return count;
    }

    private sealed class LoopbackAcpTransport : IAntigravityAcpTransport
    {
        private readonly Channel<string> _inbound = Channel.CreateUnbounded<string>(new UnboundedChannelOptions
        {
            SingleReader = true,
            SingleWriter = false,
        });

        private int _closed;

        public bool IsClosed => Volatile.Read(ref _closed) != 0;

        public string StderrDiagnostics => string.Empty;

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            using var doc = JsonDocument.Parse(jsonLine);
            if (doc.RootElement.TryGetProperty("id", out var idProp) && idProp.TryGetInt64(out var id))
            {
                string idText = id.ToString(System.Globalization.CultureInfo.InvariantCulture);
                _inbound.Writer.TryWrite(
                    "{\"jsonrpc\":\"2.0\",\"id\":" + idText + ",\"result\":{\"stopReason\":\"end_turn\"}}");
            }

            return ValueTask.CompletedTask;
        }

        public async IAsyncEnumerable<string> ReadLinesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var line in _inbound.Reader.ReadAllAsync(ct).ConfigureAwait(false))
            {
                yield return line;
            }
        }

        public Task CloseAsync(CancellationToken ct = default)
        {
            if (Interlocked.Exchange(ref _closed, 1) == 0)
            {
                _inbound.Writer.TryComplete();
            }

            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync() => new(CloseAsync());
    }

    private sealed class NullAcpClientHandler : IAcpClientHandler
    {
        public void OnNotification(string method, JsonElement parameters)
        {
        }

        public Task<JsonNode?> OnRequestAsync(string method, JsonElement parameters, CancellationToken ct) =>
            Task.FromResult<JsonNode?>(new JsonObject());

        public void OnClosed(Exception? fault)
        {
        }
    }
}
