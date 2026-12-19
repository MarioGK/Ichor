using System.Collections.Concurrent;
using System.Diagnostics.CodeAnalysis;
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
/// Bounded map <c>(viewerId, cid) → tab state</c>: the tab's current route, its Needs-you drawer filter and whether it
/// is connected, stored together so they share one lifecycle. Fed by full-page renders (the page mints the tab's cid),
/// <c>/frag/*</c> navigations, <c>POST /cmd/ui/focus</c>, the <c>/sse/app</c> request itself and drawer filter clicks;
/// read by the frame writer (is this tab focused on the thread a token belongs to?) and the fat morph (which
/// <c>#main</c> to re-render, which drawer filter to keep).
/// <list type="bullet">
/// <item>Every entry is scoped to a viewer: a write without an established viewer identity is skipped (fail closed) and
/// a lookup never falls back to another viewer's, or an unscoped, entry for the same cid.</item>
/// <item>Connected tabs (marked, or holding a live SSE connection for the same viewer) never expire and are never
/// evicted. Disconnected tabs expire <see cref="NoeWebStreamingOptions.TabRouteTtl"/> after their last write and are
/// evicted oldest-first past <see cref="NoeWebStreamingOptions.MaxTrackedTabs"/>.</item>
/// </list>
/// </summary>
public sealed class NoeTabRouteRegistry(
    TimeProvider timeProvider,
    IOptions<NoeWebStreamingOptions> options,
    NoeSseConnectionRegistry? connections = null)
{
    private readonly ConcurrentDictionary<TabKey, TabState> _tabs = new(TabKeyComparer.Instance);
    private int _writes;

    /// <summary>Tracked tabs (any state: route, filter or connection).</summary>
    public int Count => _tabs.Count;

    /// <summary>Records the route the tab of <paramref name="viewerId"/> shows; skipped without a viewer identity.</summary>
    /// <returns><see langword="false"/> when nothing was recorded (no viewer identity or invalid cid).</returns>
    public bool Record(UserId viewerId, string cid, NoeAppRoute route, ProjectId? projectId, ThreadId? threadId)
    {
        ArgumentNullException.ThrowIfNull(route);
        if (!TryKey(viewerId, cid, out TabKey key))
            return false;

        DateTimeOffset now = timeProvider.GetUtcNow();
        var focus = new NoeTabFocus(route, projectId, threadId, now);
        string? routeFilter = route.Get("filter") is { } filter ? NormalizeFilter(filter) : null;
        _tabs.AddOrUpdate(
            key,
            static (_, a) => new TabState(a.Focus, a.Filter, Connected: false, a.Now),
            static (_, state, a) => state with { Focus = a.Focus, NeedsYouFilter = a.Filter ?? state.NeedsYouFilter, UpdatedAt = a.Now },
            (Focus: focus, Filter: routeFilter, Now: now));
        AfterWrite();
        return true;
    }

    /// <summary>
    /// Invalidates the route of a tab (an unknown or unparsable location): the tab keeps its filter and connection, but
    /// a fat morph no longer re-renders a stale route for it.
    /// </summary>
    public bool Clear(UserId viewerId, string? cid)
    {
        if (!TryKey(viewerId, cid, out TabKey key))
            return false;

        DateTimeOffset now = timeProvider.GetUtcNow();
        while (_tabs.TryGetValue(key, out TabState? state))
        {
            if (state.Focus is null || _tabs.TryUpdate(key, state with { Focus = null, UpdatedAt = now }, state))
                return true;
        }

        return true;
    }

    /// <summary>Marks a tab as actively connected so its state does not expire while idle on the same page.</summary>
    public bool MarkConnected(string cid, UserId viewerId)
    {
        if (!TryKey(viewerId, cid, out TabKey key))
            return false;

        DateTimeOffset now = timeProvider.GetUtcNow();
        _tabs.AddOrUpdate(
            key,
            static (_, at) => new TabState(null, null, Connected: true, at),
            static (_, state, at) => state with { Connected = true, UpdatedAt = at },
            now);
        AfterWrite();
        return true;
    }

    /// <summary>Marks a tab as disconnected: its state ages out <see cref="NoeWebStreamingOptions.TabRouteTtl"/> from now.</summary>
    public bool MarkDisconnected(string cid, UserId viewerId)
    {
        if (!TryKey(viewerId, cid, out TabKey key))
            return false;

        DateTimeOffset now = timeProvider.GetUtcNow();
        while (_tabs.TryGetValue(key, out TabState? state))
        {
            if (_tabs.TryUpdate(key, state with { Connected = false, UpdatedAt = now }, state))
                return true;
        }

        return false;
    }

    /// <summary>Remembers the viewer's validated Needs-you drawer filter so live SSE updates and fat morphs preserve it.</summary>
    /// <returns><see langword="false"/> when nothing was recorded (no viewer identity or invalid cid).</returns>
    public bool SetNeedsYouFilter(string cid, string? filter, UserId viewerId)
    {
        if (!TryKey(viewerId, cid, out TabKey key))
            return false;

        DateTimeOffset now = timeProvider.GetUtcNow();
        _tabs.AddOrUpdate(
            key,
            static (_, a) => new TabState(null, a.Filter, Connected: false, a.Now),
            static (_, state, a) => state with { NeedsYouFilter = a.Filter, UpdatedAt = a.Now },
            (Filter: NormalizeFilter(filter), Now: now));
        AfterWrite();
        return true;
    }

    /// <summary>The drawer filter of the tab of <paramref name="viewerId"/>, or <see langword="null"/>; never another viewer's.</summary>
    public string? GetNeedsYouFilter(UserId viewerId, string? cid) =>
        TryGetLive(viewerId, cid, out TabState? state) ? state.NeedsYouFilter : null;

    /// <summary>Looks up a tab route scoped to <paramref name="viewerId"/>; never leaks another viewer's route.</summary>
    public bool TryGet(UserId viewerId, string? cid, out NoeTabFocus focus)
    {
        if (TryGetLive(viewerId, cid, out TabState? state) && state.Focus is { } found)
        {
            focus = found;
            return true;
        }

        focus = null!;
        return false;
    }

    /// <summary>The filter values the drawer understands; anything else is <c>all</c>.</summary>
    public static string NormalizeFilter(string? filter) =>
        filter?.Trim().ToLowerInvariant() is { } normalized && normalized is "unclaimed" or "mine" or "resolved" ? normalized : "all";

    private static bool TryKey(UserId viewerId, string? cid, out TabKey key)
    {
        key = default;
        if (viewerId.Value.Length == 0 || !NoeConnectionIds.IsValid(cid))
            return false;

        key = new TabKey(viewerId.Value, cid);
        return true;
    }

    private bool TryGetLive(UserId viewerId, string? cid, [NotNullWhen(true)] out TabState? state)
    {
        if (TryKey(viewerId, cid, out TabKey key) && _tabs.TryGetValue(key, out state)
            && (IsActive(key, state) || timeProvider.GetUtcNow() - state.UpdatedAt <= options.Value.TabRouteTtl))
        {
            return true;
        }

        state = null;
        return false;
    }

    private bool IsActive(TabKey key, TabState state) =>
        state.Connected
        || (connections?.GetActive(key.Cid) is { } active
            && string.Equals(active.Viewer.UserId.Value, key.ViewerScope, StringComparison.Ordinal));

    private void AfterWrite()
    {
        if ((Interlocked.Increment(ref _writes) & 255) == 0 || _tabs.Count > options.Value.MaxTrackedTabs)
            Prune();
    }

    private void Prune()
    {
        NoeWebStreamingOptions o = options.Value;
        DateTimeOffset cutoff = timeProvider.GetUtcNow() - o.TabRouteTtl;
        List<KeyValuePair<TabKey, TabState>>? evictable = null;
        foreach (KeyValuePair<TabKey, TabState> pair in _tabs)
        {
            if (IsActive(pair.Key, pair.Value))
                continue;

            if (pair.Value.UpdatedAt < cutoff)
                _tabs.TryRemove(pair);
            else
                (evictable ??= []).Add(pair);
        }

        int excess = _tabs.Count - o.MaxTrackedTabs;
        if (excess <= 0 || evictable is null)
            return;

        // Only disconnected tabs are evicted (oldest first); connected tabs keep their route and filter.
        foreach (KeyValuePair<TabKey, TabState> pair in evictable.OrderBy(static p => p.Value.UpdatedAt).Take(excess))
            _tabs.TryRemove(pair);
    }

    private readonly record struct TabKey(string ViewerScope, string Cid);

    private sealed class TabKeyComparer : IEqualityComparer<TabKey>
    {
        public static readonly TabKeyComparer Instance = new();

        public bool Equals(TabKey x, TabKey y) =>
            string.Equals(x.ViewerScope, y.ViewerScope, StringComparison.Ordinal)
            && string.Equals(x.Cid, y.Cid, StringComparison.Ordinal);

        public int GetHashCode(TabKey obj) =>
            HashCode.Combine(
                string.GetHashCode(obj.ViewerScope, StringComparison.Ordinal),
                string.GetHashCode(obj.Cid, StringComparison.Ordinal));
    }

    /// <summary>One tab's state; <see cref="UpdatedAt"/> is the last write and starts the TTL once disconnected.</summary>
    private sealed record TabState(NoeTabFocus? Focus, string? NeedsYouFilter, bool Connected, DateTimeOffset UpdatedAt);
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
