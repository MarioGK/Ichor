using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Components;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Queues;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Components.Domain;
using Noe.Web.Components.Primitives;
using Noe.Web.Pages.Analytics;
using Noe.Web.Pages.Chat;
using Noe.Web.Pages.Events;
using Noe.Web.Pages.Onboarding;
using Noe.Web.Pages.Pane;
using Noe.Web.Pages.Sandboxes;
using Noe.Web.Pages.Settings;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;
using Noe.Web.Pty;
using Noe.Web.Sse;
using Noe.Web.Streaming;

namespace Noe.Web.Pages.Host;

/// <summary>The rendered <c>#main</c> of one route for one viewer.</summary>
/// <param name="Content">The view (without the <c>&lt;main&gt;</c> element: <see cref="Noe.Web.Layout.NoeShell"/> or
/// <see cref="MainRegion"/> supplies it).</param>
public sealed record NoeMainModel(
    NoeAppRoute Route,
    string Title,
    RenderFragment Content,
    int StatusCode = 200,
    ProjectId? ProjectId = null,
    ThreadId? ThreadId = null);

/// <summary>Everything <see cref="AppPageHost"/> needs to render a full page.</summary>
/// <param name="Revision">The stream position the page was rendered at, or <see langword="null"/> when the event stream
/// cannot report one (never conflated with a real revision 0 of an empty stream).</param>
public sealed record NoeAppPageModel(
    NoeMainModel Main,
    string Theme,
    string Cid,
    long? Revision,
    string WorkspaceSlug,
    string SignalsJson,
    RenderFragment Sidebar,
    RenderFragment Overlays)
{
    public string Title => Main.Title == "Noe" ? "Noe" : $"{Main.Title} · Noe";
}

/// <summary>
/// Turns a <see cref="NoeAppRoute"/> plus a viewer into the already-landed U02–U15 views. One composer feeds the
/// full-page SSR host, every <c>/frag/*</c> twin, command responses and the SSE fat morph, so all four always agree.
/// Views stay pure functions of their parameters: data is loaded here, before rendering.
/// </summary>
public sealed class NoeAppViewComposer(
    INoeProjectionReader reader,
    NoeProjectDirectory projects,
    NoeDemoState demo,
    IOptions<NoeWebStreamingOptions> options,
    TimeProvider timeProvider,
    IServiceProvider services)
{
    public const string DefaultTheme = "oled";

    private INoeRichProjectionReader? Rich => reader as INoeRichProjectionReader;

    public INoeProjectionReader Reader => reader;

    public static string NormalizeTheme(string? theme) => theme is "light" ? "light" : DefaultTheme;

    /// <summary>Display metadata only. Privileges require verified request access.</summary>
    public ViewerContext CreateViewer(WorkspaceId workspaceId, UserId userId, string theme = DefaultTheme)
    {
        SeededWorkspaceMember? member = Rich?.GetWorkspaceDetail().Members.FirstOrDefault(m => m.UserId == userId);
        return new ViewerContext(
            userId,
            member?.DisplayName ?? userId.Value,
            member?.Handle ?? userId.Value,
            workspaceId,
            WorkspaceRole.Viewer,
            AvatarUrl: null,
            NormalizeTheme(theme));
    }

    internal ViewerContext CreateViewer(NoeSseViewerResolver.Access access, string theme)
    {
        DateTimeOffset now = timeProvider.GetUtcNow();
        TimeSpan window = services.GetRequiredService<IOptions<IdentitySessionOptions>>().Value.StepUpWindow;
        return CreateViewer(access.WorkspaceId, access.UserId, theme) with
        {
            Role = access.Actor.WorkspaceRole ?? WorkspaceRole.Viewer,
            StepUpActive = access.Actor.StepUpVerifiedAt is { } at && at <= now && now - at < window,
        };
    }

    /// <summary>
    /// The stream head a page is rendered at (its <c>rev</c>), or <see langword="null"/> when the event stream cannot
    /// report one. A real head of 0 (empty stream) stays distinct from "unknown".
    /// </summary>
    public long? CurrentStreamHead() => NoeStreamHeads.TryGet(services);

    public async ValueTask<NoeAppPageModel> ComposePageAsync(NoeAppRoute route, ViewerContext viewer, string cid, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(route);
        ArgumentNullException.ThrowIfNull(viewer);

        long? rev = CurrentStreamHead();
        ShellProjection shell = await reader.GetShellAsync(viewer.WorkspaceId, ct).ConfigureAwait(false);
        NoeMainModel main = await ComposeMainAsync(route, viewer, ct).ConfigureAwait(false);
        RenderFragment drawer = await QualifyNeedsYouDrawerAsync(
                ComposeNeedsYouDrawer(shell, viewer, filter: "all", open: route.Kind == NoeAppPageKind.NeedsYou, preserveOpenState: true),
                cid,
                ct)
            .ConfigureAwait(false);
        RenderFragment palette = await ComposePaletteAsync(viewer.WorkspaceId, query: null, open: false, ct).ConfigureAwait(false);
        RenderFragment keyboard = NoeFragments.Component<KeyboardMapModal>();

        string? paneLoader = route.PaneTab is not null && main.StatusCode == 200
            ? "/frag" + route.Path + "?open=1" + (route.ThreadId is { } id ? "&threadId=" + Uri.EscapeDataString(id) : string.Empty)
            : null;

        RenderFragment overlays = builder =>
        {
            builder.AddContent(0, drawer);
            builder.AddContent(1, palette);
            builder.AddContent(2, keyboard);
            if (paneLoader is not null)
            {
                // Full-page twin of a pane fragment: fill and open #pane once Datastar is up.
                builder.OpenElement(3, "div");
                builder.AddAttribute(4, "hidden", true);
                builder.AddAttribute(5, "data-noe-pane-loader", string.Empty);
                builder.AddAttribute(6, "data-init", $"@get('{paneLoader}')");
                builder.CloseElement();
            }
        };

        return new NoeAppPageModel(
            main,
            viewer.Theme,
            cid,
            rev,
            shell.WorkspaceName,
            InitialSignals(viewer.Theme, rev, shell.OpenNeedsYouCount),
            ComposeSidebar(shell, route, viewer),
            overlays);
    }

    public async ValueTask<NoeMainModel> ComposeMainAsync(NoeAppRoute route, ViewerContext viewer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(route);
        ArgumentNullException.ThrowIfNull(viewer);
        WorkspaceId ws = viewer.WorkspaceId;
        DateTimeOffset now = timeProvider.GetUtcNow();

        switch (route.Kind)
        {
            case NoeAppPageKind.Home:
            case NoeAppPageKind.NeedsYou:
                return await ComposeHomeAsync(route, viewer, ct).ConfigureAwait(false);

            case NoeAppPageKind.Project:
            case NoeAppPageKind.Thread:
                return await ComposeChatAsync(route, viewer, ct).ConfigureAwait(false);

            case NoeAppPageKind.Recoverability:
            case NoeAppPageKind.Sandboxes:
            {
                SandboxesPageProjection projection = await reader.GetSandboxesPageAsync(ws, ct).ConfigureAwait(false);
                IReadOnlyList<RecoverabilityTileProjection> tiles = await reader.GetRecoverabilityTilesAsync(ws, ct).ConfigureAwait(false);
                return new NoeMainModel(route, "Machines & Mesh", NoeFragments.Component<SandboxesMeshView>(
                    (nameof(SandboxesMeshView.Projection), projection),
                    (nameof(SandboxesMeshView.MeshPeers), Rich?.GetMeshPeers()),
                    (nameof(SandboxesMeshView.CostBreakdown), Rich?.GetSandboxCostBreakdown()),
                    (nameof(SandboxesMeshView.RecoverabilityTiles), tiles),
                    (nameof(SandboxesMeshView.ActiveTab), route.Kind == NoeAppPageKind.Recoverability ? "recoverability" : route.Tab),
                    (nameof(SandboxesMeshView.ReferenceTime), (DateTimeOffset?)now)));
            }

            case NoeAppPageKind.Events:
            {
                ProjectBotSummary? project = await projects.FindBySlugAsync(ws, route.Get("project"), ct).ConfigureAwait(false);
                EventsPageProjection projection = await reader.GetEventsPageAsync(ws, project?.ProjectId, ct).ConfigureAwait(false);
                return new NoeMainModel(route, "Events & Webhooks", NoeFragments.Component<EventsWebhooksView>(
                    (nameof(EventsWebhooksView.Projection), projection),
                    (nameof(EventsWebhooksView.HandlerDetails), Rich?.GetEventHandlerDetails()),
                    (nameof(EventsWebhooksView.Deliveries), Rich?.GetWebhookDeliveries()),
                    (nameof(EventsWebhooksView.ReplayTrace), Rich?.GetEventReplayTrace()),
                    (nameof(EventsWebhooksView.ActiveTab), route.Tab),
                    (nameof(EventsWebhooksView.SelectedHandlerId), route.Get("handler")),
                    (nameof(EventsWebhooksView.SelectedDeliveryId), route.Get("deliveryId")),
                    (nameof(EventsWebhooksView.SelectedRunId), route.Get("runId")),
                    (nameof(EventsWebhooksView.ProjectSlug), project?.Slug)));
            }

            case NoeAppPageKind.EventDebugger:
            {
                EventsPageProjection projection = await reader.GetEventsPageAsync(ws, null, ct).ConfigureAwait(false);
                return new NoeMainModel(route, "Event debugger", NoeFragments.Component<EventDebuggerView>(
                    (nameof(EventDebuggerView.Handlers), projection.Handlers),
                    (nameof(EventDebuggerView.HandlerDetails), Rich?.GetEventHandlerDetails()),
                    (nameof(EventDebuggerView.Deliveries), Rich?.GetWebhookDeliveries()),
                    (nameof(EventDebuggerView.RecentEvents), projection.RecentEvents),
                    (nameof(EventDebuggerView.Trace), Rich?.GetEventReplayTrace()),
                    (nameof(EventDebuggerView.SelectedHandlerId), route.Get("handler")),
                    (nameof(EventDebuggerView.SelectedDeliveryId), route.Get("deliveryId")),
                    (nameof(EventDebuggerView.SelectedRunId), route.Get("runId"))));
            }

            case NoeAppPageKind.Settings:
            {
                SettingsPageProjection settings = await reader.GetSettingsPageAsync(ws, ct).ConfigureAwait(false);
                return new NoeMainModel(route, "Settings", NoeFragments.Component<SettingsHubView>(
                    (nameof(SettingsHubView.ActiveTab), route.Tab),
                    (nameof(SettingsHubView.Settings), settings),
                    (nameof(SettingsHubView.WorkspaceDetail), Rich?.GetWorkspaceDetail()),
                    (nameof(SettingsHubView.MeshPeers), Rich?.GetMeshPeers()),
                    (nameof(SettingsHubView.Viewer), viewer)));
            }

            case NoeAppPageKind.Analytics:
            {
                AnalyticsPageProjection projection = await reader.GetAnalyticsPageAsync(ws, now.AddDays(-14), now, ct).ConfigureAwait(false);
                IReadOnlyList<AuditEntryProjection> audit = await reader.GetAuditEntriesAsync(ws, 200, ct).ConfigureAwait(false);
                return new NoeMainModel(route, "Analytics", NoeFragments.Component<AnalyticsAuditView>(
                    (nameof(AnalyticsAuditView.Projection), projection),
                    (nameof(AnalyticsAuditView.Detail), Rich?.GetAnalyticsDetail()),
                    (nameof(AnalyticsAuditView.AuditEntries), audit),
                    (nameof(AnalyticsAuditView.ActiveTab), route.Tab),
                    (nameof(AnalyticsAuditView.ActorFilter), route.Get("actor")),
                    (nameof(AnalyticsAuditView.ProjectFilter), route.Get("project")),
                    (nameof(AnalyticsAuditView.KindFilter), route.Get("kind")),
                    (nameof(AnalyticsAuditView.ReferenceTime), (DateTimeOffset?)now)));
            }

            case NoeAppPageKind.Audit:
            {
                IReadOnlyList<AuditEntryProjection> audit = await reader.GetAuditEntriesAsync(ws, 200, ct).ConfigureAwait(false);
                return new NoeMainModel(route, "Audit", NoeFragments.Component<AuditFeedView>(
                    (nameof(AuditFeedView.Entries), audit),
                    (nameof(AuditFeedView.ActorFilter), route.Get("actor")),
                    (nameof(AuditFeedView.ProjectFilter), route.Get("project")),
                    (nameof(AuditFeedView.KindFilter), route.Get("kind")),
                    (nameof(AuditFeedView.Embedded), false),
                    (nameof(AuditFeedView.ReferenceTime), (DateTimeOffset?)now),
                    (nameof(AuditFeedView.BaseHref), "/audit"),
                    (nameof(AuditFeedView.FragEndpoint), "/frag/audit")));
            }

            case NoeAppPageKind.Onboarding:
            {
                int step = Math.Clamp(route.GetInt("step") ?? 1, 1, OnboardingCatalog.TotalSteps);
                return new NoeMainModel(route, "Onboarding", NoeFragments.Component<OnboardingWizardView>(
                    (nameof(OnboardingWizardView.Step), step),
                    (nameof(OnboardingWizardView.Theme), viewer.Theme),
                    (nameof(OnboardingWizardView.Readiness), Rich?.GetOnboardingReadiness() ?? new OnboardingReadiness()),
                    (nameof(OnboardingWizardView.AvailableRepositories), reader is ISeededDemoMutator ? OnboardingCatalog.DefaultRepositories : Array.Empty<string>()),
                    (nameof(OnboardingWizardView.SelectedProjectSlug), reader is ISeededDemoMutator ? "noe" : null),
                    (nameof(OnboardingWizardView.SelectedRepository), reader is ISeededDemoMutator ? OnboardingCatalog.DefaultRepositories[0] : string.Empty)));
            }

            default:
                return NotFound(route, "Page not found", "This page does not exist.");
        }
    }

    public RenderFragment ComposeSidebar(ShellProjection shell, NoeAppRoute route, ViewerContext viewer) =>
        NoeFragments.Component<SidebarFragment>(
            (nameof(SidebarFragment.Shell), shell),
            (nameof(NoeSidebar.ShowSignOut), reader is not ISeededDemoMutator),
            (nameof(SidebarFragment.ActivePath), route.Path),
            (nameof(SidebarFragment.ActiveProjectSlug), route.ProjectSlug),
            (nameof(SidebarFragment.ActiveThreadId), route.ThreadId),
            (nameof(SidebarFragment.Threads), Rich?.GetThreadNavItems()),
            (nameof(SidebarFragment.Viewer), viewer),
            (nameof(SidebarFragment.ConnectionHealthy), (bool?)true));

    /// <param name="preserveOpenState">Live re-renders must not close a drawer the user opened (or open one they closed).</param>
    public RenderFragment ComposeNeedsYouDrawer(ShellProjection shell, ViewerContext viewer, string filter, bool open, bool preserveOpenState)
    {
        IReadOnlyList<NeedsYouSummary> items = shell.Sidebar.NeedsYou;
        Dictionary<RequestId, SeededNeedsYouMeta> meta = [];
        if (Rich is { } rich)
        {
            foreach (NeedsYouSummary item in items)
            {
                if (rich.GetNeedsYouMeta(item.RequestId) is { } m)
                    meta[item.RequestId] = m;
            }
        }

        Dictionary<string, string> accents = shell.Sidebar.Projects
            .GroupBy(static p => p.Slug, StringComparer.Ordinal)
            .ToDictionary(static g => g.Key, static g => g.First().AccentColor, StringComparer.Ordinal);

        return NoeFragments.Component<NeedsYouDrawerFragment>(
            (nameof(NeedsYouDrawerFragment.Items), items),
            (nameof(NeedsYouDrawerFragment.MetaByRequest), meta),
            (nameof(NeedsYouDrawerFragment.AccentByProjectSlug), accents),
            (nameof(NeedsYouDrawerFragment.Filter), NormalizeFilter(filter)),
            (nameof(NeedsYouDrawerFragment.Viewer), viewer),
            (nameof(NeedsYouDrawerFragment.Open), open),
            ("data-preserve-attr", preserveOpenState ? "open data-open" : null));
    }

    public ValueTask<RenderFragment> ComposeNeedsYouDrawerAsync(ViewerContext viewer, string? filter, bool open, bool preserveOpenState, CancellationToken ct) =>
        ComposeNeedsYouDrawerAsync(viewer, filter, open, preserveOpenState, cid: null, ct);

    /// <param name="cid">The tab the drawer is rendered for: its filter clicks carry it (see <see cref="QualifyNeedsYouDrawerAsync"/>).</param>
    public async ValueTask<RenderFragment> ComposeNeedsYouDrawerAsync(
        ViewerContext viewer, string? filter, bool open, bool preserveOpenState, string? cid, CancellationToken ct)
    {
        ShellProjection shell = await reader.GetShellAsync(viewer.WorkspaceId, ct).ConfigureAwait(false);
        RenderFragment drawer = ComposeNeedsYouDrawer(shell, viewer, filter ?? "all", open, preserveOpenState);
        return await QualifyNeedsYouDrawerAsync(drawer, cid, ct).ConfigureAwait(false);
    }

    private static readonly string[] NeedsYouFilters = ["all", "unclaimed", "mine", "resolved"];

    /// <summary>
    /// Adds the tab's <paramref name="cid"/> to the drawer's filter clicks (<c>/frag/needs-you?filter=…&amp;cid=…</c>) so
    /// the server can remember the tab's selection for live updates and fat morphs. An invalid or missing cid leaves the
    /// drawer unchanged.
    /// </summary>
    public async ValueTask<RenderFragment> QualifyNeedsYouDrawerAsync(RenderFragment drawer, string? cid, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(drawer);
        if (!NoeConnectionIds.IsValid(cid))
            return drawer;

        // NeedsYouDrawerFragment builds its filter URLs internally: qualify exactly those URLs in the rendered markup.
        StringBuilder buffer = await RenderToBufferAsync(drawer, ct).ConfigureAwait(false);
        foreach (string filter in NeedsYouFilters)
        {
            string url = "/frag/needs-you?filter=" + filter;
            string qualified = url + "&amp;cid=" + cid;
            buffer.Replace(url + "\"", qualified + "\"");
            buffer.Replace(url + "&#x27;", qualified + "&#x27;");
        }

        string markup = buffer.ToString();
        return builder => builder.AddMarkupContent(0, markup);
    }

    private async ValueTask<StringBuilder> RenderToBufferAsync(RenderFragment content, CancellationToken ct)
    {
        using var html = new StringWriter(CultureInfo.InvariantCulture);
        var parameters = ParameterView.FromDictionary(new Dictionary<string, object?> { [nameof(FragmentHost.ChildContent)] = content });
        await services.GetRequiredService<IRazorFragmentRenderer>().RenderAsync<FragmentHost>(html, parameters, ct).ConfigureAwait(false);
        return html.GetStringBuilder();
    }

    public async ValueTask<RenderFragment> ComposePaletteAsync(WorkspaceId workspaceId, string? query, bool open, CancellationToken ct)
    {
        string q = query?.Trim() ?? string.Empty;
        if (q.Length > 200)
            q = q[..200];

        IReadOnlyList<CommandPaletteItem> items = await reader.SearchCommandPaletteAsync(workspaceId, q, 50, ct).ConfigureAwait(false);
        return NoeFragments.Component<CommandPaletteOverlay>(
            (nameof(CommandPaletteOverlay.Items), items),
            (nameof(CommandPaletteOverlay.Query), q.Length == 0 ? null : q),
            (nameof(CommandPaletteOverlay.Open), open));
    }

    /// <summary>The side pane (<c>#pane</c>) of a project's thread, or <see langword="null"/> for an unknown project.</summary>
    /// <param name="autoOpen">Opens the popover after the patch (full-page twin); clicks open it natively.</param>
    /// <param name="pow">Renders this proof of work (a revision the caller already located in the thread) instead of the thread's latest.</param>
    public async ValueTask<RenderFragment?> ComposePaneAsync(
        string projectSlug,
        string? tab,
        string? threadId,
        ViewerContext viewer,
        bool autoOpen,
        CancellationToken ct,
        PowSummary? pow = null)
    {
        ProjectBotSummary? project = await projects.FindBySlugAsync(viewer.WorkspaceId, projectSlug, ct).ConfigureAwait(false);
        if (project is null)
            return null;

        ThreadId thread = project.BotThreadId;
        if (threadId is not null && !ThreadId.TryParse(threadId, out thread))
            return null;
        ChatPageProjection? chat = await reader.GetChatPageAsync(project.ProjectId, thread, null, 50, ct).ConfigureAwait(false);
        if (chat is null || chat.ProjectId != project.ProjectId || chat.ThreadId != thread)
            return null;

        SidePaneProjection? sidePane = chat.SidePane;
        if (pow is not null)
        {
            sidePane = sidePane is null
                ? new SidePaneProjection(SidePaneTabs.Diffs, chat.Title, pow, [], chat.Crew, chat.Revision)
                : sidePane with { Pow = pow };
        }

        var member = chat.Crew.FirstOrDefault(m => m.ThreadId == thread);
        var transcript = new PaneThreadContext(thread, chat.Title, ProjectionViewModelMapper.ToBotStatus(chat.Status),
            member?.Model ?? project.Name, chat.OwnerEpoch,
            Specialist: member is null ? null : ProjectionViewModelMapper.ToSpecialistRole(member.Role),
            IsTakenOver: demo.IsTakenOver(thread, out _),
            Messages: chat.Blocks.Select(static b => ProjectionViewModelMapper.ToMessageModel(b)).ToArray());
        var detail = Rich?.GetSidePaneDetail(thread);
        if (detail?.Terminal is { ReadOnly: false } session && services.GetService<PtyTicketOptions>()?.ForceReadOnly == true)
            detail = detail with { Terminal = session with { ReadOnly = true } };
        var terminalState = detail?.Terminal is { } terminal && SidePaneTabs.Normalize(tab) == SidePaneTabs.Terminal
            ? (await FindSandboxAsync(viewer.WorkspaceId, terminal.SandboxId, ct).ConfigureAwait(false))?.State
            : null;
        RenderFragment pane = NoeFragments.Component<SidePaneContainer>(
            (nameof(SidePaneContainer.ThreadContext), transcript),
            (nameof(SidePaneContainer.Swarm), chat.Swarms.FirstOrDefault()),
            (nameof(SidePaneContainer.PaneId), "pane"),
            (nameof(SidePaneContainer.ProjectSlug), project.Slug),
            (nameof(SidePaneContainer.ThreadId), thread),
            (nameof(SidePaneContainer.ActiveTab), SidePaneTabs.Normalize(tab)),
            (nameof(SidePaneContainer.Open), true),
            (nameof(SidePaneContainer.Projection), sidePane),
            (nameof(SidePaneContainer.Detail), detail),
            (nameof(SidePaneContainer.TerminalSandboxState), terminalState ?? SandboxState.Stopped),
            (nameof(SidePaneContainer.ViewerRole), viewer.Role),
            (nameof(SidePaneContainer.IsOwner), viewer.Role == WorkspaceRole.Owner),
            ("data-init", autoOpen ? "el.matches(':popover-open') || el.showPopover()" : null));

        if (threadId is null)
            return pane;

        // SidePaneContainer builds its tab links internally. Qualify only its unscoped tab URLs.
        StringBuilder buffer = await RenderToBufferAsync(pane, ct).ConfigureAwait(false);
        foreach (var item in SidePaneTabs.All)
        {
            string url = $"/p/{Uri.EscapeDataString(project.Slug)}/pane/{item.Id}";
            string selected = url + "?threadId=" + Uri.EscapeDataString(thread.Value);
            buffer.Replace(url + "\"", selected + "\"");
            buffer.Replace(url + "&#x27;", selected + "&#x27;");
        }
        string markup = buffer.ToString();
        return builder => builder.AddMarkupContent(0, markup);
    }

    /// <summary>The DOM id prefix of message rows rendered in the side pane's transcript.</summary>
    public const string PaneIdPrefix = "pane-";

    /// <param name="pane">The page is for the side pane's transcript (its "load earlier" link keeps targeting the pane).</param>
    internal static RenderFragment History(ChatPageProjection chat, int limit, bool pane = false) => builder =>
    {
        if (chat.HasMoreHistory && chat.Blocks.Count > 0)
        {
            string url = FormattableString.Invariant($"/frag/threads/{Uri.EscapeDataString(chat.ThreadId.Value)}/history?before={chat.Blocks[0].Seq}&limit={limit}")
                + (pane ? "&target=pane" : string.Empty);
            builder.OpenElement(0, "button");
            builder.AddAttribute(1, "type", "button");
            builder.AddAttribute(2, "data-on:click", $"@get('{url}')");
            builder.AddContent(3, "Load earlier messages");
            builder.CloseElement();
        }
        foreach (var block in chat.Blocks)
        {
            // Pane transcripts prefix their ids so they never duplicate the main conversation's #msg-*/#blk-* ids.
            builder.AddContent(4, NoeFragments.Component<NoeMessageRow>(
                (nameof(NoeMessageRow.Model), ProjectionViewModelMapper.ToMessageModel(block)),
                (nameof(NoeMessageRow.IdPrefix), pane ? PaneIdPrefix : string.Empty),
                ("data-seq", block.Seq.ToString(CultureInfo.InvariantCulture))));
        }
    };

    public static NoeMainModel NotFound(NoeAppRoute route, string title, string body) =>
        new(route, title, builder =>
        {
            builder.OpenElement(0, "section");
            builder.AddAttribute(1, "class", "noe-page");
            builder.AddAttribute(2, "data-not-found", string.Empty);
            builder.OpenComponent<NoeEmptyState>(3);
            builder.AddComponentParameter(4, nameof(NoeEmptyState.Icon), "alert-triangle");
            builder.AddComponentParameter(5, nameof(NoeEmptyState.Title), title);
            builder.AddComponentParameter(6, nameof(NoeEmptyState.Body), body);
            builder.AddComponentParameter(7, nameof(NoeEmptyState.ActionLabel), "Back to Home");
            builder.AddComponentParameter(8, nameof(NoeEmptyState.ActionHref), "/");
            builder.CloseComponent();
            builder.CloseElement();
        }, StatusCode: 404);

    private async ValueTask<NoeMainModel> ComposeHomeAsync(NoeAppRoute route, ViewerContext viewer, CancellationToken ct)
    {
        ShellProjection shell = await reader.GetShellAsync(viewer.WorkspaceId, ct).ConfigureAwait(false);
        List<SwarmSummary> swarms = [];
        Dictionary<ProjectId, int> crew = [];
        Dictionary<ProjectId, string> stacks = [];
        Dictionary<ProjectId, decimal> cost = [];
        Dictionary<ProjectId, long> tokens = [];

        foreach (ProjectBotSummary project in shell.Sidebar.Projects)
        {
            ChatPageProjection? chat = await reader.GetChatPageAsync(project.ProjectId, project.BotThreadId, null, 1, ct).ConfigureAwait(false);
            if (chat is not null)
            {
                swarms.AddRange(chat.Swarms);
                crew[project.ProjectId] = chat.Crew.Count;
                if (chat.Swarms.Count > 0)
                {
                    cost[project.ProjectId] = chat.Swarms.Sum(static s => s.EstimatedCostUsd);
                    tokens[project.ProjectId] = chat.Swarms.Sum(static s => s.TokensUsed);
                }
            }

            if (Rich?.GetChatEnrichment(project.BotThreadId) is { StackTotal: > 1 } enrichment)
                stacks[project.ProjectId] = $"{enrichment.StackIndex}/{enrichment.StackTotal}";
        }

        Dictionary<RequestId, SeededNeedsYouMeta> meta = [];
        if (Rich is { } rich)
        {
            foreach (NeedsYouSummary item in shell.Sidebar.NeedsYou)
            {
                if (rich.GetNeedsYouMeta(item.RequestId) is { } m)
                    meta[item.RequestId] = m;
            }
        }

        return new NoeMainModel(route, route.Kind == NoeAppPageKind.NeedsYou ? "Needs you" : "Home", NoeFragments.Component<HomeView>(
            (nameof(HomeView.Shell), shell),
            (nameof(HomeView.CanCreate), reader is not ISeededDemoMutator && viewer.Role != WorkspaceRole.Viewer),
            (nameof(HomeView.Viewer), viewer),
            (nameof(HomeView.ActiveSwarms), swarms),
            (nameof(HomeView.CrewCountByProject), crew),
            (nameof(HomeView.StackLabelByProject), stacks),
            (nameof(HomeView.CostUsdByProject), cost),
            (nameof(HomeView.TokensByProject), tokens),
            (nameof(HomeView.NeedsYouMeta), meta)));
    }

    private async ValueTask<SandboxSummaryProjection?> FindSandboxAsync(WorkspaceId workspace, SandboxId id, CancellationToken ct)
    {
        var page = await reader.GetSandboxesPageAsync(workspace, ct).ConfigureAwait(false);
        return page.Sandboxes.FirstOrDefault(s => s.SandboxId == id);
    }

    // The shared transcript excludes private drafts. Read only this viewer's queue for the authorized thread.
    private string? ReadQueuedDrafts(ViewerContext viewer, ThreadId thread)
    {
        if (reader is not SqliteNoeProjectionReader)
            return null;

        using var db = services.GetRequiredService<SqliteLiveWorkspaceStore>().Open();
        var drafts = db.Query("""
            SELECT coalesce(client_command_id, message_id), message_id, markdown, kind FROM app_messages
            WHERE workspace_id=$0 AND thread_id=$1 AND author_id=$2 AND status='queued' ORDER BY seq
            """, row => new
            {
                clientCommandId = row.GetString(0),
                messageId = row.GetString(1),
                text = row.GetString(2),
                aside = row.GetString(3) == "aside"
            }, viewer.WorkspaceId.Value, thread.Value, viewer.UserId.Value);
        return JsonSerializer.Serialize(drafts);
    }

    private async ValueTask<NoeMainModel> ComposeChatAsync(NoeAppRoute route, ViewerContext viewer, CancellationToken ct)
    {
        ProjectBotSummary? project = await projects.FindBySlugAsync(viewer.WorkspaceId, route.ProjectSlug, ct).ConfigureAwait(false);
        if (project is null)
            return NotFound(route, "Project not found", $"No Project Bot named '{route.ProjectSlug}' in this workspace.");

        ThreadId thread = project.BotThreadId;
        if (route.Kind == NoeAppPageKind.Thread)
        {
            if (!ThreadId.TryParse(route.ThreadId, out var requested))
                return NotFound(route, "Thread not found", "That thread id is not valid.");
            thread = requested;
        }

        ChatPageProjection? chat = await reader.GetChatPageAsync(project.ProjectId, thread, null, 100, ct).ConfigureAwait(false);
        if (chat is null)
            return NotFound(route, "Thread not found", $"No thread '{thread.Value}' in {project.Name}.");

        SeededChatEnrichment? enrichment = Rich?.GetChatEnrichment(thread);
        SeededSidePaneDetail? pane = Rich?.GetSidePaneDetail(thread);
        IReadOnlyList<PresenceMember> presence = await reader.GetPresenceAsync(viewer.WorkspaceId, project.ProjectId, ct).ConfigureAwait(false);
        bool takenOver = demo.IsTakenOver(thread, out UserId holder) && holder == viewer.UserId;
        bool sleeping = false;
        if (enrichment?.Wake is { SandboxId: { } sandboxId } wake)
        {
            var sandbox = await FindSandboxAsync(viewer.WorkspaceId, sandboxId, ct).ConfigureAwait(false);
            sleeping = sandbox?.State == SandboxState.Sleeping;
            bool waking = sandbox?.State is SandboxState.Waking or SandboxState.Starting or SandboxState.Provisioning;
            enrichment = enrichment with
            {
                Wake = wake with
                {
                    IsWaking = waking,
                    StageLabel = waking && !wake.IsWaking ? "Waking sandbox" : wake.StageLabel,
                    ElapsedSeconds = waking && !wake.IsWaking ? 0 : wake.ElapsedSeconds
                }
            };
        }
        bool specialist = thread != project.BotThreadId;
        string title = specialist ? chat.Title : project.Name;
        Dictionary<RequestId, SeededNeedsYouMeta>? needsYouMeta = null;
        if (Rich is { } rich && enrichment?.NeedsYouItems is { Count: > 0 } nyItems)
        {
            needsYouMeta = [];
            foreach (NeedsYouSummary item in nyItems)
            {
                if (rich.GetNeedsYouMeta(item.RequestId) is { } m)
                    needsYouMeta[item.RequestId] = m;
            }
        }

        // ThreadView forwards unmatched parameters to its ProjectChatView.
        string? queuedDrafts = ReadQueuedDrafts(viewer, thread);
        RenderFragment content = specialist
            ? NoeFragments.Component<ThreadView>(
                (nameof(ThreadView.Chat), chat),
                (nameof(ProjectChatView.QueuedDraftsJson), queuedDrafts),
                (nameof(ThreadView.Enrichment), enrichment),
                (nameof(ThreadView.WorkspaceSlug), options.Value.WorkspaceSlug),
                (nameof(ThreadView.ProjectName), project.Name),
                (nameof(ThreadView.ParentBotName), project.Name),
                (nameof(ThreadView.ParentBotHref), $"/p/{Uri.EscapeDataString(project.Slug)}"),
                (nameof(ThreadView.Presence), presence),
                (nameof(ThreadView.DriveDocs), pane?.DriveDocs),
                (nameof(ThreadView.LibraryPages), pane?.LibraryPages),
                (nameof(ThreadView.NeedsYouMeta), needsYouMeta),
                (nameof(ThreadView.Viewer), viewer),
                (nameof(ThreadView.OpenNeedsYouCount), project.OpenNeedsYouCount),
                (nameof(ThreadView.SandboxSleeping), sleeping),
                (nameof(ThreadView.ViewerHasTakenOver), takenOver))
            : NoeFragments.Component<ProjectChatView>(
                (nameof(ProjectChatView.Chat), chat),
                (nameof(ProjectChatView.QueuedDraftsJson), queuedDrafts),
                (nameof(ProjectChatView.Enrichment), enrichment),
                (nameof(ProjectChatView.WorkspaceSlug), options.Value.WorkspaceSlug),
                (nameof(ProjectChatView.ProjectName), project.Name),
                (nameof(ProjectChatView.Presence), presence),
                (nameof(ProjectChatView.DriveDocs), pane?.DriveDocs),
                (nameof(ProjectChatView.LibraryPages), pane?.LibraryPages),
                (nameof(ProjectChatView.NeedsYouMeta), needsYouMeta),
                (nameof(ProjectChatView.Viewer), viewer),
                (nameof(ProjectChatView.OpenNeedsYouCount), project.OpenNeedsYouCount),
                (nameof(ProjectChatView.SandboxSleeping), sleeping),
                (nameof(ProjectChatView.ViewerHasTakenOver), takenOver));

        return new NoeMainModel(route, title, content, ProjectId: project.ProjectId, ThreadId: thread);
    }

    private static string NormalizeFilter(string? filter) => filter is "unclaimed" or "mine" or "resolved" ? filter : "all";

    private static string InitialSignals(string theme, long? rev, int openNeedsYou)
    {
        byte[] json = NoeStreamDom.WriteSignals(w =>
        {
            w.WriteNumber("_hb", 0);
            w.WriteString("_theme", theme);
            w.WriteString("_conn", "live");
            w.WriteBoolean("_resync", false);
            if (rev is { } known)
                w.WriteNumber("_rev", known);
            w.WriteStartObject("_swarm");
            w.WriteEndObject();
            w.WriteStartObject("_presence");
            w.WriteEndObject();
            w.WriteStartObject("_turn");
            w.WriteEndObject();
            w.WriteStartObject("_needsYou");
            w.WriteNumber("open", openNeedsYou);
            w.WriteEndObject();
        });
        return System.Text.Encoding.UTF8.GetString(json);
    }
}

/// <summary>Builds component <see cref="RenderFragment"/>s; <see langword="null"/> parameter values keep the component default.</summary>
public static class NoeFragments
{
    public static RenderFragment Component<TComponent>(params (string Name, object? Value)[] parameters)
        where TComponent : IComponent
    {
        ArgumentNullException.ThrowIfNull(parameters);
        return builder =>
        {
            builder.OpenComponent<TComponent>(0);
            foreach ((string name, object? value) in parameters)
            {
                // One sequence number for the whole run (like @attributes splatting): static renders never diff.
                if (value is not null)
                    builder.AddComponentParameter(1, name, value);
            }

            builder.CloseComponent();
        };
    }
}
