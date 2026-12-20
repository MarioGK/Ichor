using Noe.Abstractions.Ui;
using Noe.Contracts.Events;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Onboarding;

namespace Noe.Web.Projections;

/// <summary>
/// Thread-safe seeded in-memory projection store implementing <see cref="INoeProjectionReader"/>
/// and <see cref="ISeededDemoMutator"/> for U02–U15 screens and live demo verification.
/// Contains zero real or placeholder secret prefixes.
/// </summary>
public sealed class SeededNoeProjectionReader : INoeRichProjectionReader, ISeededDemoMutator
{
    public const string NoeAccentBlue = "#3d9cff";
    public const string TerrascaleAccentCyan = "#22d3ee";
    public const string EdgeProxyAccentMint = "#2ee59d";

    public const int MaxMessagesPerThread = 500;
    public const int MaxLogsPerThread = 500;
    public const int MaxShareSnapshots = 64;
    public const int MaxAuditEntries = 1000;
    public const string UncertainEffectsTileKey = "uncertain-effects";

    private readonly Lock _gate = new();
    private readonly TimeProvider _timeProvider;
    private readonly DateTimeOffset _baseTime;

    private long _revision = 42;
    private long _nextSeq;
    private string _defaultTheme = "oled";

    private readonly List<ProjectBotState> _projects;
    private readonly List<SeededThreadNavProjection> _threadNav;
    private readonly Dictionary<ThreadId, ChatThreadState> _threads;
    private readonly Dictionary<RequestId, NeedsYouStateEntry> _needsYou;
    private readonly List<SandboxSummaryProjection> _sandboxes;
    private readonly List<RecoverabilityTileProjection> _recoverabilityTiles;
    private readonly List<SeededMeshPeer> _meshPeers;
    private readonly SeededSandboxCostBreakdown _sandboxCosts;
    private readonly List<EventHandlerDescriptorSummary> _handlerSummaries;
    private readonly List<SeededEventHandlerDetail> _handlerDetails;
    private readonly List<RecentEventSummary> _recentEvents;
    private readonly List<SeededWebhookDelivery> _webhookDeliveries;
    private readonly SeededEventReplayTrace _replayTrace;
    private readonly List<SeededReviewFinding> _findings;
    private readonly List<SeededDiffFile> _diffFiles;
    private readonly List<SeededDriveDocument> _driveDocs;
    private readonly List<SeededPullRequestItem> _pullRequests;
    private readonly List<SeededLibraryPage> _libraryPages;
    private readonly SeededTerminalSession _terminal;
    private readonly List<SeededPreviewEnvironment> _previews;
    private readonly List<SeededSubagentDetail> _subagents;
    private readonly Dictionary<(ProjectId ProjectId, ThreadId ThreadId), List<SeededThreadLogEntry>> _threadLogsByScope;
    private readonly List<SeededSecretMetadata> _secrets;
    private readonly List<SeededMcpServerItem> _mcpServers;
    private readonly List<SeededSkillItem> _skills;
    private readonly List<SeededWorkspaceMember> _members;
    private readonly List<SeededWorkspaceInvite> _invites;
    private readonly List<SeededShareLinkMetadata> _shareLinks;
    private readonly List<string> _policyRules;
    private readonly List<AnalyticsSeriesPoint> _costSeries;
    private readonly List<AnalyticsSeriesPoint> _cacheHitSeries;
    private readonly List<AnalyticsSeriesPoint> _tokenSeries;
    private readonly List<SeededModelCostBreakdown> _modelBreakdown;
    private readonly List<AuditEntryProjection> _auditEntries;
    private readonly List<PresenceMember> _presence;
    private readonly List<CommandPaletteItem> _paletteItems;
    private readonly Dictionary<ShareSnapshotId, ShareSnapshotProjection> _shareSnapshots;
    private readonly Queue<ShareSnapshotId> _shareSnapshotOrder;
    private readonly List<string> _defaultProtectedPaths;

    public SeededNoeProjectionReader(TimeProvider? timeProvider = null)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
        _baseTime = _timeProvider.GetUtcNow();

        _defaultProtectedPaths =
        [
            ".noe/**",
            ".github/workflows/**",
            "Directory.Build.props",
            "Directory.Packages.props",
            "OWNERS.toml"
        ];

        _members =
        [
            new(SeededIds.UserMario, "Mario Karaziaki", "mario", WorkspaceRole.Owner, PresenceState.Online, _baseTime.AddSeconds(-18)),
            new(SeededIds.UserElena, "@reviewer", "reviewer", WorkspaceRole.Collaborator, PresenceState.Typing, _baseTime.AddSeconds(-4)),
            new(SeededIds.UserKai, "@ops", "ops", WorkspaceRole.Viewer, PresenceState.Online, _baseTime.AddMinutes(-2))
        ];

        _presence =
        [
            new(SeededIds.UserMario, "Mario Karaziaki", null, PresenceState.Online, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, null, _baseTime.AddSeconds(-18)),
            new(SeededIds.UserElena, "@reviewer", null, PresenceState.Typing, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, _baseTime.AddSeconds(12), _baseTime.AddSeconds(-4)),
            new(SeededIds.UserKai, "@ops", null, PresenceState.Online, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, null, _baseTime.AddMinutes(-2))
        ];

        _projects =
        [
            new(SeededIds.ProjectNoe, "noe", "Noe", NoeAccentBlue, SeededIds.ThreadNoeBot, ThreadStatus.Working, ActiveSwarmCount: 1, OpenPrCount: 3, AutoMergeFrozen: false, _baseTime.AddSeconds(-12)),
            new(SeededIds.ProjectTerrascale, "terrascale-core", "TerraScale Core", TerrascaleAccentCyan, SeededIds.ThreadTerrascaleBot, ThreadStatus.Waiting, ActiveSwarmCount: 0, OpenPrCount: 2, AutoMergeFrozen: false, _baseTime.AddMinutes(-9)),
            new(SeededIds.ProjectEdgeProxy, "edge-proxy", "Edge Proxy", EdgeProxyAccentMint, SeededIds.ThreadEdgeProxyBot, ThreadStatus.Idle, ActiveSwarmCount: 0, OpenPrCount: 0, AutoMergeFrozen: false, _baseTime.AddHours(-2))
        ];

        _threadNav =
        [
            new(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "Noe · Bot", ThreadStatus.Working, ThreadVisibility.Active, UnreadCount: 0, NeedsYou: true, Group: "Active"),
            new(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled, "SQLite WAL group-commit tuning", ThreadStatus.Idle, ThreadVisibility.Settled, UnreadCount: 0, NeedsYou: false, Group: "Settled"),
            new(SeededIds.ProjectTerrascale, SeededIds.ThreadTerrascaleBot, "TerraScale Core · Bot", ThreadStatus.Waiting, ThreadVisibility.Active, UnreadCount: 1, NeedsYou: true, Group: "Active"),
            new(SeededIds.ProjectEdgeProxy, SeededIds.ThreadEdgeProxyBot, "Edge Proxy · Bot", ThreadStatus.Idle, ThreadVisibility.Active, UnreadCount: 0, NeedsYou: false, Group: "Active")
        ];

        _needsYou = new Dictionary<RequestId, NeedsYouStateEntry>
        {
            [SeededIds.NeedsYouOpenDecision] = new(
                new NeedsYouSummary(
                    SeededIds.NeedsYouOpenDecision,
                    SeededIds.ProjectNoe,
                    "noe",
                    SeededIds.ThreadNoeBot,
                    NeedsYouKind.Decision,
                    NeedsYouState.Open,
                    "Select SSE backpressure skip threshold",
                    "Should slow tabs trigger a full view refresh at 10,000 events or 4 MiB buffered delta, whichever arrives first?",
                    Urgent: true,
                    ClaimedByUserId: null,
                    CreatedAt: _baseTime.AddMinutes(-6),
                    ExpiresAt: _baseTime.AddHours(2),
                    Revision: 40),
                new SeededNeedsYouMeta(SeededIds.NeedsYouOpenDecision, null, null)),

            [SeededIds.NeedsYouClaimedElena] = new(
                new NeedsYouSummary(
                    SeededIds.NeedsYouClaimedElena,
                    SeededIds.ProjectNoe,
                    "noe",
                    SeededIds.ThreadNoeBot,
                    NeedsYouKind.Approval,
                    NeedsYouState.Claimed,
                    "Protected path edit in Directory.Packages.props",
                    "PR #142 bumps Markdig patch version for fenced table alignment; requires owner or delegated approval.",
                    Urgent: false,
                    ClaimedByUserId: SeededIds.UserElena,
                    CreatedAt: _baseTime.AddMinutes(-19),
                    ExpiresAt: _baseTime.AddHours(6),
                    Revision: 41),
                new SeededNeedsYouMeta(SeededIds.NeedsYouClaimedElena, "@reviewer", "RE")),

            [SeededIds.NeedsYouTerrascaleApproval] = new(
                new NeedsYouSummary(
                    SeededIds.NeedsYouTerrascaleApproval,
                    SeededIds.ProjectTerrascale,
                    "terrascale-core",
                    SeededIds.ThreadTerrascaleBot,
                    NeedsYouKind.Policy,
                    NeedsYouState.Open,
                    "Approve migration window for index rebuild",
                    "Online HNSW shard compaction is ready on replica set eu-west; awaiting confirmation before switching read alias.",
                    Urgent: false,
                    ClaimedByUserId: null,
                    CreatedAt: _baseTime.AddMinutes(-34),
                    ExpiresAt: _baseTime.AddHours(12),
                    Revision: 37),
                new SeededNeedsYouMeta(SeededIds.NeedsYouTerrascaleApproval, null, null))
        };

        var headSha = new GitRevision("c4d8e2f91a0b73e5d6c1f2a4b8e9d0c3f7a1b2e4");
        var baseSha = new GitRevision("9b7a1f3e2c4d8e5f6a7b8c9d0e1f2a3b4c5d6e7f");
        var roundKey = RoundKey.Create(
            SeededIds.ProjectNoe,
            "MarioGK/Noe",
            142,
            headSha,
            baseSha,
            Sha256Digest.Compute("noe-policy-v14"),
            round: 3);

        var noeCrew = new List<CrewMemberSummary>
        {
            new(new ThreadId("thr-crew-pm"), "pm", "PM", "claude-opus-5-5", ThreadStatus.Waiting, 0, 2, 0, _baseTime.AddMinutes(-2)),
            new(new ThreadId("thr-crew-coding"), "coding", "Coding", "DeepSeek-V4.1-Flash-1214", ThreadStatus.Working, 5, 12, 0, _baseTime.AddSeconds(-4)),
            new(new ThreadId("thr-crew-qa"), "qa", "QA", "Meta Muse Ember 1.1", ThreadStatus.Working, 2, 4, 0, _baseTime.AddSeconds(-9)),
            new(new ThreadId("thr-crew-review"), "review", "Review", "gpt-6.3-astra", ThreadStatus.Idle, 0, 3, 0, _baseTime.AddMinutes(-4))
        };

        var noeSwarm = new SwarmSummary(
            "swm-u01-parallel-01",
            SeededIds.ThreadNoeBot,
            "coding",
            Total: 18,
            Running: 5,
            Done: 12,
            Failed: 0,
            TokensUsed: 183_402,
            EstimatedCostUsd: 0.041m,
            UpdatedAt: _baseTime.AddSeconds(-3));

        var noeSwarmDetail = new SeededSwarmDetail(
            noeSwarm.SwarmId,
            "Wire SSE topic fan-out & cursor replay",
            QueuedCount: 1,
            ModelLabel: "DeepSeek-V4.1-Flash-1214 · Meta Muse Ember 1.1",
            Agents:
            [
                new("agt-01", "TopicConnectionManager", NoeBotStatus.Idle, "DeepSeek-V4.1-Flash-1214", 18_240),
                new("agt-02", "CursorRetentionPruner", NoeBotStatus.Working, "DeepSeek-V4.1-Flash-1214", 12_910),
                new("agt-03", "PresenceDeduplicator", NoeBotStatus.Working, "Meta Muse Ember 1.1", 9_440),
                new("agt-04", "ReplayGapGuard", NoeBotStatus.Working, "DeepSeek-V4.1-Flash-1214", 14_320),
                new("agt-05", "BackpressureSkipCheck", NoeBotStatus.Working, "Meta Muse Ember 1.1", 8_105),
                new("agt-06", "DemandTokenGate", NoeBotStatus.Working, "DeepSeek-V4.1-Flash-1214", 7_820)
            ]);

        var noePow = new PowSummary(
            new PowId("pow-noe-142-r3"),
            roundKey,
            PrNumber: 142,
            HeadSha: headSha,
            State: VerificationState.Verified,
            PassedChecks: 4,
            TotalChecks: 4,
            OpenFindings: 1,
            CriticalFindings: 0,
            ProtectedPathsTouched: false,
            MergeEligible: true,
            UpdatedAt: _baseTime.AddMinutes(-1));

        var noePowDetail = new SeededPowDetail(
            noePow.PowId,
            "Round 3 · Multiplexed SSE cursor replay",
            BaseSha: baseSha.Value,
            FilesChanged: 9,
            Additions: 486,
            Deletions: 74,
            EnvironmentDigest: Sha256Digest.Compute("net11.0.100-linux-x64-sbx-us-01").Value[..12],
            PrUrl: "https://github.com/MarioGK/Noe/pull/142",
            StackLabel: "2/3",
            StackIndex: 2,
            StackTotal: 3,
            Facts:
            [
                new("head-base", NoeCheckOutcome.Passed, Digest: $"{headSha.Value[..7]} on {baseSha.Value[..7]}"),
                new("dotnet build", NoeCheckOutcome.Passed, TimeSpan.FromSeconds(11.4), "0 warnings, 0 errors"),
                new("dotnet test", NoeCheckOutcome.Passed, TimeSpan.FromSeconds(18.2), "247/247 passed"),
                new("merge-tree", NoeCheckOutcome.Passed, TimeSpan.FromMilliseconds(320), "clean (no conflicts)")
            ],
            Claims:
            [
                "Cursor retention survives a 10-minute mobile deep sleep before triggering a full view refresh.",
                "Duplicate tab reconnects cancel the prior stream synchronously without leaking sockets.",
                "No token deltas are written to noe.db during 96-agent fan-out."
            ]);

        const string assistantMarkdown = """
            I finished wiring the multiplexed cursor replay path across `TopicConnectionManager` and the SSE fan-out loop. Every tab keeps a single stream and reconnects using Last-Event-ID or its 10-minute retained cursor.

            | Path | Behavior | Latency target |
            |---|---|---|
            | Duplicate `cid` reconnect | Cancels prior `CancellationTokenSource` immediately | `< 1 ms` |
            | `POST /cmd/ui/focus` | Atomic `TopicSet` swap, signals loop wakeup | `< 1 ms` |
            | Cursor behind `retention_floor` | Triggers full view refresh on `#main` | `< 45 ms` |

            ```csharp
            var reg = connections.RegisterConnection(
                connectionId,
                workspaceId,
                userId,
                TopicSet.From(new TopicKey($"thread:{threadId}")),
                initialCursorSeq: lastEventId);
            ```

            References: `src/Noe.Web/Projections/TopicConnectionManager.cs` and plan sections §18.5 (SSE rules) and §21.1 (recoverability tiles).
            """;

        var noeBlocks = new List<MessageBlockProjection>
        {
            new(
                "blk-noe-101",
                101,
                "user",
                "Mario Karaziaki",
                "Implement per-connection SSE topic management with 10-minute cursor retention, atomic focus updates, and realistic projection fixtures for the OLED shell.",
                null,
                IsStreaming: false,
                IsAside: false,
                IsImmutable: true,
                _baseTime.AddMinutes(-14),
                Revision: 38),
            new(
                "blk-noe-102",
                102,
                "assistant",
                "noe",
                assistantMarkdown,
                null,
                IsStreaming: false,
                IsAside: false,
                IsImmutable: true,
                _baseTime.AddMinutes(-8),
                Revision: 39),
            new(
                "blk-noe-103",
                103,
                "user",
                "@reviewer",
                "Flagging for Mario: I already claimed the Markdig package bump approval so we don't double-review it.",
                null,
                IsStreaming: false,
                IsAside: true,
                IsImmutable: true,
                _baseTime.AddMinutes(-5),
                Revision: 40),
            new(
                "blk-noe-104",
                104,
                "system",
                "merge-executor",
                "Verified round 3 against trusted base policy v14. Stacked PR #142 (2/3) is ready once PR #141 merges.",
                null,
                IsStreaming: false,
                IsAside: false,
                IsImmutable: true,
                _baseTime.AddMinutes(-1),
                Revision: 42)
        };

        var noeMeta = new Dictionary<string, SeededMessageMeta>(StringComparer.Ordinal)
        {
            ["blk-noe-101"] = new("blk-noe-101", DeliveryState: "Sent", AuthorInitials: "MK"),
            ["blk-noe-102"] = new("blk-noe-102", Specialist: NoeSpecialistRole.Coding, ReplyCount: 2, AuthorInitials: "NO"),
            ["blk-noe-103"] = new("blk-noe-103", AuthorInitials: "RE"),
            ["blk-noe-104"] = new("blk-noe-104", RunAs: "merge-executor", Specialist: NoeSpecialistRole.Review, AuthorInitials: "ME")
        };

        _threads = new Dictionary<ThreadId, ChatThreadState>
        {
            [SeededIds.ThreadNoeBot] = new(
                SeededIds.ProjectNoe,
                "noe",
                SeededIds.ThreadNoeBot,
                "Noe · Bot",
                ThreadKind.Bot,
                ThreadStatus.Working,
                ThreadVisibility.Active,
                OwnerEpoch.New(),
                NoeAccentBlue,
                noeBlocks,
                noeMeta,
                noeCrew,
                [noeSwarm],
                new Dictionary<string, SeededSwarmDetail>(StringComparer.Ordinal) { [noeSwarm.SwarmId] = noeSwarmDetail },
                noePow,
                noePowDetail,
                HasMoreHistory: true,
                StackLabel: "2/3",
                StackIndex: 2,
                StackTotal: 3,
                TypingLabel: "@reviewer is typing...",
                Wake: new SeededWakeMeta("sbx-us-01", "ExecutionReady", MedianWakeSeconds: 4, ElapsedSeconds: 4, IsWaking: false, SandboxId: SeededIds.SandboxUs01)),

            [SeededIds.ThreadNoeSettled] = new(
                SeededIds.ProjectNoe,
                "noe",
                SeededIds.ThreadNoeSettled,
                "SQLite WAL group-commit tuning",
                ThreadKind.Side,
                ThreadStatus.Idle,
                ThreadVisibility.Settled,
                OwnerEpoch.New(),
                NoeAccentBlue,
                [
                    new("blk-set-201", 201, "user", "Mario Karaziaki", "Measure group-commit batching latency at 64 concurrent enqueues.", null, false, false, true, _baseTime.AddDays(-2), 18),
                    new("blk-set-202", 202, "assistant", "noe", "Batch window 2 ms / 256 commands reduced fsync calls by 19× with p99 queue wait at 3.8 ms.", null, false, false, true, _baseTime.AddDays(-2).AddMinutes(6), 19)
                ],
                new Dictionary<string, SeededMessageMeta>(StringComparer.Ordinal)
                {
                    ["blk-set-201"] = new("blk-set-201", AuthorInitials: "MK"),
                    ["blk-set-202"] = new("blk-set-202", Specialist: NoeSpecialistRole.Qa, AuthorInitials: "NO")
                },
                [noeCrew[2]],
                [],
                new Dictionary<string, SeededSwarmDetail>(StringComparer.Ordinal),
                LatestPow: null,
                PowDetail: null,
                HasMoreHistory: false,
                StackLabel: null,
                StackIndex: 0,
                StackTotal: 0,
                TypingLabel: null,
                Wake: null),

            [SeededIds.ThreadTerrascaleBot] = new(
                SeededIds.ProjectTerrascale,
                "terrascale-core",
                SeededIds.ThreadTerrascaleBot,
                "TerraScale Core · Bot",
                ThreadKind.Bot,
                ThreadStatus.Waiting,
                ThreadVisibility.Active,
                OwnerEpoch.New(),
                TerrascaleAccentCyan,
                [
                    new("blk-ts-301", 301, "user", "@ops", "Prepare eu-west HNSW shard compaction before read-alias switchover.", null, false, false, true, _baseTime.AddMinutes(-42), 34),
                    new("blk-ts-302", 302, "assistant", "terrascale-core", "Compaction dry run completed in 4m 12s with 0 recall regression at `ef_search=128`. Waiting on policy approval before flipping the read alias.", null, false, false, true, _baseTime.AddMinutes(-35), 37)
                ],
                new Dictionary<string, SeededMessageMeta>(StringComparer.Ordinal)
                {
                    ["blk-ts-301"] = new("blk-ts-301", AuthorInitials: "KT"),
                    ["blk-ts-302"] = new("blk-ts-302", Specialist: NoeSpecialistRole.Pm, AuthorInitials: "TS")
                },
                [
                    new(new ThreadId("thr-ts-pm"), "pm", "PM", "claude-opus-5-5", ThreadStatus.Waiting, 0, 1, 0, _baseTime.AddMinutes(-35))
                ],
                [],
                new Dictionary<string, SeededSwarmDetail>(StringComparer.Ordinal),
                LatestPow: null,
                PowDetail: null,
                HasMoreHistory: false,
                StackLabel: null,
                StackIndex: 0,
                StackTotal: 0,
                TypingLabel: null,
                Wake: null),

            [SeededIds.ThreadEdgeProxyBot] = new(
                SeededIds.ProjectEdgeProxy,
                "edge-proxy",
                SeededIds.ThreadEdgeProxyBot,
                "Edge Proxy · Bot",
                ThreadKind.Bot,
                ThreadStatus.Idle,
                ThreadVisibility.Active,
                OwnerEpoch.New(),
                EdgeProxyAccentMint,
                [
                    new("blk-ep-401", 401, "assistant", "edge-proxy", "All HTTP/2 ingress routes are healthy. TLS certificates auto-renew in 41 days.", null, false, false, true, _baseTime.AddHours(-2), 28)
                ],
                new Dictionary<string, SeededMessageMeta>(StringComparer.Ordinal)
                {
                    ["blk-ep-401"] = new("blk-ep-401", AuthorInitials: "EP")
                },
                [],
                [],
                new Dictionary<string, SeededSwarmDetail>(StringComparer.Ordinal),
                LatestPow: null,
                PowDetail: null,
                HasMoreHistory: false,
                StackLabel: null,
                StackIndex: 0,
                StackTotal: 0,
                TypingLabel: null,
                Wake: null)
        };

        // History paging walks backward from the newest block. Keep that invariant across every seed.
        foreach (var thread in _threads.Values)
            thread.Blocks.Sort(static (a, b) => a.Seq.CompareTo(b.Seq));
        _nextSeq = _threads.Values.SelectMany(static t => t.Blocks).Max(static b => b.Seq) + 1;

        _sandboxes =
        [
            new(SeededIds.SandboxUs01, new SandboxExternalId("a37us01gvisor01"), "sbx-us-01", SandboxPoolType.Default, SandboxState.Running, GuestReadinessStage.ExecutionReady, 4, 16, 40, "private", ActiveThreadCount: 6, HasEvacuationBlock: true, SleepScheduledAt: null, _baseTime.AddSeconds(-8)),
            new(SeededIds.SandboxEuVm02, new SandboxExternalId("a37euvm02kvm02"), "sbx-eu-vm-02", SandboxPoolType.Vm, SandboxState.Sleeping, GuestReadinessStage.StateSynchronized, 4, 32, 80, "private", ActiveThreadCount: 0, HasEvacuationBlock: false, SleepScheduledAt: _baseTime.AddMinutes(-12), _baseTime.AddMinutes(-12)),
            new(SeededIds.SandboxPub03, new SandboxExternalId("a37pub03gvisor03"), "sbx-pub-03", SandboxPoolType.Default, SandboxState.Running, GuestReadinessStage.ExecutionReady, 4, 16, 40, "public", ActiveThreadCount: 1, HasEvacuationBlock: false, SleepScheduledAt: null, _baseTime.AddMinutes(-3))
        ];

        _meshPeers =
        [
            new(new PeerId("peer-homelab"), "homelab", NodeRole.Anchor, AuthorityMode.AnchorAuthoritative, IsOnline: true, "100.88.1.10", "4s ago", IsAuthority: true, "0.4.2"),
            new(new PeerId("peer-mario-laptop"), "mario-laptop", NodeRole.Desktop, AuthorityMode.AnchorAuthoritative, IsOnline: true, "100.88.1.24", "19s ago", IsAuthority: false, "0.4.2")
        ];

        _sandboxCosts = new SeededSandboxCostBreakdown(
            ComputeUsd: 8.60m,
            DiskUsd: 9.60m,
            SnapshotUsd: 3.20m,
            DiskAndSnapshotRatePerGbMonth: 0.08m,
            TotalDiskGb: 160,
            MonthlyBudgetUsd: 60.00m);

        _recoverabilityTiles =
        [
            new("journal-ack", "Last durable journal ack", "0 B lag", "All active & sleeping sandboxes flushed cleanly (homelab archive rev 482).", TileHealth.Healthy, UpdatedAt: _baseTime.AddSeconds(-15)),
            new("checkpoint-gaps", "Unreplicated & checkpoint gaps", "0 gaps", "No oversized blobs or missing refs across active worktrees.", TileHealth.Healthy, UpdatedAt: _baseTime.AddMinutes(-1)),
            new("deletion-eligibility", "Deletion eligibility", "1 blocked", "sbx-us-01 blocked: 6 active threads hold open worktree leases.", TileHealth.Info, UpdatedAt: _baseTime.AddMinutes(-2)),
            new("uncertain-effects", "Uncertain external effects", "1 unknown", "gh-check-run:pr-142:r3 timed out awaiting HTTP 200; verify before retry.", TileHealth.Warning, ActionLabel: "Reconcile", ActionEndpoint: "/cmd/recoverability/reconcile", UpdatedAt: _baseTime.AddMinutes(-4)),
            new("mesh-sync-age", "Mesh sync age", "19 s max", "homelab 4s · mario-laptop 19s · all cursors past retention watermark.", TileHealth.Healthy, UpdatedAt: _baseTime.AddSeconds(-19)),
            new("authority", "Authority", "Mode A · T14", "Anchor homelab reachable; 0 pending_authority commands queued.", TileHealth.Healthy, UpdatedAt: _baseTime.AddSeconds(-4)),
            new("backups-drills", "Backups & drills", "3d ago", "Last verified empty-node restore passed (42/42 digests matched).", TileHealth.Healthy, UpdatedAt: _baseTime.AddDays(-3)),
            new("provider-image-compat", "Provider & image compat", "7/7 pass", "All 7 harness parity fixtures green on snapshot base-2026-12-15.", TileHealth.Healthy, UpdatedAt: _baseTime.AddHours(-6)),
            new("agent37-native-backups", "Agent 37 native backups", "7 + 1", "7 nightly + 1 manual provider snapshot available (included free).", TileHealth.Info, UpdatedAt: _baseTime.AddHours(-4))
        ];

        _findings =
        [
            new(SeededIds.FindingOpen, "src/Noe.Web/Projections/TopicConnectionManager.cs", 142, FindingSeverity.Medium, FindingTriage.Open, "Check flush timeout cancellation path", "Ensure callers observing TopicsChangedToken handle immediate cancellation when focus flips twice within one tick.", "gpt-6.3-astra", _baseTime.AddMinutes(-7)),
            new(SeededIds.FindingResolved, "src/Noe.Web/Projections/TopicConnectionManager.cs", 88, FindingSeverity.Low, FindingTriage.Resolved, "Guard empty connectionId on cursor lookup", "TryGetCursor now returns false immediately for null or whitespace IDs before hitting the concurrent dictionary.", "gpt-6.3-astra", _baseTime.AddMinutes(-11))
        ];

        _diffFiles =
        [
            new(
                "src/Noe.Web/Projections/TopicConnectionManager.cs",
                Additions: 4,
                Deletions: 1,
                Hunks:
                [
                    new(
                        "@@ -134,4 +134,7 @@ public sealed class TopicConnectionManager : ITopicConnectionManager",
                        [
                            new(' ', 134, 134, "public bool UpdateFocus(string connectionId, ProjectId? projectId, ThreadId? threadId, TopicSet topics)"),
                            new(' ', 135, 135, "{"),
                            new('-', 136, null, "    return _active.TryGetValue(connectionId, out var entry) && entry.Update(topics);"),
                            new('+', null, 136, "    ArgumentNullException.ThrowIfNull(topics);"),
                            new('+', null, 137, "    if (!_active.TryGetValue(connectionId, out var entry))"),
                            new('+', null, 138, "        return false;"),
                            new('+', null, 139, "    return entry.UpdateFocus(projectId, threadId, topics, _timeProvider.GetUtcNow());"),
                            new(' ', 137, 140, "}")
                        ])
                ],
                Findings: _findings)
        ];

        _driveDocs =
        [
            new("BOT.md", "Project Bot Charter", Version: 7, Sha256Digest.Compute("bot-md-v7"), "mario", HasConflictCopy: false, _baseTime.AddDays(-1), "Coordinates project tasks. Requests approval for protected paths and design decisions."),
            new("TEAM.md", "Team Conventions", Version: 12, Sha256Digest.Compute("team-md-v12"), "reviewer", HasConflictCopy: false, _baseTime.AddHours(-5), "Blazor Interactive Server + SignalR. OLED #000 default. TreatWarningsAsErrors=true. Zero Node build steps."),
            new("NOTES.md", "Working Notes", Version: 4, Sha256Digest.Compute("notes-md-v4"), "mario", HasConflictCopy: false, _baseTime.AddMinutes(-22), "Verify 10-minute cursor retention with FakeTimeProvider and test duplicate cid cancellation under concurrency."),
            new("DIGEST.md", "Daily Engineering Digest", Version: 19, Sha256Digest.Compute("digest-md-v19"), "noe", HasConflictCopy: false, _baseTime.AddHours(-3), "Merged 6 PRs yesterday ($1.84 LLM spend, 81.4% prompt cache hit). All 7 harness parity suites green.")
        ];

        _pullRequests =
        [
            new(141, "feat(web): base token sheet and sprite icons", "noe/sse-replay/1", "main", 1, 3, VerificationState.Verified, 0, true, "Ready to merge", "https://github.com/MarioGK/Noe/pull/141"),
            new(142, "feat(web): TopicConnectionManager & projection fixtures", "noe/sse-replay/2", "noe/sse-replay/1", 2, 3, VerificationState.Verified, 1, true, "Waiting on #141", "https://github.com/MarioGK/Noe/pull/142"),
            new(143, "feat(web): SSE replay endpoint integration tests", "noe/sse-replay/3", "noe/sse-replay/2", 3, 3, VerificationState.Pending, 0, false, "Checks running", "https://github.com/MarioGK/Noe/pull/143")
        ];

        _libraryPages =
        [
            new("pg-sse-spec", "Multiplexed SSE & Replay Contract", "noe", _baseTime.AddHours(-4), "Single stream per tab, 15s keepalive + _hb signal, full view refresh fallback."),
            new("pg-recoverability", "Restore Drill Runbook", "reviewer", _baseTime.AddDays(-2), "Step-by-step verification for Mode A backup restore into a quarantined incarnation.")
        ];

        _terminal = new SeededTerminalSession(
            "pty-noe-01",
            SeededIds.SandboxUs01,
            "sbx-us-01",
            "/bin/bash",
            "/workspace/Noe",
            ReadOnly: false,
            LeaseHolder: "usr-mario");

        _previews =
        [
            new("prv-web-142", "Noe.Web PR #142", "https://noe-pr-142.mesh.internal", "Healthy", headSha.Value[..7]),
            new("prv-docs", "Design Token Matrix", "https://tokens.mesh.internal", "Healthy", baseSha.Value[..7])
        ];

        _subagents =
        [
            new("agt-01", "TopicConnectionManager", NoeSpecialistRole.Coding, "DeepSeek-V4.1-Flash-1214", ThreadStatus.Idle, 18_240, 0.008m, "Completed cursor retention & cancellation"),
            new("agt-02", "CursorRetentionPruner", NoeSpecialistRole.Coding, "DeepSeek-V4.1-Flash-1214", ThreadStatus.Working, 12_910, 0.006m, "Adding expiry boundary assertions"),
            new("agt-03", "PresenceDeduplicator", NoeSpecialistRole.Coding, "Meta Muse Ember 1.1", ThreadStatus.Working, 9_440, 0.004m, "Handling multi-tab typing precedence"),
            new("agt-04", "ReplayGapGuard", NoeSpecialistRole.Qa, "DeepSeek-V4.1-Flash-1214", ThreadStatus.Working, 14_320, 0.007m, "Running retention-floor test matrix")
        ];

        _threadLogsByScope = new Dictionary<(ProjectId ProjectId, ThreadId ThreadId), List<SeededThreadLogEntry>>
        {
            [(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot)] =
            [
                new(101, "user.message", "Human prompt submitted via Steer", _baseTime.AddMinutes(-14)),
                new(102, "swarm.spawn", "Spawned 18 flash subagents across coding & qa", _baseTime.AddMinutes(-13)),
                new(103, "check.pass", "dotnet build: 0 warnings, 0 errors", _baseTime.AddMinutes(-4)),
                new(104, "check.pass", "dotnet test: 247/247 passed", _baseTime.AddMinutes(-2)),
                new(105, "pow.verified", "Round 3 verified; merge-tree clean", _baseTime.AddMinutes(-1))
            ]
        };

        // Crew chips and subagent rows open these threads in the side pane (and at /p/noe/t/{id}).
        SeedCrewAndSubagentThreads(noeCrew, noePow, noePowDetail);

        var h1 = new HandlerId("hdl-default-pr-flow");
        var h1v = new HandlerVersionId("hv-default-pr-flow-4");
        var h2 = new HandlerId("hdl-check-failure-triage");
        var h2v = new HandlerVersionId("hv-check-failure-triage-2");
        var h3 = new HandlerId("hdl-merge-queue-restack");
        var h3v = new HandlerVersionId("hv-merge-queue-restack-1");

        _handlerSummaries =
        [
            new(h1, h1v, "default-pr-flow.ts", 4, EventHandlerSource.Repository, EventHandlerStatus.Active, TypeChecked: true, ConsecutiveFailures: 0, RunsLastHour: 14, _baseTime.AddMinutes(-2)),
            new(h2, h2v, "check-failure-triage.ts", 2, EventHandlerSource.Drive, EventHandlerStatus.Active, TypeChecked: true, ConsecutiveFailures: 0, RunsLastHour: 3, _baseTime.AddMinutes(-18)),
            new(h3, h3v, "merge-queue-restack.ts", 1, EventHandlerSource.Bot, EventHandlerStatus.ApprovalRequired, TypeChecked: true, ConsecutiveFailures: 1, RunsLastHour: 0, _baseTime.AddHours(-1))
        ];

        _handlerDetails =
        [
            new(h1, h1v, "default-pr-flow.ts", "Default PR Flow", 4, EventHandlerSource.Repository, EventHandlerStatus.Active, ["thread:spawn", "checks:read", "pow:submit", "needs_you:create"], [new("/action", "\"synchronize\"")], 14, 0, "Routes PR opens and pushes into VerificationRound evaluation and stacked restacks."),
            new(h2, h2v, "check-failure-triage.ts", "Check Failure Triage", 2, EventHandlerSource.Drive, EventHandlerStatus.Active, ["checks:read", "subagent:spawn"], [new("/conclusion", "\"failure\"")], 3, 0, "Classifies check failures into Work, Check, or Environment faults before retrying."),
            new(h3, h3v, "merge-queue-restack.ts", "Merge Queue Restack", 1, EventHandlerSource.Bot, EventHandlerStatus.ApprovalRequired, ["pr:retarget", "branch:update"], [new("/pull_request/merged", "true")], 0, 1, "Restacks dependent child branches after bottom PR squash merge.")
        ];

        _recentEvents =
        [
            new(new EventId("evt-gh-9041"), "pull_request.synchronize", "github", EventRouting.React, "PR #142 updated to c4d8e2f (2/3 stack)", _baseTime.AddMinutes(-2)),
            new(new EventId("evt-gh-9040"), "check_suite.completed", "github", EventRouting.Context, "CI matrix completed green (247 tests)", _baseTime.AddMinutes(-3)),
            new(new EventId("evt-sys-9039"), "sandbox.sleeping", "agent37", EventRouting.Ignore, "sbx-eu-vm-02 entered sleep after 12m idle", _baseTime.AddMinutes(-12)),
            new(new EventId("evt-gh-9038"), "pull_request_review.submitted", "github", EventRouting.React, "Approved review on PR #141 by @reviewer", _baseTime.AddMinutes(-26))
        ];

        _webhookDeliveries =
        [
            new(new WebhookId("wh-7801"), "github", "b3d4a210-91f2-4c77-a880", "pull_request", 202, true, 18_420, "PR #142 synchronize accepted to inbox_receipts", _baseTime.AddMinutes(-2)),
            new(new WebhookId("wh-7800"), "github", "91c7e412-03d8-4a11-b501", "check_suite", 202, true, 24_910, "CI suite completed event recorded", _baseTime.AddMinutes(-3)),
            new(new WebhookId("wh-7799"), "custom", "4f2a8819-7bc2-4d30-c912", "deploy.preview.ready", 202, true, 1_840, "Preview environment prv-web-142 healthy", _baseTime.AddMinutes(-9))
        ];

        var replayRunId = new HandlerRunId("hrn-dryrun-142-r3");
        _replayTrace = new SeededEventReplayTrace(
            replayRunId,
            "default-pr-flow.ts",
            HandlerVersion: 4,
            DeliveryId: "b3d4a210-91f2-4c77-a880",
            DryRun: true,
            Routing: EventRouting.React,
            CoalesceBucket: "pr:MarioGK/Noe:142",
            FilterTrace:
            [
                new("/action", "\"synchronize\"", Matched: true),
                new("/pull_request/draft", "false", Matched: true),
                new("/repository/private", "true", Matched: true)
            ],
            Calls:
            [
                new("eval-round", "pr-142", CallIdentity.Create(replayRunId, "eval-round", "pr-142"), Sha256Digest.Compute("val-eval-round-142"), "Valid (exact match)", "pow.evaluate", "Round 3 eligible, 0 critical findings"),
                new("upsert-check", "gh-check-142", CallIdentity.Create(replayRunId, "upsert-check", "gh-check-142"), Sha256Digest.Compute("val-upsert-check-142"), "Valid (dry-run stubbed)", "github.checkRun.upsert", "External effect skipped (effects.mode = dry_run)")
            ],
            Diagnostics:
            [
                "Transpiled and type-checked against @noe/events facade v2.",
                "All 4 requested capabilities granted by policy v14."
            ]);

        _secrets =
        [
            new(new SecretId("sec-gh-app-key"), "GITHUB_APP_PRIVATE_KEY", SecretScope.Global, new VaultKeyId("vk-2026-q4-01"), Version: 3, RotatedDaysAgo: 21, LastUsedBy: "github-app-auth"),
            new(new SecretId("sec-agent37-api"), "AGENT37_MANAGEMENT_TOKEN", SecretScope.Global, new VaultKeyId("vk-2026-q4-01"), Version: 2, RotatedDaysAgo: 44, LastUsedBy: "agent37-provider"),
            new(new SecretId("sec-deepseek-api"), "DEEPSEEK_FLASH_API_KEY", SecretScope.Provider, new VaultKeyId("vk-2026-q4-01"), Version: 5, RotatedDaysAgo: 12, LastUsedBy: "swarm-router"),
            new(new SecretId("sec-vapid-priv"), "WEB_PUSH_VAPID_PRIVATE", SecretScope.Global, new VaultKeyId("vk-2026-q4-01"), Version: 1, RotatedDaysAgo: 63, LastUsedBy: "pwa-push-dispatcher")
        ];

        _mcpServers =
        [
            new(new McpServerId("mcp-github"), "github-mcp", "stdio", ToolCount: 18, Enabled: true, new Dictionary<string, bool>(StringComparer.Ordinal) { ["Direct API"] = true, ["OpenCode v1"] = true, ["OpenCode v2"] = true, ["Codex"] = true, ["Claude Code"] = true, ["Antigravity"] = true, ["Pi"] = true }),
            new(new McpServerId("mcp-sqlite-ro"), "sqlite-readonly", "stdio", ToolCount: 6, Enabled: true, new Dictionary<string, bool>(StringComparer.Ordinal) { ["Direct API"] = true, ["OpenCode v1"] = true, ["OpenCode v2"] = true, ["Codex"] = true, ["Claude Code"] = true, ["Antigravity"] = true, ["Pi"] = false }),
            new(new McpServerId("mcp-netbird-diag"), "netbird-mesh-diag", "http", ToolCount: 9, Enabled: true, new Dictionary<string, bool>(StringComparer.Ordinal) { ["Direct API"] = true, ["OpenCode v1"] = false, ["OpenCode v2"] = true, ["Codex"] = true, ["Claude Code"] = true, ["Antigravity"] = true, ["Pi"] = true })
        ];

        _skills =
        [
            new(new SkillId("skl-dotnet-test"), "dotnet-build-verify", "workspace/skills", Sha256Digest.Compute("skill-dotnet-verify").Value[..12], "1.3.0", ["shell:dotnet", "fs:read"], BuiltInOverride: false),
            new(new SkillId("skl-stacked-pr"), "stacked-pr-restack", "builtin", Sha256Digest.Compute("skill-stacked-pr").Value[..12], "2.0.1", ["git:write", "github:pr"], BuiltInOverride: false),
            new(new SkillId("skl-oled-audit"), "oled-contrast-audit", "workspace/skills", Sha256Digest.Compute("skill-oled-audit").Value[..12], "1.0.4", ["fs:read"], BuiltInOverride: false)
        ];

        _invites =
        [
            new("inv-902", "dev-peer-04@mesh.internal", WorkspaceRole.Collaborator, "mario", _baseTime.AddDays(5))
        ];

        _shareLinks =
        [
            new(SeededIds.DemoShareSnapshot, "PR #142 SSE Replay Walkthrough", SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "hmac-9f41c8", $"/s/{SeededIds.DemoShareSnapshot.Value}", "mario", _baseTime.AddHours(-2), _baseTime.AddDays(7), Revoked: false)
        ];

        _policyRules =
        [
            "Protected paths require owner or delegated approval before auto-merge.",
            "Public repositories run exclusively in the 'public' sandbox trust group.",
            "Unfreezing AutoMergeFrozen requires current authority term and newer policy version.",
            "Sandboxes receive short-lived scoped execution grants only; never vault master keys."
        ];

        decimal[] dailyCosts = [1.42m, 1.88m, 1.15m, 2.04m, 2.61m, 1.93m, 1.54m, 1.72m, 2.18m, 2.45m, 1.66m, 1.84m, 2.09m, 1.97m];
        decimal[] dailyCache = [71.2m, 74.5m, 76.0m, 78.4m, 79.1m, 80.2m, 77.8m, 81.0m, 82.4m, 80.9m, 83.1m, 81.4m, 84.2m, 83.6m];
        decimal[] dailyTokens = [420m, 510m, 340m, 610m, 790m, 560m, 480m, 530m, 640m, 710m, 495m, 550m, 630m, 590m];

        _costSeries = [];
        _cacheHitSeries = [];
        _tokenSeries = [];
        for (var i = 0; i < dailyCosts.Length; i++)
        {
            var label = _baseTime.AddDays(-(dailyCosts.Length - 1 - i)).ToString("MM-dd", System.Globalization.CultureInfo.InvariantCulture);
            _costSeries.Add(new(label, dailyCosts[i]));
            _cacheHitSeries.Add(new(label, dailyCache[i]));
            _tokenSeries.Add(new(label, dailyTokens[i]));
        }

        _modelBreakdown =
        [
            new("DeepSeek-V4.1-Flash-1214", 4_120_000, 3_460_800, 812_000, 84.0, 2.86m),
            new("Meta Muse Ember 1.1", 2_380_000, 1_904_000, 490_000, 80.0, 1.44m),
            new("claude-opus-5-5", 1_140_000, 889_200, 265_000, 78.0, 13.90m),
            new("gpt-6.3-astra", 690_000, 517_500, 148_000, 75.0, 8.28m)
        ];

        _auditEntries =
        [
            new("aud-501", SeededIds.Workspace, SeededIds.UserMario, "merge-executor", "pow.verify", "pr:MarioGK/Noe#142", "Verified", new AuthorityTerm(14), _baseTime.AddMinutes(-1)),
            new("aud-502", SeededIds.Workspace, SeededIds.UserElena, null, "needs_you.claim", "req-noe-protected-path", "Claimed", new AuthorityTerm(14), _baseTime.AddMinutes(-16)),
            new("aud-503", SeededIds.Workspace, SeededIds.UserMario, null, "sandbox.sleep", "sbx-eu-vm-02", "Sleeping", new AuthorityTerm(14), _baseTime.AddMinutes(-12)),
            new("aud-504", SeededIds.Workspace, SeededIds.UserMario, null, "share.create", SeededIds.DemoShareSnapshot.Value, "Issued", new AuthorityTerm(14), _baseTime.AddHours(-2)),
            new("aud-505", SeededIds.Workspace, SeededIds.UserMario, "policy-engine", "policy.activate", "policy:v14", "Activated", new AuthorityTerm(14), _baseTime.AddHours(-5)),
            new("aud-506", SeededIds.Workspace, SeededIds.UserMario, null, "secret.rotate", "DEEPSEEK_FLASH_API_KEY", "Rotated", new AuthorityTerm(13), _baseTime.AddDays(-12))
        ];

        _paletteItems =
        [
            new("prj-noe", "Open Project: Noe", "Projects", "g p", "/p/noe", Icon: "bot"),
            new("prj-terrascale-core", "Open Project: TerraScale Core", "Projects", null, "/p/terrascale-core", Icon: "bot"),
            new("prj-edge-proxy", "Open Project: Edge Proxy", "Projects", null, "/p/edge-proxy", Icon: "bot"),
            new("thr-noe-bot", "Thread: Noe · Bot", "Threads", "g t", "/p/noe/t/thr-noe-bot", Icon: "bot"),
            new("thr-noe-settled-01", "Thread: SQLite WAL group-commit tuning", "Threads", null, "/p/noe/t/thr-noe-settled-01", Icon: "check-circle"),
            new("view-needs-you", "Needs you triage queue", "Views", "g n", "/needs-you", Icon: "bell"),
            new("view-sandboxes", "Sandboxes & Mesh", "Views", null, "/sandboxes", Icon: "server"),
            new("view-recoverability", "Recoverability Dashboard", "Views", null, "/sandboxes#recoverability", Icon: "shield"),
            new("view-events", "Events & Webhooks Debugger", "Views", null, "/events", Icon: "zap"),
            new("view-analytics", "Cost & Token Analytics", "Views", null, "/analytics", Icon: "activity"),
            new("view-settings", "Settings, Vault, MCP & Skills", "Views", null, "/settings", Icon: "settings"),
            new("act-reconcile", "Reconcile uncertain external effects", "Actions", null, "/sandboxes#recoverability", "/cmd/recoverability/reconcile", "refresh-cw"),

            new("act-share-thread", "Create read-only share snapshot", "Actions", null, "/settings#shares", "/cmd/share/create", "share-2")
        ];

        _shareSnapshots = new Dictionary<ShareSnapshotId, ShareSnapshotProjection>
        {
            [SeededIds.DemoShareSnapshot] = new(
                SeededIds.DemoShareSnapshot,
                SeededIds.Workspace,
                SeededIds.ProjectNoe,
                SeededIds.ThreadNoeBot,
                "PR #142 · Multiplexed SSE Replay Walkthrough",
                [.. noeBlocks.Where(static b => !b.IsAside)],
                _baseTime.AddHours(-2),
                _baseTime.AddDays(7),
                Revoked: false)
        };
        _shareSnapshotOrder = new Queue<ShareSnapshotId>([SeededIds.DemoShareSnapshot]);
    }

    public long CurrentRevision
    {
        get
        {
            lock (_gate)
            {
                return _revision;
            }
        }
    }

    public ValueTask<ShellProjection> GetShellAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var sidebar = BuildSidebarUnsafe();
            var shell = new ShellProjection(
                workspaceId,
                "karaziaki-lab",
                _revision,
                sidebar,
                sidebar.NeedsYou.Count(static n => n.State is NeedsYouState.Open or NeedsYouState.Claimed),
                AuthorityHealthy: true,
                AuthorityMode.AnchorAuthoritative,
                [.. _presence]);
            return ValueTask.FromResult(shell);
        }
    }

    public ValueTask<SidebarProjection> GetSidebarAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(BuildSidebarUnsafe());
        }
    }

    public ValueTask<ChatPageProjection?> GetChatPageAsync(
        ProjectId projectId,
        ThreadId threadId,
        long? beforeSeq = null,
        int limit = 100,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread) || thread.ProjectId != projectId)
            {
                return ValueTask.FromResult<ChatPageProjection?>(null);
            }

            // Slice directly before copying so paging stays O(limit) with no intermediate full-history copy.
            int endExclusive = thread.Blocks.Count;
            if (beforeSeq is { } cutoff)
            {
                while (endExclusive > 0 && thread.Blocks[endExclusive - 1].Seq >= cutoff)
                    endExclusive--;
            }

            int effectiveLimit = limit > 0 ? limit : endExclusive;
            int start = Math.Max(0, endExclusive - effectiveLimit);
            int count = endExclusive - start;
            var filtered = new List<MessageBlockProjection>(count);
            for (int i = start; i < endExclusive; i++)
                filtered.Add(thread.Blocks[i]);

            var lastSeq = thread.Blocks.Count > 0 ? thread.Blocks[^1].Seq : 0;
            var sidePane = new SidePaneProjection(
                "diffs",
                thread.Title,
                thread.LatestPow,
                [.. _diffFiles.Select(static f => f.Path)],
                [.. thread.Crew],
                _revision);

            var projection = new ChatPageProjection(
                thread.ProjectId,
                thread.ProjectSlug,
                thread.ThreadId,
                thread.Title,
                thread.Kind,
                thread.Status,
                thread.Visibility,
                thread.OwnerEpoch,
                filtered,
                [.. thread.Crew],
                [.. thread.Swarms],
                thread.LatestPow,
                sidePane,
                lastSeq,
                _revision,
                thread.HasMoreHistory || start > 0);

            return ValueTask.FromResult<ChatPageProjection?>(projection);
        }
    }

    public ValueTask<SandboxesPageProjection> GetSandboxesPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var totalSpend = _sandboxCosts.ComputeUsd + _sandboxCosts.DiskUsd + _sandboxCosts.SnapshotUsd;
            var active = _sandboxes.Count(static s => s.State == SandboxState.Running);
            var sleeping = _sandboxes.Count(static s => s.State == SandboxState.Sleeping);
            return ValueTask.FromResult(new SandboxesPageProjection(
                [.. _sandboxes],
                totalSpend,
                _sandboxCosts.MonthlyBudgetUsd,
                active,
                sleeping,
                _revision));
        }
    }

    public ValueTask<IReadOnlyList<RecoverabilityTileProjection>> GetRecoverabilityTilesAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult<IReadOnlyList<RecoverabilityTileProjection>>([.. _recoverabilityTiles]);
        }
    }

    public ValueTask<EventsPageProjection> GetEventsPageAsync(WorkspaceId workspaceId, ProjectId? projectId = null, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(new EventsPageProjection(
                projectId,
                [.. _handlerSummaries],
                [.. _recentEvents],
                DeadLetterCount: 0,
                AutoDisabledCount: 0,
                _revision));
        }
    }

    public ValueTask<SettingsPageProjection> GetSettingsPageAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(new SettingsPageProjection(
                workspaceId,
                "karaziaki-lab",
                AuthorityMode.AnchorAuthoritative,
                AutoMergeEnabled: true,
                AutoMergeFrozen: false,
                [.. _defaultProtectedPaths],
                _defaultTheme,
                _meshPeers.Count,
                ConfiguredProviderCount: 4,
                _skills.Count,
                _mcpServers.Count,
                _revision));
        }
    }

    public ValueTask<AnalyticsPageProjection> GetAnalyticsPageAsync(
        WorkspaceId workspaceId,
        DateTimeOffset windowStart,
        DateTimeOffset windowEnd,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var totalInput = _modelBreakdown.Sum(static m => m.InputTokens);
            var totalOutput = _modelBreakdown.Sum(static m => m.OutputTokens);
            var totalCost = _modelBreakdown.Sum(static m => m.EstimatedCostUsd);
            return ValueTask.FromResult(new AnalyticsPageProjection(
                windowStart,
                windowEnd,
                TotalRuns: 148,
                MergedPrCount: 24,
                AutoMergedPrCount: 19,
                TotalInputTokens: totalInput,
                TotalOutputTokens: totalOutput,
                TotalEstimatedCostUsd: totalCost,
                MedianVerifyToMergeMinutes: 4.6,
                [.. _costSeries],
                _revision));
        }
    }

    public ValueTask<IReadOnlyList<AuditEntryProjection>> GetAuditEntriesAsync(WorkspaceId workspaceId, int limit = 100, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var items = _auditEntries
                .OrderByDescending(static e => e.OccurredAt)
                .Take(Math.Max(1, limit))
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<AuditEntryProjection>>(items);
        }
    }

    public ValueTask<ShareSnapshotProjection?> GetShareSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            return ValueTask.FromResult(_shareSnapshots.TryGetValue(snapshotId, out var snap) ? snap : null);
        }
    }

    public ValueTask<IReadOnlyList<CommandPaletteItem>> SearchCommandPaletteAsync(
        WorkspaceId workspaceId,
        string query,
        int limit = 20,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var trimmed = query?.Trim() ?? string.Empty;
            var matches = string.IsNullOrEmpty(trimmed)
                ? _paletteItems
                : _paletteItems.Where(item =>
                    item.Label.Contains(trimmed, StringComparison.OrdinalIgnoreCase) ||
                    item.Category.Contains(trimmed, StringComparison.OrdinalIgnoreCase) ||
                    item.Href.Contains(trimmed, StringComparison.OrdinalIgnoreCase));

            return ValueTask.FromResult<IReadOnlyList<CommandPaletteItem>>(matches.Take(Math.Max(1, limit)).ToArray());
        }
    }

    public ValueTask<IReadOnlyList<PresenceMember>> GetPresenceAsync(
        WorkspaceId workspaceId,
        ProjectId? projectId = null,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var result = projectId is { } filter
                ? _presence.Where(p => p.ProjectId == filter).ToArray()
                : _presence.ToArray();
            return ValueTask.FromResult<IReadOnlyList<PresenceMember>>(result);
        }
    }

    // ---- Rich supplementary getters for U02–U15 screens ----

    public OnboardingReadiness GetOnboardingReadiness() => new(
        NetBird: true, Vault: true, Agent37: true, GitHub: true, Sqlite: true, GoldenImage: true);

    public SeededChatEnrichment? GetChatEnrichment(ThreadId threadId)
    {
        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread))
            {
                return null;
            }

            var needsYou = _needsYou.Values
                .Select(static e => e.Summary)
                .Where(n => n.ThreadId == threadId)
                .OrderByDescending(static n => n.Urgent)
                .ThenBy(static n => n.CreatedAt)
                .ToArray();

            return new SeededChatEnrichment(
                thread.ThreadId,
                thread.AccentHex,
                thread.StackLabel,
                thread.StackIndex,
                thread.StackTotal,
                thread.TypingLabel,
                thread.Wake,
                new Dictionary<string, SeededMessageMeta>(thread.MessageMeta, StringComparer.Ordinal),
                new Dictionary<string, SeededSwarmDetail>(thread.SwarmDetails, StringComparer.Ordinal),
                thread.PowDetail,
                needsYou);
        }
    }

    public SeededNeedsYouMeta? GetNeedsYouMeta(RequestId requestId)
    {
        lock (_gate)
        {
            return _needsYou.TryGetValue(requestId, out var entry) ? entry.Meta : null;
        }
    }

    public IReadOnlyList<SeededThreadNavProjection> GetThreadNavItems(ProjectId? projectId = null)
    {
        lock (_gate)
        {
            return projectId is { } pid
                ? _threadNav.Where(t => t.ProjectId == pid).ToArray()
                : _threadNav.ToArray();
        }
    }

    internal IReadOnlyList<ProjectThreadTreeNode> DemoWorkers(ProjectBotSummary project)
    {
        if (project.ProjectId != SeededIds.ProjectNoe || project.BotThreadId != SeededIds.ThreadNoeBot)
            return [];
        lock (_gate)
            return _subagents.Select(sub => new ProjectThreadTreeNode(
                new ThreadId(sub.SubagentId), project.BotThreadId, sub.Label, ThreadKind.Subagent, sub.Status,
                Depth: 1, WorkItemId: null, LiveStatusLine: sub.CurrentTask, TargetRepoAliases: [],
                MessageCount: 0, project.UpdatedAt, Children: [])).ToArray();
    }

    public SeededSidePaneDetail GetSidePaneDetail(ThreadId threadId)
    {
        lock (_gate)
        {
            SeededThreadLogEntry[] logs = [];
            if (_threads.TryGetValue(threadId, out var thread)
                && _threadLogsByScope.TryGetValue((thread.ProjectId, threadId), out var scopedLogs))
            {
                logs = scopedLogs
                    .Where(static entry => !string.Equals(entry.Kind, "chat.aside", StringComparison.OrdinalIgnoreCase))
                    .ToArray();
            }

            return new SeededSidePaneDetail(
                threadId,
                logs,
                [.. _subagents],
                [.. _diffFiles.Select(f => f with { Findings = [.. f.Findings] })],
                _terminal,
                [.. _driveDocs],
                [.. _libraryPages],
                [.. _pullRequests],
                [.. _previews]);
        }
    }

    /// <summary>Returns side-pane detail strictly scoped to <c>(projectId, threadId)</c>, excluding aside excerpts.</summary>
    public SeededSidePaneDetail GetSidePaneDetail(ProjectId projectId, ThreadId threadId)
    {
        lock (_gate)
        {
            SeededThreadLogEntry[] logs = [];
            if (_threads.TryGetValue(threadId, out var thread)
                && thread.ProjectId == projectId
                && _threadLogsByScope.TryGetValue((projectId, threadId), out var scopedLogs))
            {
                logs = scopedLogs
                    .Where(static entry => !string.Equals(entry.Kind, "chat.aside", StringComparison.OrdinalIgnoreCase))
                    .ToArray();
            }

            return new SeededSidePaneDetail(
                threadId,
                logs,
                [.. _subagents],
                [.. _diffFiles.Select(f => f with { Findings = [.. f.Findings] })],
                _terminal,
                [.. _driveDocs],
                [.. _libraryPages],
                [.. _pullRequests],
                [.. _previews]);
        }
    }

    /// <summary>Returns a thread's transcript strictly scoped to <c>(projectId, threadId)</c> with viewer-aware aside filtering.</summary>
    public IReadOnlyList<MessageBlockProjection> GetThreadTranscript(
        ProjectId projectId,
        ThreadId threadId,
        UserId? viewerId = null,
        bool includeAsides = false,
        int limit = MaxMessagesPerThread)
    {
        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread) || thread.ProjectId != projectId)
                return [];

            var member = includeAsides && viewerId is { } uid
                ? _members.FirstOrDefault(m => m.UserId == uid)
                : null;

            int max = Math.Clamp(limit, 1, MaxMessagesPerThread);
            var matched = new List<MessageBlockProjection>(Math.Min(max, thread.Blocks.Count));
            for (int i = thread.Blocks.Count - 1; i >= 0 && matched.Count < max; i--)
            {
                MessageBlockProjection block = thread.Blocks[i];
                if (block.IsAside && (member is null || !CanViewAside(member.Role, member.DisplayName, block.AuthorLabel)))
                    continue;

                matched.Add(block);
            }

            matched.Reverse();
            return matched;
        }
    }

    internal static bool CanViewAside(WorkspaceRole role, string? viewerLabel, string? authorLabel) =>
        !string.IsNullOrWhiteSpace(viewerLabel)
        && (role == WorkspaceRole.Owner
            || (role == WorkspaceRole.Collaborator && string.Equals(viewerLabel, authorLabel, StringComparison.OrdinalIgnoreCase)));

    public IReadOnlyList<SeededMeshPeer> GetMeshPeers()
    {
        lock (_gate)
        {
            return [.. _meshPeers];
        }
    }

    public SeededSandboxCostBreakdown GetSandboxCostBreakdown()
    {
        lock (_gate)
        {
            return _sandboxCosts;
        }
    }

    public IReadOnlyList<SeededWebhookDelivery> GetWebhookDeliveries()
    {
        lock (_gate)
        {
            return [.. _webhookDeliveries];
        }
    }

    public IReadOnlyList<SeededEventHandlerDetail> GetEventHandlerDetails()
    {
        lock (_gate)
        {
            return [.. _handlerDetails];
        }
    }

    public SeededEventReplayTrace GetEventReplayTrace()
    {
        lock (_gate)
        {
            return _replayTrace;
        }
    }

    public SeededWorkspaceDetail GetWorkspaceDetail()
    {
        lock (_gate)
        {
            return new SeededWorkspaceDetail(
                [.. _secrets],
                [.. _mcpServers],
                [.. _skills],
                [.. _members],
                [.. _invites],
                [.. _shareLinks],
                [.. _policyRules]);
        }
    }

    public SeededAnalyticsDetail GetAnalyticsDetail()
    {
        lock (_gate)
        {
            return new SeededAnalyticsDetail(
                [.. _modelBreakdown],
                [.. _cacheHitSeries],
                [.. _tokenSeries],
                CostPerMergedPrUsd: 1.10m,
                SwaPrimingSavingsPercent: 34.2);
        }
    }

    // ---- Thread-safe demo mutators ----

    public MessageBlockProjection AppendMessage(
        ProjectId projectId,
        ThreadId threadId,
        string authorRole,
        string authorLabel,
        string contentMarkdown,
        bool isAside = false,
        string? runAs = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(authorRole);
        ArgumentException.ThrowIfNullOrWhiteSpace(authorLabel);
        ArgumentException.ThrowIfNullOrWhiteSpace(contentMarkdown);

        lock (_gate)
        {
            if (!_threads.TryGetValue(threadId, out var thread) || thread.ProjectId != projectId)
            {
                throw new KeyNotFoundException($"Thread '{threadId.Value}' not found in project '{projectId.Value}'.");
            }

            var rev = ++_revision;
            var seq = _nextSeq++;
            var blockId = $"blk-{threadId.Value}-{seq}";
            var block = new MessageBlockProjection(
                blockId,
                seq,
                authorRole,
                authorLabel,
                contentMarkdown,
                null,
                IsStreaming: false,
                IsAside: isAside,
                IsImmutable: true,
                _timeProvider.GetUtcNow(),
                rev);

            thread.Blocks.Add(block);
            thread.MessageMeta[blockId] = new SeededMessageMeta(
                blockId,
                RunAs: runAs,
                DeliveryState: isAside ? "Aside" : "Sent",
                AuthorInitials: NoeDisplayHelpers.GetInitials(authorLabel));

            if (thread.Blocks.Count > MaxMessagesPerThread)
            {
                int overflow = thread.Blocks.Count - MaxMessagesPerThread;
                for (int i = 0; i < overflow; i++)
                    thread.MessageMeta.Remove(thread.Blocks[i].BlockId);

                thread.Blocks.RemoveRange(0, overflow);
                if (!thread.HasMoreHistory)
                    _threads[threadId] = thread with { HasMoreHistory = true };
            }

            // Never leak private/aside messages into thread execution logs; scope logs strictly to (projectId, threadId).
            if (!isAside)
            {
                var scopeKey = (projectId, threadId);
                if (!_threadLogsByScope.TryGetValue(scopeKey, out var scopedLogs))
                {
                    scopedLogs = [];
                    _threadLogsByScope[scopeKey] = scopedLogs;
                }

                scopedLogs.Add(new SeededThreadLogEntry(seq, "chat.message", $"{authorLabel}: {Truncate(contentMarkdown, 48)}", block.CreatedAt));
                if (scopedLogs.Count > MaxLogsPerThread)
                    scopedLogs.RemoveRange(0, scopedLogs.Count - MaxLogsPerThread);
            }

            return block;
        }
    }

    public bool TryClaimNeedsYou(
        RequestId requestId,
        UserId claimant,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State == NeedsYouState.Claimed && entry.Summary.ClaimedByUserId != claimant)
            {
                error = $"Request already claimed by '{entry.Meta.ClaimantLabel ?? entry.Summary.ClaimedByUserId?.Value}'.";
                updated = entry.Summary;
                return false;
            }

            if (entry.Summary.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
            {
                error = $"Request is already {entry.Summary.State}.";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var member = _members.FirstOrDefault(m => m.UserId == claimant);
            var label = member?.DisplayName ?? claimant.Value;
            var initials = NoeDisplayHelpers.GetInitials(label);

            var summary = entry.Summary with
            {
                State = NeedsYouState.Claimed,
                ClaimedByUserId = claimant,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(
                summary,
                entry.Meta with { ClaimantLabel = label, ClaimantInitials = initials });

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, claimant, null, "needs_you.claim", requestId.Value, "Claimed", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    public bool TryReleaseNeedsYou(
        RequestId requestId,
        UserId actor,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State != NeedsYouState.Claimed)
            {
                error = $"Request is not claimed (current state: {entry.Summary.State}).";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var summary = entry.Summary with
            {
                State = NeedsYouState.Open,
                ClaimedByUserId = null,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(
                summary,
                entry.Meta with { ClaimantLabel = null, ClaimantInitials = null });

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "needs_you.release", requestId.Value, "Open", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    public bool TryAnswerNeedsYou(
        RequestId requestId,
        UserId actor,
        string answerText,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State == NeedsYouState.Claimed && entry.Summary.ClaimedByUserId != actor)
            {
                error = $"Request is claimed by '{entry.Meta.ClaimantLabel ?? entry.Summary.ClaimedByUserId?.Value}'.";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var summary = entry.Summary with
            {
                State = NeedsYouState.Answered,
                ClaimedByUserId = actor,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(
                summary,
                entry.Meta with { AnswerText = answerText });

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "needs_you.answer", requestId.Value, "Answered", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    /// <summary>Dismisses a needs-you request, recording <see cref="NeedsYouState.Dismissed"/> instead of answer text.</summary>
    public bool DismissNeedsYou(
        RequestId requestId,
        UserId actor,
        out NeedsYouSummary? updated,
        out string? error)
    {
        lock (_gate)
        {
            updated = null;
            error = null;
            if (!_needsYou.TryGetValue(requestId, out var entry))
            {
                error = $"Needs-you request '{requestId.Value}' was not found.";
                return false;
            }

            if (entry.Summary.State == NeedsYouState.Claimed && entry.Summary.ClaimedByUserId != actor)
            {
                error = $"Request is claimed by '{entry.Meta.ClaimantLabel ?? entry.Summary.ClaimedByUserId?.Value}'.";
                updated = entry.Summary;
                return false;
            }

            if (entry.Summary.State is NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired)
            {
                error = $"Request is already {entry.Summary.State}.";
                updated = entry.Summary;
                return false;
            }

            var rev = ++_revision;
            var summary = entry.Summary with
            {
                State = NeedsYouState.Dismissed,
                ClaimedByUserId = actor,
                Revision = rev
            };

            _needsYou[requestId] = new NeedsYouStateEntry(summary, entry.Meta);

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "needs_you.dismiss", requestId.Value, "Dismissed", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = summary;
            return true;
        }
    }

    public bool TryTriageFinding(
        FindingId findingId,
        FindingTriage triage,
        UserId actor,
        out SeededReviewFinding? updated)
    {
        lock (_gate)
        {
            updated = null;
            var index = _findings.FindIndex(f => f.FindingId == findingId);
            if (index < 0)
            {
                return false;
            }

            var rev = ++_revision;
            var next = _findings[index] with
            {
                Triage = triage,
                UpdatedAt = _timeProvider.GetUtcNow()
            };
            _findings[index] = next;

            for (var i = 0; i < _diffFiles.Count; i++)
            {
                var file = _diffFiles[i];
                var updatedFindings = file.Findings
                    .Select(f => f.FindingId == findingId ? next : f)
                    .ToArray();
                _diffFiles[i] = file with { Findings = updatedFindings };
            }

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, actor, null, "finding.triage", findingId.Value, triage.ToString(), new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = next;
            return true;
        }
    }

    public bool TryToggleSandboxSleep(SandboxId sandboxId, out SandboxSummaryProjection? updated)
    {
        lock (_gate)
        {
            updated = null;
            var index = _sandboxes.FindIndex(s => s.SandboxId == sandboxId);
            if (index < 0)
            {
                return false;
            }

            var nextState = _sandboxes[index].State == SandboxState.Running ? SandboxState.Sleeping : SandboxState.Running;
            return SetSandboxStateUnsafe(index, nextState, out updated);
        }
    }

    /// <summary>Sets a sandbox explicitly to <paramref name="targetState"/> (idempotent and lock-protected).</summary>
    public bool SetSandboxState(SandboxId sandboxId, SandboxState targetState) =>
        SetSandboxState(sandboxId, targetState, out _);

    /// <summary>Sets a sandbox explicitly to <paramref name="targetState"/> (idempotent and lock-protected).</summary>
    public bool SetSandboxState(SandboxId sandboxId, SandboxState targetState, out SandboxSummaryProjection? updated)
    {
        lock (_gate)
        {
            updated = null;
            var index = _sandboxes.FindIndex(s => s.SandboxId == sandboxId);
            if (index < 0)
            {
                return false;
            }

            return SetSandboxStateUnsafe(index, targetState, out updated);
        }
    }

    private bool SetSandboxStateUnsafe(int index, SandboxState targetState, out SandboxSummaryProjection updated)
    {
        var current = _sandboxes[index];
        if (current.State == targetState)
        {
            updated = current;
            return true;
        }

        var rev = ++_revision;
        var now = _timeProvider.GetUtcNow();
        var next = current with
        {
            State = targetState,
            Readiness = targetState == SandboxState.Running ? GuestReadinessStage.ExecutionReady : GuestReadinessStage.StateSynchronized,
            SleepScheduledAt = targetState == SandboxState.Sleeping ? now : null,
            UpdatedAt = now
        };
        _sandboxes[index] = next;

        AppendAuditUnsafe(new AuditEntryProjection(
            $"aud-{rev}", SeededIds.Workspace, SeededIds.UserMario, null, targetState == SandboxState.Sleeping ? "sandbox.sleep" : "sandbox.wake", current.SandboxId.Value, targetState.ToString(), new AuthorityTerm(14), now));

        updated = next;
        return true;
    }

    public SeededShareLinkMetadata CreateShareLink(
        ProjectId projectId,
        ThreadId threadId,
        string title,
        UserId createdBy,
        TimeSpan? ttl = null)
    {
        lock (_gate)
        {
            var rev = ++_revision;
            var now = _timeProvider.GetUtcNow();
            var id = new ShareSnapshotId($"shr-{rev}-{Guid.CreateVersion7().ToString("N")[..8]}");
            var expiresAt = ttl is { } duration ? now + duration : now.AddDays(7);
            var member = _members.FirstOrDefault(m => m.UserId == createdBy);
            var meta = new SeededShareLinkMetadata(
                id,
                title,
                projectId,
                threadId,
                $"hmac-{Sha256Digest.Compute(id.Value).Value[..6]}",
                $"/s/{id.Value}",
                member?.DisplayName ?? createdBy.Value,
                now,
                expiresAt,
                Revoked: false);

            _shareLinks.Add(meta);
            MessageBlockProjection[] blocks = [];
            if (_threads.TryGetValue(threadId, out var thread) && thread.ProjectId == projectId)
            {
                var nonAside = new List<MessageBlockProjection>(Math.Min(MaxMessagesPerThread, thread.Blocks.Count));
                for (int i = thread.Blocks.Count - 1; i >= 0 && nonAside.Count < MaxMessagesPerThread; i--)
                {
                    if (!thread.Blocks[i].IsAside)
                        nonAside.Add(thread.Blocks[i]);
                }

                nonAside.Reverse();
                blocks = [.. nonAside];
            }

            _shareSnapshots[id] = new ShareSnapshotProjection(
                id,
                SeededIds.Workspace,
                projectId,
                threadId,
                title,
                blocks,
                now,
                expiresAt,
                Revoked: false);
            _shareSnapshotOrder.Enqueue(id);

            // Enforce bounded share snapshot storage with FIFO eviction.
            while (_shareSnapshots.Count > MaxShareSnapshots && _shareSnapshotOrder.TryDequeue(out var oldestId))
            {
                _shareSnapshots.Remove(oldestId);
                int linkIndex = _shareLinks.FindIndex(s => s.SnapshotId == oldestId);
                if (linkIndex >= 0)
                    _shareLinks.RemoveAt(linkIndex);
            }

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, createdBy, null, "share.create", id.Value, "Issued", new AuthorityTerm(14), now));

            return meta;
        }
    }

    public bool RevokeShareLink(ShareSnapshotId snapshotId)
    {
        lock (_gate)
        {
            var index = _shareLinks.FindIndex(s => s.SnapshotId == snapshotId);
            if (index < 0)
            {
                return false;
            }

            var rev = ++_revision;
            _shareLinks[index] = _shareLinks[index] with { Revoked = true };
            if (_shareSnapshots.TryGetValue(snapshotId, out var snapshot))
            {
                _shareSnapshots[snapshotId] = snapshot with { Revoked = true };
            }

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, SeededIds.UserMario, null, "share.revoke", snapshotId.Value, "Revoked", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            return true;
        }
    }

    public string SetDefaultTheme(string theme)
    {
        var normalized = string.Equals(theme, "light", StringComparison.OrdinalIgnoreCase) ? "light" : "oled";
        lock (_gate)
        {
            _defaultTheme = normalized;
            _revision++;
            return _defaultTheme;
        }
    }

    public bool ReconcileTile(string tileKey, out RecoverabilityTileProjection? updated) =>
        ReconcileRecoverability(tileKey, out updated);

    /// <summary>
    /// Reconciles uncertain external effects. When <paramref name="tileKey"/> is null or empty, reconciles ONLY
    /// <c>uncertain-effects</c>; never overwrites backups, deletion eligibility, or other non-reconcilable tiles.
    /// </summary>
    public bool ReconcileRecoverability(string? tileKey, out RecoverabilityTileProjection? updated)
    {
        lock (_gate)
        {
            updated = null;
            string effectiveKey = string.IsNullOrWhiteSpace(tileKey) ? UncertainEffectsTileKey : tileKey.Trim();
            if (!string.Equals(effectiveKey, UncertainEffectsTileKey, StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            var index = _recoverabilityTiles.FindIndex(t => string.Equals(t.Key, effectiveKey, StringComparison.OrdinalIgnoreCase));
            if (index < 0)
            {
                return false;
            }

            var rev = ++_revision;
            var current = _recoverabilityTiles[index];
            var next = current with
            {
                Value = "0 unknown",
                Detail = "All external effects reconciled against GitHub and Agent 37 receipts.",
                Health = TileHealth.Healthy,
                ActionLabel = null,
                ActionEndpoint = null,
                UpdatedAt = _timeProvider.GetUtcNow()
            };
            _recoverabilityTiles[index] = next;

            AppendAuditUnsafe(new AuditEntryProjection(
                $"aud-{rev}", SeededIds.Workspace, SeededIds.UserMario, "ledger-reconciler", "effects.reconcile", effectiveKey, "Reconciled", new AuthorityTerm(14), _timeProvider.GetUtcNow()));

            updated = next;
            return true;
        }
    }

    private void AppendAuditUnsafe(AuditEntryProjection entry)
    {
        _auditEntries.Add(entry);
        if (_auditEntries.Count > MaxAuditEntries)
            _auditEntries.RemoveRange(0, _auditEntries.Count - MaxAuditEntries);
    }

    private SidebarProjection BuildSidebarUnsafe()
    {
        var needsYouList = _needsYou.Values
            .Select(static e => e.Summary)
            .OrderByDescending(static n => n.State == NeedsYouState.Open)
            .ThenByDescending(static n => n.Urgent)
            .ThenBy(static n => n.CreatedAt)
            .ToArray();

        var projectSummaries = _projects
            .Select(p =>
            {
                var openCount = needsYouList.Count(n => n.ProjectId == p.ProjectId && n.State is NeedsYouState.Open or NeedsYouState.Claimed);
                return new ProjectBotSummary(
                    p.ProjectId,
                    p.Slug,
                    p.Name,
                    p.AccentColor,
                    p.BotThreadId,
                    p.Status,
                    p.ActiveSwarmCount,
                    openCount,
                    p.OpenPrCount,
                    p.AutoMergeFrozen,
                    _revision,
                    p.UpdatedAt);
            })
            .ToArray();

        var activeSandboxes = _sandboxes.Count(static s => s.State == SandboxState.Running);
        var sleepingSandboxes = _sandboxes.Count(static s => s.State == SandboxState.Sleeping);

        return new SidebarProjection(
            projectSummaries,
            needsYouList,
            TotalWorkingThreads: _threads.Values.Count(static t => IsConversationThread(t) && t.Status == ThreadStatus.Working),
            TotalFailedThreads: _threads.Values.Count(static t => IsConversationThread(t) && t.Status == ThreadStatus.Failed),
            activeSandboxes,
            sleepingSandboxes,
            _revision);
    }

    private static string Truncate(string value, int maxLength) =>
        value.Length <= maxLength ? value : value[..maxLength] + "...";

    private sealed record ProjectBotState(
        ProjectId ProjectId,
        string Slug,
        string Name,
        string AccentColor,
        ThreadId BotThreadId,
        ThreadStatus Status,
        int ActiveSwarmCount,
        int OpenPrCount,
        bool AutoMergeFrozen,
        DateTimeOffset UpdatedAt);

    private sealed record NeedsYouStateEntry(NeedsYouSummary Summary, SeededNeedsYouMeta Meta);

    // Specialist crew and subagent threads are reported by their parent bot's crew/swarm badges, not counted twice.
    private static bool IsConversationThread(ChatThreadState thread) => thread.Kind is not (ThreadKind.Specialist or ThreadKind.Subagent);

    private static readonly IReadOnlyDictionary<string, (string Picked, string Latest)> CrewTranscripts =
        new Dictionary<string, (string, string)>(StringComparer.Ordinal)
        {
            ["pm"] = (
                "Scoped U01 into 18 flash tasks across coding and QA. Acceptance criteria are pinned to the multiplexed SSE replay contract.",
                "Waiting on Mario: confirm the 10k-event / 4 MiB lag threshold before the QA matrix runs."),
            ["coding"] = (
                "Implementing `TopicConnectionManager` cursor retention with a 10-minute TTL and atomic focus swaps.",
                "12 subtasks done, 5 running. Next: expiry boundary assertions in `CursorRetentionPruner`."),
            ["qa"] = (
                "Running the retention-floor matrix: behind-floor resume, lag overflow and empty-reset cursor parity.",
                "4 suites green so far; 2 subagents still running the reconnect cases."),
            ["review"] = (
                "Reviewed round 3 of PR #142: one open finding on replay batching, no protected paths touched.",
                "Idle until round 4 lands; the round 3 proof of work is attached to this thread."),
        };

    /// <summary>
    /// Seeds a thread for every Noe crew member (<c>thr-crew-*</c>) and every swarm subagent (<c>agt-01…04</c>) so the
    /// side pane can open their transcripts. Sequence numbers stay below the Project Bot seeds' successors.
    /// </summary>
    private void SeedCrewAndSubagentThreads(IReadOnlyList<CrewMemberSummary> crew, PowSummary botPow, SeededPowDetail botPowDetail)
    {
        long seq = 111;
        foreach (CrewMemberSummary member in crew)
        {
            NoeSpecialistRole role = ProjectionViewModelMapper.ToSpecialistRole(member.Role);
            (string picked, string latest) = CrewTranscripts.TryGetValue(member.Role, out var lines)
                ? lines
                : ($"{member.DisplayLabel} picked up its share of the round.", $"{member.DisplayLabel} is {member.Status.ToString().ToLowerInvariant()}.");
            string first = $"blk-{member.ThreadId.Value}-1";
            string second = $"blk-{member.ThreadId.Value}-2";
            List<MessageBlockProjection> blocks =
            [
                new(first, seq, "assistant", member.DisplayLabel, picked, null, false, false, true, member.UpdatedAt.AddMinutes(-6), 38),
                new(second, seq + 1, "assistant", member.DisplayLabel, latest, null, false, false, true, member.UpdatedAt, 41),
            ];
            seq += 10;

            // The review specialist carries its own proof of work (a review pass over the same round).
            PowSummary? pow = role == NoeSpecialistRole.Review
                ? botPow with { PowId = new PowId("pow-noe-142-r3-review"), UpdatedAt = member.UpdatedAt }
                : null;
            SeededPowDetail? powDetail = pow is null ? null : botPowDetail with { PowId = pow.PowId, Title = "Round 3 · Review pass" };

            _threads[member.ThreadId] = new ChatThreadState(
                SeededIds.ProjectNoe,
                "noe",
                member.ThreadId,
                $"{member.DisplayLabel} specialist",
                ThreadKind.Specialist,
                member.Status,
                ThreadVisibility.Active,
                OwnerEpoch.New(),
                NoeAccentBlue,
                blocks,
                new Dictionary<string, SeededMessageMeta>(StringComparer.Ordinal)
                {
                    [first] = new(first, Specialist: role, AuthorInitials: NoeDisplayHelpers.GetInitials(member.DisplayLabel)),
                    [second] = new(second, Specialist: role, AuthorInitials: NoeDisplayHelpers.GetInitials(member.DisplayLabel)),
                },
                [],
                [],
                new Dictionary<string, SeededSwarmDetail>(StringComparer.Ordinal),
                LatestPow: pow,
                PowDetail: powDetail,
                HasMoreHistory: false,
                StackLabel: null,
                StackIndex: 0,
                StackTotal: 0,
                TypingLabel: null,
                Wake: null);
        }

        seq = 151;
        foreach (SeededSubagentDetail agent in _subagents)
        {
            if (!ThreadId.TryParse(agent.SubagentId, out ThreadId threadId))
                continue;

            string block = $"blk-{agent.SubagentId}-1";
            _threads[threadId] = new ChatThreadState(
                SeededIds.ProjectNoe,
                "noe",
                threadId,
                agent.Label,
                ThreadKind.Subagent,
                agent.Status,
                ThreadVisibility.Active,
                OwnerEpoch.New(),
                NoeAccentBlue,
                [new(block, seq++, "assistant", agent.Label, agent.CurrentTask + ".", null, false, false, true, _baseTime.AddMinutes(-3), 40)],
                new Dictionary<string, SeededMessageMeta>(StringComparer.Ordinal)
                {
                    [block] = new(block, Specialist: agent.Role, AuthorInitials: NoeDisplayHelpers.GetInitials(agent.Label)),
                },
                [],
                [],
                new Dictionary<string, SeededSwarmDetail>(StringComparer.Ordinal),
                LatestPow: null,
                PowDetail: null,
                HasMoreHistory: false,
                StackLabel: null,
                StackIndex: 0,
                StackTotal: 0,
                TypingLabel: null,
                Wake: null);
        }
    }

    private sealed record ChatThreadState(
        ProjectId ProjectId,
        string ProjectSlug,
        ThreadId ThreadId,
        string Title,
        ThreadKind Kind,
        ThreadStatus Status,
        ThreadVisibility Visibility,
        OwnerEpoch OwnerEpoch,
        string AccentHex,
        List<MessageBlockProjection> Blocks,
        Dictionary<string, SeededMessageMeta> MessageMeta,
        List<CrewMemberSummary> Crew,
        List<SwarmSummary> Swarms,
        Dictionary<string, SeededSwarmDetail> SwarmDetails,
        PowSummary? LatestPow,
        SeededPowDetail? PowDetail,
        bool HasMoreHistory,
        string? StackLabel,
        int StackIndex,
        int StackTotal,
        string? TypingLabel,
        SeededWakeMeta? Wake);
}
