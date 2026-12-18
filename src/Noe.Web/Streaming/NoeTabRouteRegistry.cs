using System.Collections.Concurrent;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Host;
using Noe.Web.Sse;

namespace Noe.Web.Streaming;

/// <summary>What a tab currently shows: its route plus the project/thread that route resolves to.</summary>
public sealed record NoeTabFocus(NoeAppRoute Route, ProjectId? ProjectId, ThreadId? ThreadId, DateTimeOffset UpdatedAt);

/// <summary>
/// Bounded map <c>(viewerId, cid) → current route</c>. Fed by full-page renders (the page mints the tab's cid), by
/// <c>POST /cmd/ui/focus</c> (client navigation) and by the <c>/sse/app</c> request itself; read by the frame writer
/// (is this tab focused on the thread a token belongs to?) and the fat morph (which <c>#main</c> to re-render).
/// Active SSE connections never expire their route while connected; only disconnected tabs expire past
/// <see cref="NoeWebStreamingOptions.TabRouteTtl"/> or are evicted past <see cref="NoeWebStreamingOptions.MaxTrackedTabs"/>.
/// </summary>
public sealed class NoeTabRouteRegistry(
    TimeProvider timeProvider,
    IOptions<NoeWebStreamingOptions> options,
    NoeSseConnectionRegistry? connections = null)
{
    private readonly ConcurrentDictionary<TabKey, NoeTabFocus> _tabs = new();
    private readonly ConcurrentDictionary<TabKey, byte> _activeTabs = new();
    private readonly ConcurrentDictionary<TabKey, string> _needsYouFilters = new();
    private int _writes;

    public int Count => _tabs.Count;

    public void Record(string cid, NoeAppRoute route, ProjectId? projectId, ThreadId? threadId) =>
        RecordCore(viewerScope: string.Empty, cid, route, projectId, threadId);

    /// <summary>Records a route scoped strictly to <paramref name="viewerId"/> and <paramref name="cid"/>.</summary>
    public void Record(UserId viewerId, string cid, NoeAppRoute route, ProjectId? projectId, ThreadId? threadId) =>
        RecordCore(viewerId.Value, cid, route, projectId, threadId);

    /// <summary>Marks a tab as actively connected so its route does not expire while idle on the same page.</summary>
    public void MarkConnected(string cid, UserId? viewerId = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(cid);
        _activeTabs[new TabKey(viewerId?.Value ?? string.Empty, cid)] = 0;
    }

    /// <summary>Marks a tab as disconnected so its route ages out after <see cref="NoeWebStreamingOptions.TabRouteTtl"/>.</summary>
    public void MarkDisconnected(string cid, UserId? viewerId = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(cid);
        var key = new TabKey(viewerId?.Value ?? string.Empty, cid);
        _activeTabs.TryRemove(key, out _);
        if (_tabs.TryGetValue(key, out NoeTabFocus? found))
            _tabs[key] = found with { UpdatedAt = timeProvider.GetUtcNow() };
    }

    /// <summary>Remembers the viewer's active Needs-you drawer filter so live SSE updates preserve it.</summary>
    public void SetNeedsYouFilter(string cid, string? filter, UserId? viewerId = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(cid);
        string normalized = filter is "unclaimed" or "mine" or "resolved" ? filter : "all";
        _needsYouFilters[new TabKey(viewerId?.Value ?? string.Empty, cid)] = normalized;
    }

    public string? GetNeedsYouFilter(UserId viewerId, string? cid)
    {
        if (string.IsNullOrEmpty(cid))
            return null;

        if (_needsYouFilters.TryGetValue(new TabKey(viewerId.Value, cid), out string? scoped))
            return scoped;

        return _needsYouFilters.TryGetValue(new TabKey(string.Empty, cid), out string? fallback) ? fallback : null;
    }

    public bool TryGet(string? cid, out NoeTabFocus focus)
    {
        if (!string.IsNullOrEmpty(cid))
        {
            var unscoped = new TabKey(string.Empty, cid);
            if (TryGetByKey(unscoped, out focus))
                return true;

            // If an active connection owns this cid, check its viewer-scoped entry too.
            if (connections?.GetActive(cid) is { } active
                && TryGetByKey(new TabKey(active.Viewer.UserId.Value, cid), out focus))
            {
                return true;
            }
        }

        focus = null!;
        return false;
    }

    /// <summary>Looks up a tab route scoped to <paramref name="viewerId"/>; never leaks another viewer's route.</summary>
    public bool TryGet(UserId viewerId, string? cid, out NoeTabFocus focus)
    {
        if (!string.IsNullOrEmpty(cid))
        {
            if (TryGetByKey(new TabKey(viewerId.Value, cid), out focus))
                return true;

            // Refuse fallback if another viewer explicitly owns a viewer-scoped entry for this cid.
            foreach (TabKey key in _tabs.Keys)
            {
                if (key.ViewerScope.Length > 0
                    && string.Equals(key.Cid, cid, StringComparison.Ordinal)
                    && !string.Equals(key.ViewerScope, viewerId.Value, StringComparison.Ordinal))
                {
                    focus = null!;
                    return false;
                }
            }

            // Fall back to unscoped entry (recorded by legacy callers) only if not bound to a different active viewer.
            NoeSseConnection? active = connections?.GetActive(cid);
            if ((active is null || active.Viewer.UserId == viewerId)
                && TryGetByKey(new TabKey(string.Empty, cid), out focus))
            {
                return true;
            }
        }

        focus = null!;
        return false;
    }

    private void RecordCore(string viewerScope, string cid, NoeAppRoute route, ProjectId? projectId, ThreadId? threadId)
    {
        ArgumentException.ThrowIfNullOrEmpty(cid);
        ArgumentNullException.ThrowIfNull(route);
        var key = new TabKey(viewerScope, cid);
        _tabs[key] = new NoeTabFocus(route, projectId, threadId, timeProvider.GetUtcNow());
        if (route.Get("filter") is { } filter)
            _needsYouFilters[key] = filter is "unclaimed" or "mine" or "resolved" ? filter : "all";

        if ((Interlocked.Increment(ref _writes) & 255) == 0 || _tabs.Count > options.Value.MaxTrackedTabs)
            Prune();
    }

    private bool TryGetByKey(TabKey key, out NoeTabFocus focus)
    {
        if (_tabs.TryGetValue(key, out NoeTabFocus? found)
            && (IsActive(key) || timeProvider.GetUtcNow() - found.UpdatedAt <= options.Value.TabRouteTtl))
        {
            focus = found;
            return true;
        }

        focus = null!;
        return false;
    }

    private bool IsActive(TabKey key)
    {
        if (_activeTabs.ContainsKey(key))
            return true;

        if (key.ViewerScope.Length == 0 && _activeTabs.Keys.Any(k => string.Equals(k.Cid, key.Cid, StringComparison.Ordinal)))
            return true;

        if (connections?.GetActive(key.Cid) is { } active)
            return key.ViewerScope.Length == 0 || string.Equals(active.Viewer.UserId.Value, key.ViewerScope, StringComparison.Ordinal);

        return false;
    }

    private void Prune()
    {
        NoeWebStreamingOptions o = options.Value;
        DateTimeOffset cutoff = timeProvider.GetUtcNow() - o.TabRouteTtl;
        foreach (var (key, focus) in _tabs)
        {
            if (!IsActive(key) && focus.UpdatedAt < cutoff)
            {
                _tabs.TryRemove(new KeyValuePair<TabKey, NoeTabFocus>(key, focus));
                _needsYouFilters.TryRemove(key, out _);
            }
        }

        int excess = _tabs.Count - o.MaxTrackedTabs;
        if (excess <= 0)
            return;

        // Evict disconnected tabs first; only touch active tabs if the hard cap is still exceeded.
        foreach (var (key, focus) in _tabs
                     .OrderBy(p => IsActive(p.Key) ? 1 : 0)
                     .ThenBy(static p => p.Value.UpdatedAt)
                     .Take(excess)
                     .ToArray())
        {
            _tabs.TryRemove(new KeyValuePair<TabKey, NoeTabFocus>(key, focus));
            _needsYouFilters.TryRemove(key, out _);
        }
    }

    private readonly record struct TabKey(string ViewerScope, string Cid);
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
