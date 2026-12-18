using System.Globalization;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;

namespace Noe.Web.Projections;

/// <summary>
/// Pure static mappers converting <see cref="Noe.Contracts.Ui"/> projections into
/// <see cref="Noe.Web.Components.Models"/> view models for U02–U15 Razor surfaces.
/// </summary>
public static class ProjectionViewModelMapper
{
    public static NoeBotStatus ToBotStatus(ThreadStatus status) => status switch
    {
        ThreadStatus.Working => NoeBotStatus.Working,
        ThreadStatus.Waiting => NoeBotStatus.Waiting,
        ThreadStatus.Failed => NoeBotStatus.Failed,
        _ => NoeBotStatus.Idle
    };

    public static NoeNeedsYouKind ToNeedsYouKind(NeedsYouKind kind) => kind switch
    {
        NeedsYouKind.Approval => NoeNeedsYouKind.Approval,
        NeedsYouKind.Secret or NeedsYouKind.OAuth => NoeNeedsYouKind.SecretRequest,
        NeedsYouKind.Error or NeedsYouKind.Takeover => NoeNeedsYouKind.Escalation,
        NeedsYouKind.Policy or NeedsYouKind.LearningProposal => NoeNeedsYouKind.Review,
        _ => NoeNeedsYouKind.Decision
    };

    public static NoeNeedsYouState ToNeedsYouState(NeedsYouState state) => state switch
    {
        NeedsYouState.Claimed => NoeNeedsYouState.Claimed,
        NeedsYouState.Answered or NeedsYouState.Dismissed or NeedsYouState.Expired => NoeNeedsYouState.Resolved,
        _ => NoeNeedsYouState.Open
    };

    public static NoePresenceState ToPresenceState(PresenceState state) => state switch
    {
        PresenceState.Online or PresenceState.Typing => NoePresenceState.Online,
        PresenceState.Away => NoePresenceState.Away,
        _ => NoePresenceState.None
    };

    public static NoeVerificationState ToVerificationState(VerificationState state) => state switch
    {
        VerificationState.Verified => NoeVerificationState.Verified,
        VerificationState.Failed => NoeVerificationState.Failed,
        VerificationState.Superseded or VerificationState.Invalidated => NoeVerificationState.Stale,
        _ => NoeVerificationState.Pending
    };

    public static NoeRecoverabilityState ToRecoverabilityState(TileHealth health) => health switch
    {
        TileHealth.Healthy => NoeRecoverabilityState.Ok,
        TileHealth.Warning => NoeRecoverabilityState.Warn,
        TileHealth.Critical => NoeRecoverabilityState.Critical,
        _ => NoeRecoverabilityState.Info
    };

    public static NoeSpecialistRole ToSpecialistRole(string role) => role.ToLowerInvariant() switch
    {
        "pm" => NoeSpecialistRole.Pm,
        "qa" => NoeSpecialistRole.Qa,
        "review" => NoeSpecialistRole.Review,
        _ => NoeSpecialistRole.Coding
    };

    public static NoeProjectRailItem ToProjectRailItem(ProjectBotSummary project, bool isActive = false)
    {
        ArgumentNullException.ThrowIfNull(project);
        return new NoeProjectRailItem(
            Slug: project.Slug,
            Name: project.Name,
            Monogram: NoeDisplayHelpers.GetInitials(project.Name),
            AccentHex: project.AccentColor,
            Href: $"/p/{project.Slug}",
            FragUrl: $"/frag/p/{project.Slug}",
            Status: ToBotStatus(project.Status),
            StatusDetail: project.AutoMergeFrozen ? "Auto-merge frozen" : project.OpenPrCount > 0 ? $"{project.OpenPrCount} open PR" : null,
            NeedsYouCount: project.OpenNeedsYouCount,
            IsActive: isActive);
    }

    public static NoeProjectBotRowModel ToProjectBotRow(ProjectBotSummary project, bool isActive = false)
    {
        ArgumentNullException.ThrowIfNull(project);
        var subtitle = project.AutoMergeFrozen
            ? "Frozen"
            : project.ActiveSwarmCount > 0
                ? $"{project.ActiveSwarmCount} active swarm"
                : project.OpenPrCount > 0
                    ? $"{project.OpenPrCount} open PRs"
                    : "Idle";

        return new NoeProjectBotRowModel(
            Slug: project.Slug,
            Name: project.Name,
            Monogram: NoeDisplayHelpers.GetInitials(project.Name),
            AccentHex: project.AccentColor,
            Href: $"/p/{project.Slug}/t/{project.BotThreadId.Value}",
            FragUrl: $"/frag/p/{project.Slug}/t/{project.BotThreadId.Value}",
            Status: ToBotStatus(project.Status),
            StatusDetail: subtitle,
            NeedsYouCount: project.OpenNeedsYouCount,
            ActiveSwarmCount: project.ActiveSwarmCount,
            IsActive: isActive,
            Subtitle: subtitle);
    }

    public static NoeSidebarModel ToSidebarModel(
        ShellProjection shell,
        string? activeProjectSlug = null,
        string? activeThreadId = null,
        IReadOnlyList<SeededThreadNavProjection>? threads = null)
    {
        ArgumentNullException.ThrowIfNull(shell);
        var projects = shell.Sidebar.Projects;
        var railItems = projects
            .Select(p => ToProjectRailItem(p, string.Equals(p.Slug, activeProjectSlug, StringComparison.OrdinalIgnoreCase)))
            .ToArray();

        var botRows = projects
            .Select(p => ToProjectBotRow(p, string.Equals(p.Slug, activeProjectSlug, StringComparison.OrdinalIgnoreCase)))
            .ToArray();

        var projectSlugs = projects.ToDictionary(static p => p.ProjectId, static p => p.Slug);
        IReadOnlyList<NoeThreadNavItem>? navThreads = threads?.Select(t =>
        {
            var slug = projectSlugs.GetValueOrDefault(t.ProjectId, "noe");
            return new NoeThreadNavItem(
                Id: t.ThreadId.Value,
                Title: t.Title,
                Href: $"/p/{slug}/t/{t.ThreadId.Value}",
                FragUrl: $"/frag/p/{slug}/t/{t.ThreadId.Value}",
                Status: ToBotStatus(t.Status),
                IsActive: string.Equals(t.ThreadId.Value, activeThreadId, StringComparison.Ordinal),
                UnreadCount: t.UnreadCount,
                NeedsYou: t.NeedsYou,
                Group: t.Group);
        }).ToArray();

        var opsLinks = new NoeSidebarNavLink[]
        {
            new("Sandboxes & Mesh", "/sandboxes", "/frag/sandboxes", "server", shell.Sidebar.ActiveSandboxCount),
            new("Events & Webhooks", "/events", "/frag/events", "zap"),
            new("Analytics", "/analytics", "/frag/analytics", "activity"),
            new("Settings", "/settings", "/frag/settings", "settings")
        };

        return new NoeSidebarModel(
            Title: shell.WorkspaceName,
            Projects: railItems,
            Bots: botRows,
            Threads: navThreads,
            OperationsLinks: opsLinks,
            GlobalNeedsYouCount: shell.OpenNeedsYouCount,
            NeedsYouHref: "/needs-you",
            NeedsYouFragUrl: "/frag/needs-you",
            ActiveProjectSlug: activeProjectSlug,
            FooterLabel: shell.AuthorityMode == AuthorityMode.AnchorAuthoritative ? "Mode A · Anchor" : "Mode B · Quorum",
            FooterMeta: $"{shell.Sidebar.ActiveSandboxCount} awake · {shell.Sidebar.SleepingSandboxCount} asleep");
    }

    public static NoeMessageModel ToMessageModel(
        MessageBlockProjection block,
        string? authorAccentHex = null,
        SeededMessageMeta? meta = null,
        string? replyHref = null,
        string? replyFragUrl = null)
    {
        ArgumentNullException.ThrowIfNull(block);
        var kind = block.IsAside
            ? NoeMessageKind.Aside
            : block.AuthorRole.ToLowerInvariant() switch
            {
                "user" => NoeMessageKind.User,
                "system" => NoeMessageKind.System,
                _ => NoeMessageKind.Bot
            };

        return new NoeMessageModel(
            Id: block.BlockId,
            BlockId: block.BlockId,
            Kind: kind,
            AuthorLabel: block.AuthorLabel,
            AuthorInitials: meta?.AuthorInitials ?? NoeDisplayHelpers.GetInitials(block.AuthorLabel),
            AuthorAccentHex: authorAccentHex,
            RunAs: meta?.RunAs,
            TimestampLabel: block.CreatedAt.ToString("HH:mm", CultureInfo.InvariantCulture),
            Timestamp: block.CreatedAt,
            BodyText: kind == NoeMessageKind.Bot ? null : block.ContentMarkdown,
            Markdown: kind == NoeMessageKind.Bot ? block.ContentMarkdown : null,
            IsStreaming: block.IsStreaming,
            DeliveryState: meta?.DeliveryState,
            Specialist: meta?.Specialist,
            ReplyHref: replyHref,
            ReplyFragUrl: replyFragUrl,
            ReplyCount: meta?.ReplyCount ?? 0);
    }

    public static IReadOnlyList<NoeCrewMember> ToCrewMembers(IReadOnlyList<CrewMemberSummary> crew)
    {
        ArgumentNullException.ThrowIfNull(crew);
        return crew.Select(static c => new NoeCrewMember(
            Id: c.ThreadId.Value,
            Label: c.DisplayLabel,
            Role: ToSpecialistRole(c.Role),
            Status: ToBotStatus(c.Status),
            ActiveCount: Math.Max(1, c.RunningSubagents > 0 ? c.RunningSubagents : c.CompletedSubagents),
            Detail: $"{c.CompletedSubagents} done · {c.Model}")).ToArray();
    }

    public static NoeSwarmModel ToSwarmModel(
        SwarmSummary swarm,
        string threadKey,
        SeededSwarmDetail? detail = null,
        string? inspectFragUrl = null)
    {
        ArgumentNullException.ThrowIfNull(swarm);
        return new NoeSwarmModel(
            Id: swarm.SwarmId,
            ThreadKey: threadKey,
            Title: detail?.Title ?? $"{swarm.SpecialistRole} swarm ({swarm.Total})",
            DoneCount: swarm.Done,
            RunningCount: swarm.Running,
            FailedCount: swarm.Failed,
            QueuedCount: detail?.QueuedCount ?? Math.Max(0, swarm.Total - swarm.Done - swarm.Running - swarm.Failed),
            TotalTokens: swarm.TokensUsed,
            CostUsd: swarm.EstimatedCostUsd,
            ModelLabel: detail?.ModelLabel,
            Agents: detail?.Agents,
            InspectFragUrl: inspectFragUrl ?? $"/frag/threads/{threadKey}/subagents");
    }

    public static NoePowModel ToPowModel(
        PowSummary pow,
        SeededPowDetail? detail = null,
        string? diffFragUrl = null,
        string? mergeActionUrl = null)
    {
        ArgumentNullException.ThrowIfNull(pow);
        IReadOnlyList<NoeCheckResult> facts = detail?.Facts ??
        [
            new("checks", pow.PassedChecks == pow.TotalChecks ? NoeCheckOutcome.Passed : NoeCheckOutcome.Failed, Digest: $"{pow.PassedChecks}/{pow.TotalChecks} passed"),
            new("findings", pow.CriticalFindings == 0 ? NoeCheckOutcome.Passed : NoeCheckOutcome.Failed, Digest: $"{pow.OpenFindings} open ({pow.CriticalFindings} critical)")
        ];

        return new NoePowModel(
            RoundId: pow.PowId.Value,
            Title: detail?.Title ?? $"PR #{pow.PrNumber}",
            State: ToVerificationState(pow.State),
            HeadSha: pow.HeadSha.Value,
            BaseSha: detail?.BaseSha ?? string.Empty,
            Facts: facts,
            Claims: detail?.Claims,
            FilesChanged: detail?.FilesChanged ?? 0,
            Additions: detail?.Additions ?? 0,
            Deletions: detail?.Deletions ?? 0,
            EnvironmentDigest: detail?.EnvironmentDigest,
            DiffFragUrl: diffFragUrl ?? $"/frag/diff/{pow.PowId.Value}",
            PrUrl: detail?.PrUrl,
            MergeActionUrl: mergeActionUrl ?? (pow.MergeEligible ? $"/cmd/prs/{pow.PrNumber}/merge" : null),
            VerifiedAtLabel: pow.UpdatedAt.ToString("HH:mm", CultureInfo.InvariantCulture));
    }

    public static NoeNeedsYouModel ToNeedsYouModel(
        NeedsYouSummary item,
        string? accentHex = null,
        SeededNeedsYouMeta? meta = null,
        bool triageBar = false,
        int? triageIndex = null,
        int? triageTotal = null)
    {
        ArgumentNullException.ThrowIfNull(item);
        var id = Uri.EscapeDataString(item.RequestId.Value);
        var mappedKind = ToNeedsYouKind(item.Kind);
        var isActionable = item.State is NeedsYouState.Open or NeedsYouState.Claimed;

        // Approvals post directly to /approve (no answer body needed); review/escalation items that post to /answer
        // use Decision form rendering so NoeNeedsYouCard collects text via its <form> input instead of posting empty.
        var cardKind = mappedKind is NoeNeedsYouKind.Review or NoeNeedsYouKind.Escalation
            ? NoeNeedsYouKind.Decision
            : mappedKind;

        string? answerActionUrl = !isActionable
            ? null
            : mappedKind switch
            {
                NoeNeedsYouKind.Approval => $"/cmd/needs-you/{id}/approve",
                NoeNeedsYouKind.SecretRequest => $"/cmd/secrets/request-fulfill?requestId={id}",
                _ => $"/cmd/needs-you/{id}/answer"
            };

        var placeholder = mappedKind switch
        {
            NoeNeedsYouKind.Review => "Write review notes or policy decision...",
            NoeNeedsYouKind.Escalation => "Write escalation response...",
            _ => "Write a decision or approval note..."
        };

        return new NoeNeedsYouModel(
            Id: item.RequestId.Value,
            Kind: cardKind,
            State: ToNeedsYouState(item.State),
            Title: item.Title,
            Summary: item.Summary,
            ProjectLabel: item.ProjectSlug,
            AccentHex: accentHex,
            IsUrgent: item.Urgent,
            ClaimantLabel: meta?.ClaimantLabel ?? item.ClaimedByUserId?.Value,
            ClaimantInitials: meta?.ClaimantInitials,
            ClaimActionUrl: item.State == NeedsYouState.Open ? $"/cmd/needs-you/{id}/claim" : null,
            ReleaseActionUrl: item.State == NeedsYouState.Claimed ? $"/cmd/needs-you/{id}/release" : null,
            AnswerActionUrl: answerActionUrl,
            DismissActionUrl: isActionable ? $"/cmd/needs-you/{id}/dismiss" : null,
            AnswerPlaceholder: placeholder,
            CreatedLabel: item.CreatedAt.ToString("HH:mm", CultureInfo.InvariantCulture),
            ContextHref: item.ThreadId is { } tid ? $"/p/{item.ProjectSlug}/t/{tid.Value}" : $"/p/{item.ProjectSlug}",
            ContextFragUrl: item.ThreadId is { } ftid ? $"/frag/p/{item.ProjectSlug}/t/{ftid.Value}" : $"/frag/p/{item.ProjectSlug}",
            TriageBar: triageBar,
            TriageIndex: triageIndex,
            TriageTotal: triageTotal);
    }

    public static NoePresenceModel ToPresenceModel(IReadOnlyList<PresenceMember> members, int maxVisible = 4)
    {
        ArgumentNullException.ThrowIfNull(members);
        var avatars = members.Select(static m => new NoeAvatarItem(
            Label: m.DisplayName,
            Initials: NoeDisplayHelpers.GetInitials(m.DisplayName),
            ImageUrl: m.AvatarUrl,
            Presence: ToPresenceState(m.State),
            Title: m.State == PresenceState.Typing ? $"{m.DisplayName} (typing)" : m.DisplayName)).ToArray();

        return new NoePresenceModel(avatars, $"{avatars.Length} here", maxVisible);
    }

    public static NoeRecoverabilityTileModel ToRecoverabilityTileModel(
        RecoverabilityTileProjection tile,
        IReadOnlyList<string>? blockingReasons = null,
        IReadOnlyList<double>? trendPoints = null)
    {
        ArgumentNullException.ThrowIfNull(tile);
        return new NoeRecoverabilityTileModel(
            Id: tile.Key,
            Title: tile.Title,
            Value: tile.Value,
            State: ToRecoverabilityState(tile.Health),
            Meta: tile.Detail,
            BlockingReasons: blockingReasons,
            ReconcileActionUrl: tile.ActionEndpoint,
            ReconcileLabel: tile.ActionLabel,
            TrendPoints: trendPoints);
    }

    public static IReadOnlyList<NoeRecoverabilityTileModel> ToRecoverabilityTiles(
        IReadOnlyList<RecoverabilityTileProjection> tiles)
    {
        ArgumentNullException.ThrowIfNull(tiles);
        return tiles.Select(static t => ToRecoverabilityTileModel(t)).ToArray();
    }

    public static IReadOnlyList<NoePaletteGroup> ToPaletteGroups(IReadOnlyList<CommandPaletteItem> items)
    {
        ArgumentNullException.ThrowIfNull(items);
        return items
            .GroupBy(static i => i.Category, StringComparer.OrdinalIgnoreCase)
            .Select(group => new NoePaletteGroup(
                group.Key,
                group.Select(static i => new NoePaletteItem(
                    Id: i.Id,
                    Title: i.Label,
                    Href: i.Href,
                    FragUrl: i.Href.StartsWith('/') ? $"/frag{i.Href}" : null,
                    ActionUrl: i.CommandEndpoint,
                    Icon: i.Icon,
                    ShortcutKeys: string.IsNullOrWhiteSpace(i.Shortcut) ? null : i.Shortcut.Split(' ', StringSplitOptions.RemoveEmptyEntries))).ToArray()))
            .ToArray();
    }

    public static IReadOnlyList<double> ToSparklinePoints(IReadOnlyList<AnalyticsSeriesPoint> series)
    {
        ArgumentNullException.ThrowIfNull(series);
        return series.Select(static p => (double)p.Value).ToArray();
    }
}
