using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Ui;
using Noe.Contracts.Queues;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Projections;

public sealed class ProjectionReaderTests
{
    private static readonly string[] ForbiddenSubstrings =
    [
        "sk-",
        "ghp_",
        "AKIA",
        "lorem ipsum"
    ];

    [Fact]
    public void TopicConnectionManager_DuplicateCid_CancelsPreviousConnectionAndPreservesCursor()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        using var manager = new TopicConnectionManager(clock);

        var topics1 = TopicSet.From(new TopicKey("thread:t1"));
        var first = manager.RegisterConnection("tab-1", SeededIds.Workspace, SeededIds.UserMario, topics1, initialCursorSeq: 50, displayName: "Mario");
        Assert.False(first.ConnectionToken.IsCancellationRequested);
        Assert.True(manager.AdvanceCursor("tab-1", 75));

        var topics2 = TopicSet.From(new TopicKey("thread:t2"));
        var second = manager.RegisterConnection("tab-1", SeededIds.Workspace, SeededIds.UserMario, topics2, initialCursorSeq: 0, displayName: "Mario");

        Assert.True(first.ConnectionToken.IsCancellationRequested);
        Assert.True(first.TopicsChangedToken.IsCancellationRequested);
        Assert.False(second.ConnectionToken.IsCancellationRequested);
        Assert.Equal(75, second.State.CursorSeq);
        Assert.Equal(1, manager.ActiveConnectionCount);
        Assert.Equal(topics2, manager.Get("tab-1")?.Topics);
    }

    [Fact]
    public async Task TopicConnectionManager_UpdateTopicsAsync_SwapsAtomicallyAndSignalsChange()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        using var manager = new TopicConnectionManager(clock);

        TopicSet? observed = null;
        var initial = TopicSet.From(new TopicKey("thread:a"));
        var reg = manager.RegisterConnection(
            "tab-focus",
            SeededIds.Workspace,
            SeededIds.UserElena,
            initial,
            initialCursorSeq: 10,
            onTopicsChanged: set => observed = set);

        var next = TopicSet.From(new TopicKey("thread:b"), new TopicKey("tokens:b"));
        var updated = await manager.UpdateTopicsAsync("tab-focus", next);

        Assert.True(updated);
        Assert.True(reg.TopicsChangedToken.IsCancellationRequested);
        Assert.Equal(next, observed);
        Assert.Equal(next, manager.Get("tab-focus")?.Topics);

        var refreshedToken = manager.GetTopicsChangedToken("tab-focus");
        Assert.NotNull(refreshedToken);
        Assert.False(refreshedToken.Value.IsCancellationRequested);
        Assert.False(await manager.UpdateTopicsAsync("missing-cid", next));
    }

    [Fact]
    public void TopicConnectionManager_CursorRetention_KeepsForTenMinutesAndPrunesAfterExpiry()
    {
        var start = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
        var clock = new ManualTimeProvider(start);
        using var manager = new TopicConnectionManager(clock);

        manager.Register("tab-mobile", SeededIds.Workspace, SeededIds.UserMario, TopicSet.From(new TopicKey("ws:*")), initialCursorSeq: 412);
        Assert.True(manager.Unregister("tab-mobile"));
        Assert.Equal(0, manager.ActiveConnectionCount);

        clock.Advance(TimeSpan.FromMinutes(9) + TimeSpan.FromSeconds(59));
        Assert.Equal(0, manager.PruneExpiredCursors());
        Assert.True(manager.TryGetCursor("tab-mobile", out var cursor));
        Assert.Equal(412, cursor);

        clock.Advance(TimeSpan.FromSeconds(2));
        Assert.Equal(1, manager.PruneExpiredCursors());
        Assert.False(manager.TryGetCursor("tab-mobile", out _));
        Assert.Equal(0, manager.RetainedCursorCount);
    }

    [Fact]
    public void TopicConnectionManager_HasFocusAndPresence_TracksViewersAndDeduplicatesUsers()
    {
        var start = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
        var clock = new ManualTimeProvider(start);
        using var manager = new TopicConnectionManager(clock);

        var threadTopic = new TopicKey($"thread:{SeededIds.ThreadNoeBot.Value}");
        var otherTopic = new TopicKey($"thread:{SeededIds.ThreadEdgeProxyBot.Value}");

        manager.RegisterConnection("c1", SeededIds.Workspace, SeededIds.UserMario, TopicSet.From(threadTopic), 1, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "Mario");
        manager.RegisterConnection("c2", SeededIds.Workspace, SeededIds.UserMario, TopicSet.From(new TopicKey("thread:*")), 2, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "Mario");
        manager.UpdatePresence("c2", PresenceState.Typing, start.AddSeconds(10));

        Assert.True(manager.HasFocus(threadTopic));
        Assert.True(manager.HasFocus(otherTopic));
        Assert.True(manager.HasThreadFocus(SeededIds.ThreadNoeBot));
        Assert.Equal(2, manager.GetActiveViewerCount(threadTopic));
        Assert.Equal(2, manager.GetActiveViewerCount(SeededIds.Workspace));

        var presence = manager.GetPresence(SeededIds.Workspace, SeededIds.ProjectNoe);
        var single = Assert.Single(presence);
        Assert.Equal(PresenceState.Typing, single.State);

        clock.Advance(TimeSpan.FromSeconds(11));
        var afterExpiry = manager.GetPresence(SeededIds.Workspace, SeededIds.ProjectNoe);
        Assert.Equal(PresenceState.Online, Assert.Single(afterExpiry).State);
    }

    [Fact]
    public async Task SeededNoeProjectionReader_AllInterfaceMethodsReturnRichCleanData()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);

        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        Assert.Equal(3, shell.Sidebar.Projects.Count);
        Assert.Equal(3, shell.OpenNeedsYouCount);
        Assert.Equal(SeededNoeProjectionReader.NoeAccentViolet, shell.Sidebar.Projects[0].AccentColor);
        Assert.Equal(SeededNoeProjectionReader.TerrascaleAccentCyan, shell.Sidebar.Projects[1].AccentColor);
        Assert.Equal(SeededNoeProjectionReader.EdgeProxyAccentMint, shell.Sidebar.Projects[2].AccentColor);

        var sidebar = await reader.GetSidebarAsync(SeededIds.Workspace);
        Assert.Equal(3, sidebar.NeedsYou.Count);
        Assert.Equal(2, sidebar.ActiveSandboxCount);
        Assert.Equal(1, sidebar.SleepingSandboxCount);

        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        Assert.NotNull(chat);
        Assert.True(chat.Blocks.Count >= 4);
        Assert.Contains(chat.Blocks, static b => b.IsAside);
        Assert.Contains(chat.Blocks, static b => b.ContentMarkdown.Contains("```csharp", StringComparison.Ordinal));
        Assert.Equal(4, chat.Crew.Count);
        Assert.Single(chat.Swarms);
        Assert.Equal(18, chat.Swarms[0].Total);
        Assert.Equal(12, chat.Swarms[0].Done);
        Assert.Equal(5, chat.Swarms[0].Running);
        Assert.NotNull(chat.LatestPow);
        Assert.Equal(VerificationState.Verified, chat.LatestPow.State);

        var settledChat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled);
        Assert.NotNull(settledChat);
        Assert.Equal(ThreadVisibility.Settled, settledChat.Visibility);

        var sandboxes = await reader.GetSandboxesPageAsync(SeededIds.Workspace);
        Assert.Equal(3, sandboxes.Sandboxes.Count);
        Assert.Equal(21.40m, sandboxes.MonthlyEstimatedSpendUsd);
        Assert.Equal(60.00m, sandboxes.MonthlyBudgetUsd);
        Assert.Contains(sandboxes.Sandboxes, static s => s.TrustGroup == "public");

        var tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);
        Assert.Equal(9, tiles.Count);
        var warningTile = Assert.Single(tiles, static t => t.Health == TileHealth.Warning);
        Assert.Equal("Reconcile", warningTile.ActionLabel);

        var events = await reader.GetEventsPageAsync(SeededIds.Workspace, SeededIds.ProjectNoe);
        Assert.Equal(3, events.Handlers.Count);
        Assert.Contains(events.Handlers, static h => h.Name == "default-pr-flow.ts");
        Assert.NotEmpty(events.RecentEvents);

        var settings = await reader.GetSettingsPageAsync(SeededIds.Workspace);
        Assert.Equal("oled", settings.DefaultTheme);
        Assert.NotEmpty(settings.DefaultProtectedPaths);

        var analytics = await reader.GetAnalyticsPageAsync(SeededIds.Workspace, clock.GetUtcNow().AddDays(-14), clock.GetUtcNow());
        Assert.Equal(14, analytics.CostSeries.Count);
        Assert.True(analytics.TotalEstimatedCostUsd > 0);

        var audit = await reader.GetAuditEntriesAsync(SeededIds.Workspace);
        Assert.NotEmpty(audit);
        Assert.Contains(audit, static a => a.RunAs is not null);

        var share = await reader.GetShareSnapshotAsync(SeededIds.DemoShareSnapshot);
        Assert.NotNull(share);
        Assert.False(share.Revoked);
        Assert.DoesNotContain(share.Blocks, static b => b.IsAside);

        var palette = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "reconcile");
        Assert.NotEmpty(palette);

        var presence = await reader.GetPresenceAsync(SeededIds.Workspace, SeededIds.ProjectNoe);
        Assert.Equal(3, presence.Count);

        // Verify zero forbidden secret prefixes or placeholder text across all projections.
        var jsonDump = JsonSerializer.Serialize(new
        {
            shell,
            chat,
            settledChat,
            sandboxes,
            tiles,
            events,
            settings,
            analytics,
            audit,
            share,
            palette,
            presence,
            enrichment = reader.GetChatEnrichment(SeededIds.ThreadNoeBot),
            sidePane = reader.GetSidePaneDetail(SeededIds.ThreadNoeBot),
            meshPeers = reader.GetMeshPeers(),
            costs = reader.GetSandboxCostBreakdown(),
            deliveries = reader.GetWebhookDeliveries(),
            handlers = reader.GetEventHandlerDetails(),
            replay = reader.GetEventReplayTrace(),
            workspace = reader.GetWorkspaceDetail(),
            analyticsDetail = reader.GetAnalyticsDetail()
        });

        foreach (var forbidden in ForbiddenSubstrings)
        {
            Assert.DoesNotContain(forbidden, jsonDump, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public async Task SeededNoeProjectionReader_DemoMutators_HandleClaimsMessagesFindingsAndReconcile()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var initialRev = reader.CurrentRevision;

        // Append message + aside
        var msg = reader.AppendMessage(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "user", "Kai Tanaka", "Looks clean from my end.", isAside: true);
        Assert.True(msg.IsAside);
        Assert.True(reader.CurrentRevision > initialRev);

        // Atomic claim race: Mario claims open request, Elena is rejected
        Assert.True(reader.TryClaimNeedsYou(SeededIds.NeedsYouOpenDecision, SeededIds.UserMario, out var claimed, out var err1));
        Assert.Null(err1);
        Assert.Equal(NeedsYouState.Claimed, claimed?.State);
        Assert.Equal(SeededIds.UserMario, claimed?.ClaimedByUserId);

        Assert.False(reader.TryClaimNeedsYou(SeededIds.NeedsYouOpenDecision, SeededIds.UserElena, out _, out var err2));
        Assert.NotNull(err2);

        // Non-claimant cannot answer
        Assert.False(reader.TryAnswerNeedsYou(SeededIds.NeedsYouOpenDecision, SeededIds.UserElena, "Nope", out _, out _));
        Assert.True(reader.TryAnswerNeedsYou(SeededIds.NeedsYouOpenDecision, SeededIds.UserMario, "Use 10k / 4 MiB threshold", out var answered, out _));
        Assert.Equal(NeedsYouState.Answered, answered?.State);

        // Release Elena's seeded claimed request
        Assert.True(reader.TryReleaseNeedsYou(SeededIds.NeedsYouClaimedElena, SeededIds.UserElena, out var released, out _));
        Assert.Equal(NeedsYouState.Open, released?.State);
        Assert.Null(released?.ClaimedByUserId);

        // Triage diff finding
        Assert.True(reader.TryTriageFinding(SeededIds.FindingOpen, FindingTriage.Resolved, SeededIds.UserMario, out var triaged));
        Assert.Equal(FindingTriage.Resolved, triaged?.Triage);
        var sidePane = reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);
        Assert.All(sidePane.DiffFiles[0].Findings, static f => Assert.Equal(FindingTriage.Resolved, f.Triage));

        // Toggle sandbox sleep/wake
        Assert.True(reader.TryToggleSandboxSleep(SeededIds.SandboxEuVm02, out var woken));
        Assert.Equal(SandboxState.Running, woken?.State);

        // Share link create + revoke
        var share = reader.CreateShareLink(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, "Test share", SeededIds.UserMario);
        Assert.False(share.Revoked);
        Assert.True(reader.RevokeShareLink(share.SnapshotId));
        Assert.True((await reader.GetShareSnapshotAsync(share.SnapshotId))?.Revoked);

        // Theme toggle & reconcile tile
        Assert.Equal("light", reader.SetDefaultTheme("light"));
        Assert.Equal("light", (await reader.GetSettingsPageAsync(SeededIds.Workspace)).DefaultTheme);

        Assert.True(reader.ReconcileTile("uncertain-effects", out var reconciled));
        Assert.Equal(TileHealth.Healthy, reconciled?.Health);
        Assert.Null(reconciled?.ActionLabel);
    }

    [Fact]
    public async Task ProjectionViewModelMapper_MapsSidebarChatAndRecoverabilityCleanly()
    {
        var reader = new SeededNoeProjectionReader();
        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        var threads = reader.GetThreadNavItems();
        var sidebar = ProjectionViewModelMapper.ToSidebarModel(shell, "noe", SeededIds.ThreadNoeBot.Value, threads);

        Assert.Equal("karaziaki-lab", sidebar.Title);
        Assert.Equal(3, sidebar.Projects.Count);
        Assert.NotNull(sidebar.Bots);
        Assert.True(sidebar.Bots[0].IsActive);
        Assert.NotNull(sidebar.Threads);
        Assert.Contains(sidebar.Threads, static t => t.Group == "Settled");
        Assert.Equal(3, sidebar.GlobalNeedsYouCount);

        var chat = (await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot))!;
        var enrichment = reader.GetChatEnrichment(SeededIds.ThreadNoeBot)!;

        var crew = ProjectionViewModelMapper.ToCrewMembers(chat.Crew);
        Assert.Equal(4, crew.Count);
        Assert.Contains(crew, static c => c.Role == NoeSpecialistRole.Coding && c.Status == NoeBotStatus.Working);

        var swarm = ProjectionViewModelMapper.ToSwarmModel(chat.Swarms[0], chat.ThreadId.Value, enrichment.SwarmDetails[chat.Swarms[0].SwarmId]);
        Assert.Equal(12, swarm.DoneCount);
        Assert.Equal(5, swarm.RunningCount);
        Assert.Equal(1, swarm.QueuedCount);
        Assert.Equal(0.041m, swarm.CostUsd);

        var pow = ProjectionViewModelMapper.ToPowModel(chat.LatestPow!, enrichment.PowDetail);
        Assert.Equal(NoeVerificationState.Verified, pow.State);
        Assert.Equal(4, pow.Facts.Count);
        Assert.NotNull(pow.Claims);
        Assert.Equal(3, pow.Claims.Count);

        var asideBlock = chat.Blocks.First(static b => b.IsAside);
        var asideVm = ProjectionViewModelMapper.ToMessageModel(asideBlock, enrichment.AccentHex, enrichment.MessageMeta[asideBlock.BlockId]);
        Assert.Equal(NoeMessageKind.Aside, asideVm.Kind);

        var tiles = ProjectionViewModelMapper.ToRecoverabilityTiles(await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace));
        Assert.Equal(9, tiles.Count);
        Assert.Contains(tiles, static t => t.State == NoeRecoverabilityState.Warn && t.ReconcileLabel == "Reconcile");

        var paletteGroups = ProjectionViewModelMapper.ToPaletteGroups(await reader.SearchCommandPaletteAsync(SeededIds.Workspace, string.Empty));
        Assert.NotEmpty(paletteGroups);

        var analytics = await reader.GetAnalyticsPageAsync(SeededIds.Workspace, DateTimeOffset.UtcNow.AddDays(-14), DateTimeOffset.UtcNow);
        var spark = ProjectionViewModelMapper.ToSparklinePoints(analytics.CostSeries);
        Assert.Equal(14, spark.Count);
    }

    [Fact]
    public void AddNoeSeededProjections_RegistersSharedSingletons()
    {
        var services = new ServiceCollection();
        services.AddNoeSeededProjections(opts => opts.CursorRetention = TimeSpan.FromMinutes(15));
        using var provider = services.BuildServiceProvider();

        var manager = provider.GetRequiredService<TopicConnectionManager>();
        var managerInterface = provider.GetRequiredService<ITopicConnectionManager>();
        Assert.Same(manager, managerInterface);
        Assert.Equal(TimeSpan.FromMinutes(15), manager.CursorRetention);

        var reader = provider.GetRequiredService<SeededNoeProjectionReader>();
        Assert.Same(reader, provider.GetRequiredService<INoeProjectionReader>());
        Assert.Same(reader, provider.GetRequiredService<ISeededDemoMutator>());
    }

    private sealed class ManualTimeProvider(DateTimeOffset initialUtc) : TimeProvider
    {
        private DateTimeOffset _utcNow = initialUtc;

        public override DateTimeOffset GetUtcNow() => _utcNow;

        public void Advance(TimeSpan delta) => _utcNow += delta;
    }
}
