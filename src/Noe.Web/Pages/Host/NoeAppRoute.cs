using System.Globalization;
using Microsoft.AspNetCore.WebUtilities;

namespace Noe.Web.Pages.Host;

/// <summary>The screens the app shell can show in <c>#main</c>.</summary>
public enum NoeAppPageKind
{
    Home,
    NeedsYou,
    Project,
    Thread,
    Sandboxes,
    Recoverability,
    Events,
    EventDebugger,
    Settings,
    Analytics,
    Audit,
    Onboarding,
}

/// <summary>
/// A parsed app URL. Every full page (<c>/p/noe</c>) has a fragment twin (<c>/frag/p/noe</c>) that renders the same
/// <c>#main</c>; both parse to the same route, and the fat morph re-renders a tab's last known route.
/// </summary>
public sealed record NoeAppRoute
{
    private static readonly IReadOnlyDictionary<string, string> NoQuery = new Dictionary<string, string>(StringComparer.Ordinal);

    public required NoeAppPageKind Kind { get; init; }

    /// <summary>The canonical full-page path (no <c>/frag</c> prefix, no query).</summary>
    public required string Path { get; init; }

    public string? ProjectSlug { get; init; }
    public string? ThreadId { get; init; }

    /// <summary><c>/settings/{tab}</c>, or <c>?tab=</c> on tabbed pages.</summary>
    public string? Tab { get; init; }

    /// <summary><c>/p/{slug}/pane/{tab}</c>: the side-pane tab opened by the full-page twin of a pane fragment.</summary>
    public string? PaneTab { get; init; }

    public IReadOnlyDictionary<string, string> Query { get; init; } = NoQuery;

    /// <summary>The canonical query string (<c>?a=1&amp;b=2</c>, or empty).</summary>
    public string QueryString => Query.Count == 0
        ? string.Empty
        : QueryHelpers.AddQueryString(string.Empty, Query.OrderBy(static p => p.Key, StringComparer.Ordinal).Select(static p => new KeyValuePair<string, string?>(p.Key, p.Value)));

    public string PathAndQuery => Path + QueryString;

    /// <summary>The <c>/frag/*</c> twin of this page.</summary>
    public string FragUrl => "/frag" + (Path == "/" ? "/home" : Path) + QueryString;

    public static NoeAppRoute Home { get; } = new() { Kind = NoeAppPageKind.Home, Path = "/" };

    public string? Get(string name) => Query.TryGetValue(name, out string? value) && !string.IsNullOrWhiteSpace(value) ? value : null;

    public int? GetInt(string name) =>
        int.TryParse(Get(name), NumberStyles.Integer, CultureInfo.InvariantCulture, out int value) ? value : null;

    /// <summary>Parses a full-page or <c>/frag/*</c> path plus an optional query string (<c>?…</c> or <c>…</c>).</summary>
    public static bool TryParse(string? path, string? queryString, out NoeAppRoute route)
    {
        route = Home;
        if (string.IsNullOrEmpty(path) || path[0] != '/')
            return false;

        string trimmed = path.Length > 1 ? path.TrimEnd('/') : path;
        if (trimmed.StartsWith("/frag/", StringComparison.Ordinal))
            trimmed = trimmed["/frag".Length..];
        if (trimmed is "/home" or "")
            trimmed = "/";

        string[] seg = trimmed == "/" ? [] : trimmed[1..].Split('/');
        for (int i = 0; i < seg.Length; i++)
        {
            seg[i] = Uri.UnescapeDataString(seg[i]);
            if (seg[i].Length == 0 || seg[i].Length > 256)
                return false;
        }

        IReadOnlyDictionary<string, string> query = ParseQuery(queryString);
        string? tab = query.TryGetValue("tab", out string? t) && !string.IsNullOrWhiteSpace(t) ? t : null;

        query.TryGetValue("threadId", out string? selectedThread);
        NoeAppRoute? parsed = seg switch
        {
            [] => Home with { Query = query },
            ["needs-you"] => new() { Kind = NoeAppPageKind.NeedsYou, Path = "/needs-you", Query = query },
            ["p", var slug] => new() { Kind = NoeAppPageKind.Project, Path = $"/p/{Esc(slug)}", ProjectSlug = slug, Query = query },
            ["p", var slug, "pane", var pane] => new()
            {
                Kind = selectedThread is null ? NoeAppPageKind.Project : NoeAppPageKind.Thread,
                Path = $"/p/{Esc(slug)}/pane/{Esc(pane)}", ProjectSlug = slug, PaneTab = pane, ThreadId = selectedThread, Query = query,
            },
            ["p", var slug, "t", var thread] => new()
            {
                Kind = NoeAppPageKind.Thread, Path = $"/p/{Esc(slug)}/t/{Esc(thread)}", ProjectSlug = slug, ThreadId = thread, Query = query,
            },
            ["sandboxes"] => new() { Kind = NoeAppPageKind.Sandboxes, Path = "/sandboxes", Tab = tab, Query = query },
            ["recoverability"] => new() { Kind = NoeAppPageKind.Recoverability, Path = "/recoverability", Query = query },
            ["events"] => new() { Kind = NoeAppPageKind.Events, Path = "/events", Tab = tab, Query = query },
            ["events", "debugger"] => new() { Kind = NoeAppPageKind.EventDebugger, Path = "/events/debugger", Query = query },
            ["settings"] => new() { Kind = NoeAppPageKind.Settings, Path = "/settings", Tab = tab, Query = query },
            ["settings", var settingsTab] => new()
            {
                Kind = NoeAppPageKind.Settings, Path = $"/settings/{Esc(settingsTab)}", Tab = settingsTab, Query = query,
            },
            ["analytics"] => new() { Kind = NoeAppPageKind.Analytics, Path = "/analytics", Tab = tab, Query = query },
            ["audit"] => new() { Kind = NoeAppPageKind.Audit, Path = "/audit", Query = query },
            ["onboarding"] => new() { Kind = NoeAppPageKind.Onboarding, Path = "/onboarding", Query = query },
            _ => null,
        };

        if (parsed is null)
            return false;

        route = parsed;
        return true;
    }

    private static string Esc(string segment) => Uri.EscapeDataString(segment);

    private static IReadOnlyDictionary<string, string> ParseQuery(string? queryString)
    {
        if (string.IsNullOrEmpty(queryString) || queryString == "?")
            return NoQuery;

        var parsed = QueryHelpers.ParseQuery(queryString[0] == '?' ? queryString : "?" + queryString);
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var (key, values) in parsed)
        {
            // cid and theme are shell concerns, not part of the route identity.
            if (key.Length == 0 || key is "cid" or "theme" || values.Count == 0)
                continue;

            string? value = values[0];
            if (key == "threadId" && (values.Count != 1 || value is null or { Length: > 512 }))
                result[key] = string.Empty;
            else if (value is { Length: <= 512 })
                result[key] = value;
        }

        return result.Count == 0 ? NoQuery : result;
    }
}
