using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Primitives;
using Noe.Web.Endpoints;
using Noe.Web.Pages.Host;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>
/// Production <see cref="INoeSseViewerResolver"/> (replaces U01b's default):
/// <list type="number">
/// <item>the viewer the host guards stored under <see cref="NoeWebStreamingOptions.ViewerItemKey"/> (a
/// <see cref="NoeSseViewer"/> or the validated <see cref="DeviceSession"/>), else the authenticated principal's claims;</item>
/// <item>otherwise, only when <see cref="NoeWebOptions.AllowAnonymousLocalViewer"/> is on, the demo viewer
/// (<see cref="NoeWebStreamingOptions.DemoUserId"/> in <see cref="NoeWebStreamingOptions.DemoWorkspaceId"/>).</item>
/// </list>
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
        if (ResolveIdentity(context) is not { } identity)
            return null;

        var (workspaceId, userId) = identity;
        TopicSet topics = BaseTopics(workspaceId, userId);
        if (context.Request.Path.Equals(NoeWebEndpoints.AppStreamPattern, StringComparison.Ordinal)
            && context.Request.Query["cid"].ToString() is { Length: > 0 } cid
            && NoeConnectionIds.IsValid(cid))
        {
            NoeTabFocus? focus = tabs.TryGet(cid, out NoeTabFocus known) ? known : await FromRefererAsync(context, workspaceId, cid, ct).ConfigureAwait(false);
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
            NoeAppRoute route = NoeAppRoute.TryParse(SplitPath(command.Path, out string? query), query, out NoeAppRoute parsed)
                ? parsed
                : NoeAppRoute.Home;
            tabs.Record(command.Cid, route, projectId, threadId);
        }

        // Rebuilt from the identity topics: the previous page's focus (carried in BaseTopics) must not stick.
        TopicSet topics = BaseTopics(viewer.WorkspaceId, viewer.UserId).Union(FocusTopics(projectId, threadId));
        return new NoeSseFocus(projectId, threadId, topics);
    }

    /// <summary>The (workspace, user) of a request, or <see langword="null"/> when it has no usable viewer.</summary>
    public (WorkspaceId WorkspaceId, UserId UserId)? ResolveIdentity(HttpContext context)
    {
        ArgumentNullException.ThrowIfNull(context);
        NoeWebOptions web = webOptions.Value;
        NoeWebStreamingOptions o = streamingOptions.Value;

        switch (context.Items.TryGetValue(o.ViewerItemKey, out object? item) ? item : null)
        {
            case NoeSseViewer viewer:
                return (viewer.WorkspaceId, viewer.UserId);
            case DeviceSession { RevokedAt: null } session:
                return WorkspaceId.TryParse(context.User.FindFirstValue(web.WorkspaceClaimType) ?? o.DemoWorkspaceId, out var sw)
                    ? (sw, session.UserId)
                    : null;
        }

        ClaimsPrincipal user = context.User;
        if (user.Identity?.IsAuthenticated == true)
        {
            string? userId = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
            string? workspaceId = user.FindFirstValue(web.WorkspaceClaimType) ?? o.DemoWorkspaceId;
            return UserId.TryParse(userId, out var uid) && WorkspaceId.TryParse(workspaceId, out var wid) ? (wid, uid) : null;
        }

        if (web.AllowAnonymousLocalViewer
            && UserId.TryParse(o.DemoUserId, out var demoUser)
            && WorkspaceId.TryParse(o.DemoWorkspaceId, out var demoWorkspace))
        {
            return (demoWorkspace, demoUser);
        }

        return null;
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

    private async ValueTask<NoeTabFocus?> FromRefererAsync(HttpContext context, WorkspaceId workspaceId, string cid, CancellationToken ct)
    {
        if (!Uri.TryCreate(context.Request.Headers.Referer.ToString(), UriKind.Absolute, out Uri? referer)
            || !string.Equals(referer.Authority, context.Request.Host.Value, StringComparison.OrdinalIgnoreCase)
            || !NoeAppRoute.TryParse(referer.AbsolutePath, referer.Query, out NoeAppRoute route))
        {
            return null;
        }

        var (projectId, threadId) = await projects.ResolveFocusAsync(workspaceId, route, ct).ConfigureAwait(false);
        tabs.Record(cid, route, projectId, threadId);
        return tabs.TryGet(cid, out NoeTabFocus focus) ? focus : null;
    }

    private static string? SplitPath(string? pathAndQuery, out string? query)
    {
        query = null;
        if (string.IsNullOrEmpty(pathAndQuery))
            return null;

        int q = pathAndQuery.IndexOf('?', StringComparison.Ordinal);
        if (q < 0)
            return pathAndQuery;

        query = pathAndQuery[q..];
        return pathAndQuery[..q];
    }
}
