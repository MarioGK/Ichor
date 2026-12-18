using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Options;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Web.Sse;

/// <summary>Who is on the other end of an SSE connection, and the topics they always receive.</summary>
public sealed record NoeSseViewer(WorkspaceId WorkspaceId, UserId UserId, TopicSet BaseTopics);

/// <summary>The resolved focus of a tab: the project/thread it shows and the full topic set to stream.</summary>
public sealed record NoeSseFocus(ProjectId? ProjectId, ThreadId? ThreadId, TopicSet Topics);

/// <summary>
/// Maps a request to a viewer and a focus command to topics. The default implementation is replaced once session
/// identity (host guards) and slug → id lookup exist.
/// </summary>
public interface INoeSseViewerResolver
{
    /// <summary>Returns <see langword="null"/> when the request has no usable viewer (answered with 401).</summary>
    ValueTask<NoeSseViewer?> ResolveAsync(HttpContext context, CancellationToken ct);

    ValueTask<NoeSseFocus> ResolveFocusAsync(NoeSseViewer viewer, UiFocusCommand command, CancellationToken ct);
}

/// <summary>Canonical stream topic keys (plan §5.8: <c>ws:{id}</c>, <c>project:{id}</c>, <c>thread:{id}</c>, <c>user:{id}</c>).</summary>
public static class NoeTopics
{
    public static TopicKey Workspace(WorkspaceId id) => new($"ws:{id.Value}");
    public static TopicKey Project(ProjectId id) => new($"project:{id.Value}");
    public static TopicKey Thread(ThreadId id) => new($"thread:{id.Value}");
    public static TopicKey User(UserId id) => new($"user:{id.Value}");
}

/// <summary>
/// Default resolver. Authenticated requests use the <see cref="ClaimTypes.NameIdentifier"/> (or <c>sub</c>) claim
/// and <see cref="NoeWebOptions.WorkspaceClaimType"/>; anonymous requests get the configured local viewer only when
/// <see cref="NoeWebOptions.AllowAnonymousLocalViewer"/> is set. Focus topics come from <c>projectId</c> and
/// <c>threadId</c> (a bare <c>projectSlug</c> is not resolved here).
/// </summary>
public sealed class DefaultNoeSseViewerResolver(IOptions<NoeWebOptions> options) : INoeSseViewerResolver
{
    public ValueTask<NoeSseViewer?> ResolveAsync(HttpContext context, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(context);
        NoeWebOptions o = options.Value;
        ClaimsPrincipal user = context.User;

        if (user.Identity?.IsAuthenticated == true)
        {
            string? userId = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
            string? workspaceId = user.FindFirstValue(o.WorkspaceClaimType) ?? o.LocalWorkspaceId;
            if (UserId.TryParse(userId, out var uid) && WorkspaceId.TryParse(workspaceId, out var wid))
                return ValueTask.FromResult<NoeSseViewer?>(Create(wid, uid));

            return ValueTask.FromResult<NoeSseViewer?>(null);
        }

        if (o.AllowAnonymousLocalViewer
            && UserId.TryParse(o.LocalUserId, out var localUser)
            && WorkspaceId.TryParse(o.LocalWorkspaceId, out var localWorkspace))
        {
            return ValueTask.FromResult<NoeSseViewer?>(Create(localWorkspace, localUser));
        }

        return ValueTask.FromResult<NoeSseViewer?>(null);
    }

    public ValueTask<NoeSseFocus> ResolveFocusAsync(NoeSseViewer viewer, UiFocusCommand command, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(viewer);
        ArgumentNullException.ThrowIfNull(command);

        ProjectId? projectId = ProjectId.TryParse(command.ProjectId, out var pid) ? pid : null;
        ThreadId? threadId = ThreadId.TryParse(command.ThreadId, out var tid) ? tid : null;

        TopicSet topics = viewer.BaseTopics;
        if (projectId is { } p)
            topics = topics.Union(TopicSet.From(NoeTopics.Project(p)));
        if (threadId is { } t)
            topics = topics.Union(TopicSet.From(NoeTopics.Thread(t)));

        return ValueTask.FromResult(new NoeSseFocus(projectId, threadId, topics));
    }

    private static NoeSseViewer Create(WorkspaceId workspaceId, UserId userId) =>
        new(workspaceId, userId, TopicSet.From(NoeTopics.Workspace(workspaceId), NoeTopics.User(userId)));
}
