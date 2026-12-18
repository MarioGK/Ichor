using System.Collections.Concurrent;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Host;

namespace Noe.Web.Streaming;

/// <summary>What a tab currently shows: its route plus the project/thread that route resolves to.</summary>
public sealed record NoeTabFocus(NoeAppRoute Route, ProjectId? ProjectId, ThreadId? ThreadId, DateTimeOffset UpdatedAt);

/// <summary>
/// Bounded map <c>cid → current route</c>. Fed by full-page renders (the page mints the tab's cid), by
/// <c>POST /cmd/ui/focus</c> (client navigation) and by the <c>/sse/app</c> request itself; read by the frame writer
/// (is this tab focused on the thread a token belongs to?) and the fat morph (which <c>#main</c> to re-render).
/// </summary>
public sealed class NoeTabRouteRegistry(TimeProvider timeProvider, IOptions<NoeWebStreamingOptions> options)
{
    private readonly ConcurrentDictionary<string, NoeTabFocus> _tabs = new(StringComparer.Ordinal);
    private int _writes;

    public int Count => _tabs.Count;

    public void Record(string cid, NoeAppRoute route, ProjectId? projectId, ThreadId? threadId)
    {
        ArgumentException.ThrowIfNullOrEmpty(cid);
        ArgumentNullException.ThrowIfNull(route);
        _tabs[cid] = new NoeTabFocus(route, projectId, threadId, timeProvider.GetUtcNow());
        if ((Interlocked.Increment(ref _writes) & 255) == 0 || _tabs.Count > options.Value.MaxTrackedTabs)
            Prune();
    }

    public bool TryGet(string? cid, out NoeTabFocus focus)
    {
        if (!string.IsNullOrEmpty(cid) && _tabs.TryGetValue(cid, out NoeTabFocus? found)
            && timeProvider.GetUtcNow() - found.UpdatedAt <= options.Value.TabRouteTtl)
        {
            focus = found;
            return true;
        }

        focus = null!;
        return false;
    }

    private void Prune()
    {
        NoeWebStreamingOptions o = options.Value;
        DateTimeOffset cutoff = timeProvider.GetUtcNow() - o.TabRouteTtl;
        foreach (var (cid, focus) in _tabs)
        {
            if (focus.UpdatedAt < cutoff)
                _tabs.TryRemove(new KeyValuePair<string, NoeTabFocus>(cid, focus));
        }

        int excess = _tabs.Count - o.MaxTrackedTabs;
        if (excess <= 0)
            return;

        foreach (var (cid, focus) in _tabs.OrderBy(static p => p.Value.UpdatedAt).Take(excess).ToArray())
            _tabs.TryRemove(new KeyValuePair<string, NoeTabFocus>(cid, focus));
    }
}

/// <summary>Project slug ↔ id ↔ Project Bot thread lookups over <see cref="INoeProjectionReader"/>.</summary>
public sealed class NoeProjectDirectory(INoeProjectionReader reader)
{
    public async ValueTask<ProjectBotSummary?> FindBySlugAsync(WorkspaceId workspaceId, string? slug, CancellationToken ct)
    {
        if (string.IsNullOrWhiteSpace(slug))
            return null;

        SidebarProjection sidebar = await reader.GetSidebarAsync(workspaceId, ct).ConfigureAwait(false);
        return sidebar.Projects.FirstOrDefault(p => string.Equals(p.Slug, slug, StringComparison.OrdinalIgnoreCase));
    }

    public async ValueTask<ProjectBotSummary?> FindByIdAsync(WorkspaceId workspaceId, ProjectId projectId, CancellationToken ct)
    {
        SidebarProjection sidebar = await reader.GetSidebarAsync(workspaceId, ct).ConfigureAwait(false);
        return sidebar.Projects.FirstOrDefault(p => p.ProjectId == projectId);
    }

    /// <summary>The project and thread a route shows (a project page shows its Project Bot thread).</summary>
    public async ValueTask<(ProjectId? ProjectId, ThreadId? ThreadId)> ResolveFocusAsync(
        WorkspaceId workspaceId,
        NoeAppRoute route,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(route);
        if (route.Kind is not (NoeAppPageKind.Project or NoeAppPageKind.Thread))
            return (null, null);

        ProjectBotSummary? project = await FindBySlugAsync(workspaceId, route.ProjectSlug, ct).ConfigureAwait(false);
        if (project is null)
            return (null, null);

        ThreadId thread = route.Kind == NoeAppPageKind.Thread && ThreadId.TryParse(route.ThreadId, out var tid) ? tid : project.BotThreadId;
        return (project.ProjectId, thread);
    }
}
