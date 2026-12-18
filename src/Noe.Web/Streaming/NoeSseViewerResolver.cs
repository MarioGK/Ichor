using System.Net;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Middleware;
using Noe.Web.Pages.Host;
using Noe.Web.Projections;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>
/// Production <see cref="INoeSseViewerResolver"/> (replaces U01b's default):
/// <list type="number">
/// <item>the viewer the host guards stored under <see cref="NoeWebStreamingOptions.ViewerItemKey"/> (a
/// <see cref="NoeSseViewer"/> or the validated <see cref="DeviceSession"/>), the workspace-bound principal the guards
/// resolved, else the authenticated principal's user and workspace claims;</item>
/// <item>otherwise, only when <see cref="NoeWebOptions.AllowAnonymousLocalViewer"/> is on, the demo viewer
/// (<see cref="NoeWebStreamingOptions.DemoUserId"/> in <see cref="NoeWebStreamingOptions.DemoWorkspaceId"/>).</item>
/// </list>
/// Outside the demo the viewer's role always comes from an authority (see <see cref="EvaluateAccessAsync"/>); a host
/// with neither guard-resolved principals nor an <see cref="IIdentitySessionService"/> serves no non-demo viewer.
/// Focus commands map <c>projectSlug</c> → <see cref="ProjectId"/> (and a project page to its Project Bot thread) through
/// <see cref="NoeProjectDirectory"/>. The tab's route is recorded in <see cref="NoeTabRouteRegistry"/>; for the
/// <c>/sse/app</c> request itself the initial focus comes from the route the page was rendered for (or the
/// same-origin <c>Referer</c>), so a freshly loaded <c>/p/noe</c> tab streams its thread without a focus round trip.
/// </summary>
public sealed class NoeSseViewerResolver(
    IOptions<NoeWebOptions> webOptions,
    IOptions<NoeWebStreamingOptions> streamingOptions,
    NoeProjectDirectory projects,
    NoeTabRouteRegistry tabs) : INoeSseViewerResolver
{
    public async ValueTask<NoeSseViewer?> ResolveAsync(HttpContext context, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        if (await ResolveAccessAsync(context, ct).ConfigureAwait(false) is not { } identity)
            return null;

        var (workspaceId, userId, _, _) = identity;
        TopicSet topics = BaseTopics(workspaceId, userId);
        if (context.Request.Path.Equals(NoeWebEndpoints.AppStreamPattern, StringComparison.Ordinal)
            && context.Request.Query["cid"].ToString() is { Length: > 0 } cid
            && NoeConnectionIds.IsValid(cid))
        {
            NoeTabFocus? focus = tabs.TryGet(userId, cid, out NoeTabFocus known)
                ? known
                : await FromRefererAsync(context, workspaceId, userId, cid, ct).ConfigureAwait(false);
            if (focus is not null)
                topics = topics.Union(FocusTopics(focus.ProjectId, focus.ThreadId));
        }

        return new NoeSseViewer(workspaceId, userId, topics);
    }

    public async ValueTask<NoeSseFocus> ResolveFocusAsync(NoeSseViewer viewer, UiFocusCommand command, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ArgumentNullException.ThrowIfNull(command);

        ProjectId? projectId = ProjectId.TryParse(command.ProjectId, out var pid) ? pid : null;
        ThreadId? threadId = ThreadId.TryParse(command.ThreadId, out var tid) ? tid : null;

        if (projectId is null && await projects.FindBySlugAsync(viewer.WorkspaceId, command.ProjectSlug, ct).ConfigureAwait(false) is { } project)
        {
            projectId = project.ProjectId;
            threadId ??= project.BotThreadId; // /p/{slug} shows the Project Bot thread
        }

        if (NoeConnectionIds.IsValid(command.Cid))
        {
            // The client reports path + search: the query (?tab=, ?page=, ?filter=…) is part of the route. A location
            // the app cannot route is never recorded as Home: the tab's stale route is invalidated instead.
            if (TryParseLocation(command.Path, out NoeAppRoute route))
                tabs.Record(viewer.UserId, command.Cid, route, projectId, threadId);
            else
                tabs.Clear(viewer.UserId, command.Cid);
        }

        // Rebuilt from the identity topics: the previous page's focus (carried in BaseTopics) must not stick.
        TopicSet topics = BaseTopics(viewer.WorkspaceId, viewer.UserId).Union(FocusTopics(projectId, threadId));
        return new NoeSseFocus(projectId, threadId, topics);
    }

    /// <summary>The (workspace, user) of a request, or <see langword="null"/> when it has no usable viewer.</summary>
    /// <remarks>
    /// The workspace comes from the host's workspace claim, else from the principal the host guards resolved for a
    /// workspace (<see cref="Principal.WorkspaceId"/>), else from a host-placed <see cref="NoeSseViewer"/>. Every source
    /// that is present must agree on the user; a claimed workspace that differs from the guard-bound one is not trusted
    /// for that binding (the membership is then looked up for the claimed workspace instead).
    /// </remarks>
    public (WorkspaceId WorkspaceId, UserId UserId)? ResolveIdentity(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        NoeWebOptions web = webOptions.Value;
        NoeWebStreamingOptions o = streamingOptions.Value;

        context.Items.TryGetValue(o.ViewerItemKey, out object? item);
        ClaimsPrincipal user = context.User;
        Principal? principal = context.GetNoePrincipal();
        DeviceSession? session = context.GetNoeSession() ?? item as DeviceSession;
        NoeSseViewer? viewer = item as NoeSseViewer;
        if (session?.RevokedAt is not null || principal is { Kind: not PrincipalKind.User })
            return null;

        if (user.Identity?.IsAuthenticated == true || principal is not null || session is not null || viewer is not null)
        {
            string? claim = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
            string? workspace = user.FindFirstValue(web.WorkspaceClaimType) ?? user.FindFirstValue("noe:workspace_id");
            UserId? trustedUser = principal?.UserId ?? session?.UserId ?? viewer?.UserId;
            WorkspaceId? bound = principal?.WorkspaceId is { } own && own != default ? own : null;
            if (!UserId.TryParse(claim ?? trustedUser?.Value, out var uid)
                || !WorkspaceId.TryParse(workspace ?? bound?.Value ?? viewer?.WorkspaceId.Value, out var wid)
                || (trustedUser is { } known && uid != known)
                || (session is not null && uid != session.UserId)
                || (viewer is not null && (uid != viewer.UserId || wid != viewer.WorkspaceId)))
                return null;
            return (wid, uid);
        }

        if (IsDemo(context) && UserId.TryParse(o.DemoUserId, out var demoUser)
            && WorkspaceId.TryParse(o.DemoWorkspaceId, out var demoWorkspace))
            return (demoWorkspace, demoUser);

        return null;
    }

    internal bool IsDemo(HttpContext context) =>
        (webOptions.Value.AllowAnonymousLocalViewer || context.IsNoeAnonymousDemo())
        && context.Connection.RemoteIpAddress is { } remote && IPAddress.IsLoopback(remote)
        && context.User.Identity?.IsAuthenticated != true && context.GetNoePrincipal() is null
        && context.GetNoeSession() is null && !context.Items.ContainsKey(streamingOptions.Value.ViewerItemKey);

    /// <summary>A verified viewer: <see cref="Actor"/> is bound to <see cref="WorkspaceId"/> with the role an authority confirmed.</summary>
    internal sealed record Access(WorkspaceId WorkspaceId, UserId UserId, Principal Actor, bool Demo);

    /// <summary>Why a request has no <see cref="Access"/>.</summary>
    internal enum AccessDenial
    {
        None,

        /// <summary>No usable identity (answer 401).</summary>
        Unauthenticated,

        /// <summary>An identity, but no active membership in the workspace (answer 403).</summary>
        Forbidden,

        /// <summary>
        /// An identity, but no authoritative, workspace-bound membership source to verify it against: neither a principal
        /// the host guards resolved for this workspace nor an <see cref="IIdentitySessionService"/> (answer 503).
        /// </summary>
        Unavailable,
    }

    internal readonly record struct AccessResult(Access? Access, AccessDenial Denial)
    {
        public static AccessResult Denied(AccessDenial denial) => new(null, denial);
    }

    internal async ValueTask<Access?> ResolveAccessAsync(HttpContext context, CancellationToken ct) =>
        (await EvaluateAccessAsync(context, ct).ConfigureAwait(false)).Access;

    /// <summary>
    /// Resolves the viewer and the role it holds in its workspace. Outside the loopback demo a role is only taken from an
    /// authority: the host guards' principal resolved for this very workspace
    /// (<see cref="IdentitySessionService.ResolvePrincipalAsync"/>), a live membership lookup through
    /// <see cref="IIdentitySessionService"/>, or a <see cref="NoeSseViewer"/> the host placed (read-only). Role claims on
    /// <see cref="HttpContext.User"/> never grant anything on their own.
    /// </summary>
    internal async ValueTask<AccessResult> EvaluateAccessAsync(HttpContext context, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        if (ResolveIdentity(context) is not { } identity)
            return AccessResult.Denied(AccessDenial.Unauthenticated);

        var (workspace, user) = identity;
        IServiceProvider services = context.RequestServices;
        bool demo = IsDemo(context);
        var seeded = services.GetService<INoeProjectionReader>() as SeededNoeProjectionReader;
        if (demo)
        {
            WorkspaceRole demoRole = seeded?.GetWorkspaceDetail().Members.FirstOrDefault(m => m.UserId == user)?.Role ?? WorkspaceRole.Viewer;
            if (!Enum.IsDefined(demoRole))
                return AccessResult.Denied(AccessDenial.Forbidden);
            var demoActor = new Principal(PrincipalKind.User, user, demoRole, WorkspaceId: workspace);
            return new AccessResult(new Access(workspace, user, demoActor, Demo: true), AccessDenial.None);
        }

        // The seeded projections only hold the demo workspace.
        if (seeded is not null && workspace.Value != streamingOptions.Value.DemoWorkspaceId)
            return AccessResult.Denied(AccessDenial.Forbidden);

        context.Items.TryGetValue(streamingOptions.Value.ViewerItemKey, out object? item);
        Principal? guarded = context.GetNoePrincipal();
        DeviceSession? session = context.GetNoeSession() ?? item as DeviceSession;
        Principal actor = guarded ?? (session is not null
            ? IdentitySessionService.ToPrincipal(session)
            : new Principal(PrincipalKind.User, user));
        if (actor.SessionId is null && context.User.Identity?.IsAuthenticated == true
            && SessionId.TryParse(context.User.FindFirstValue("noe:session_id"), out var sid))
            actor = actor with { SessionId = sid };

        WorkspaceRole? role;
        if (guarded is { WorkspaceId: { } bound, WorkspaceRole: { } boundRole } && bound == workspace && guarded.UserId == user)
        {
            // Resolved for this request and this workspace by NoeHostGuardsMiddleware from the identity store.
            role = boundRole;
        }
        else if (services.GetService<IIdentitySessionService>() is { } sessions)
        {
            // Strip any role or workspace the actor carried: they are about to be re-derived for this workspace.
            Principal lookup = actor with { WorkspaceRole = null, WorkspaceId = null };
            var members = await sessions.ListMembersAsync(lookup, workspace, ct).ConfigureAwait(false);
            if (members is not { IsSuccess: true })
                return AccessResult.Denied(members?.Error?.Code is NoeErrorCode.AuthorityUnavailable
                    ? AccessDenial.Unavailable
                    : AccessDenial.Forbidden);
            role = members.Value.FirstOrDefault(m => m.UserId == user && m.WorkspaceId == workspace && m.RemovedAt is null)?.Role;
        }
        else if (item is NoeSseViewer)
        {
            // A viewer the host itself placed for this workspace: read-only.
            role = WorkspaceRole.Viewer;
        }
        else
        {
            return AccessResult.Denied(AccessDenial.Unavailable);
        }

        return role is { } active && Enum.IsDefined(active)
            ? new AccessResult(new Access(workspace, user, actor with { WorkspaceId = workspace, WorkspaceRole = active }, Demo: false), AccessDenial.None)
            : AccessResult.Denied(AccessDenial.Forbidden);
    }

    public static TopicSet BaseTopics(WorkspaceId workspaceId, UserId userId) =>
        TopicSet.From(NoeTopics.Workspace(workspaceId), NoeTopics.User(userId));

    public static TopicSet FocusTopics(ProjectId? projectId, ThreadId? threadId) => (projectId, threadId) switch
    {
        ({ } p, { } t) => TopicSet.From(NoeTopics.Project(p), NoeTopics.Thread(t)),
        ({ } p, null) => TopicSet.From(NoeTopics.Project(p)),
        (null, { } t) => TopicSet.From(NoeTopics.Thread(t)),
        _ => TopicSet.Empty,
    };

    private async ValueTask<NoeTabFocus?> FromRefererAsync(HttpContext context, WorkspaceId workspaceId, UserId userId, string cid, CancellationToken ct)
    {
        if (!Uri.TryCreate(context.Request.Headers.Referer.ToString(), UriKind.Absolute, out Uri? referer)
            || !string.Equals(referer.Authority, context.Request.Host.Value, StringComparison.OrdinalIgnoreCase)
            || !NoeAppRoute.TryParse(referer.AbsolutePath, referer.Query, out NoeAppRoute route))
        {
            return null;
        }

        var (projectId, threadId) = await projects.ResolveFocusAsync(workspaceId, route, ct).ConfigureAwait(false);
        return tabs.Record(userId, cid, route, projectId, threadId) && tabs.TryGet(userId, cid, out NoeTabFocus focus) ? focus : null;
    }

    /// <summary>
    /// Parses an app-relative location (<c>/path?search#hash</c>) into its route, keeping the search. Absolute URLs,
    /// protocol-relative URLs and paths the app does not route are rejected.
    /// </summary>
    internal static bool TryParseLocation(string? location, out NoeAppRoute route)
    {
        route = NoeAppRoute.Home;
        if (string.IsNullOrEmpty(location) || location[0] != '/' || location.StartsWith("//", StringComparison.Ordinal))
            return false;

        int hash = location.IndexOf('#', StringComparison.Ordinal);
        if (hash >= 0)
            location = location[..hash];

        int q = location.IndexOf('?', StringComparison.Ordinal);
        string path = q < 0 ? location : location[..q];
        string? search = q < 0 ? null : location[q..];
        return NoeAppRoute.TryParse(path, search, out route);
    }
}
