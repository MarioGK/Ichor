using Noe.Abstractions.Ui;
using Noe.Contracts.Events;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;

namespace Noe.Web.Projections;

/// <summary>
/// Thread-safe seeded in-memory projection store implementing <see cref="INoeProjectionReader"/>
/// and <see cref="ISeededDemoMutator"/> for U02–U15 screens and live demo verification.
/// Contains zero real or placeholder secret prefixes.
/// </summary>
public sealed partial class SeededNoeProjectionReader : INoeRichProjectionReader, ISeededDemoMutator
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

    // Specialist crew and subagent threads are reported by their parent bot's crew/swarm badges, not counted twice.
    private static bool IsConversationThread(ChatThreadState thread) => thread.Kind is not (ThreadKind.Specialist or ThreadKind.Subagent);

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
