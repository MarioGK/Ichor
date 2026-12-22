using System.Text;

namespace Noe.Web.Blazor.Components;

/// <summary>Palette scope, picked by a leading prefix character typed into the search box (T3 Code style).</summary>
public enum PaletteScope
{
    All,
    Commands,
    Projects,
    Threads,
    Settings,
    Help
}

/// <summary>One keyboard shortcut. <see cref="Keys"/> uses <c>mod+p</c>, <c>alt+1</c>, <c>g h</c> (chord) syntax.</summary>
/// <param name="AllowInEditable">Also fire while a text input, textarea or contenteditable has focus.</param>
public sealed record PaletteShortcut(string Id, string Label, string Group, string Keys, bool AllowInEditable = false);

/// <summary>Keybinding sent to <c>/js/noe-shortcuts.js</c>.</summary>
public sealed record PaletteKeyBinding(string Id, string Keys, bool AllowInEditable);

/// <summary>A row in the palette's results list.</summary>
public sealed record PaletteEntry(
    string Id,
    string Label,
    string Category,
    PaletteScope Scope,
    string Href,
    string? Shortcut = null,
    string? Detail = null,
    string? Group = null);

/// <summary>Recently visited project or thread, persisted per workspace in <c>localStorage</c>.</summary>
public sealed record PaletteRecent(string Href, string Label, string Category);

/// <summary>
/// Static catalog and matching logic for <see cref="CommandPalette"/>: scope prefixes, keyboard shortcuts, settings
/// destinations, key-label formatting and fuzzy scoring. Pure functions, so they're unit-testable without a renderer.
/// </summary>
public static class CommandPaletteCatalog
{
    public const int MaxRecents = 8;

    /// <summary>Scope prefixes, in the order shown in the palette footer.</summary>
    public static IReadOnlyList<(char Prefix, PaletteScope Scope, string Label)> Prefixes { get; } =
    [
        ('>', PaletteScope.Commands, "commands"),
        ('@', PaletteScope.Projects, "projects"),
        ('#', PaletteScope.Threads, "threads"),
        (':', PaletteScope.Settings, "settings"),
        ('?', PaletteScope.Help, "shortcuts")
    ];

    /// <summary>Settings destinations under <c>/settings/{key}</c>.</summary>
    public static IReadOnlyList<(string Key, string Label, string? Keys)> SettingsSections { get; } =
    [
        ("fleet", "Fleet & Spend utilization", "g f"),
        ("analytics", "Analytics", "g a"),
        ("events", "Events", "g e"),
        ("audit", "Audit log", "g u"),
        ("logs", "Server logs", null),
        ("sandboxes", "Sandboxes", "g x"),
        ("recoverability", "Recoverability", "g r"),
        ("onboarding", "Onboarding", "g o"),
        ("preferences", "Personal preferences", null),
        ("team", "Team subscriptions & models", "g t"),
        ("voice", "Voice input tiers", "g v"),
        ("repositories", "Repositories", null),
        ("reviews", "Reviews", null),
        ("vault", "Vault & secrets", null),
        ("skills", "Skills", null),
        ("mcp", "MCP servers", null),
        ("members", "Members & shares", "g m")
    ];

    /// <summary>Every shortcut, in help-display order. Single source of truth for the JS bindings and the help list.</summary>
    public static IReadOnlyList<PaletteShortcut> Shortcuts { get; } = BuildShortcuts();

    private static List<PaletteShortcut> BuildShortcuts()
    {
        List<PaletteShortcut> list =
        [
            // Ctrl+K stays owned by /js/noe-ui.js; listed here for help only (never bound by noe-shortcuts.js).
            new("palette.all", "Open command palette", "Palette", "mod+k", AllowInEditable: true),
            new("palette.search", "Search everything", "Palette", "/"),
            new("palette.projects", "Switch Project Bot", "Palette", "mod+p", AllowInEditable: true),
            new("palette.threads", "Switch thread", "Palette", "mod+e", AllowInEditable: true),
            new("palette.settings", "Search settings", "Palette", "mod+,", AllowInEditable: true),
            new("palette.help", "Keyboard shortcuts", "Palette", "?"),
            new("palette.help.mod", "Keyboard shortcuts while typing", "Palette", "mod+/", AllowInEditable: true),

            new("project.next", "Next Project Bot", "Projects", "alt+arrowdown"),
            new("project.prev", "Previous Project Bot", "Projects", "alt+arrowup"),
            new("project.new", "New multi-repo project", "Projects", "mod+alt+n", AllowInEditable: true),
            new("project.recent", "Last visited project or thread", "Projects", "alt+`"),

            new("workspace.new", "New workspace", "Workspaces", "g c"),

            new("worker.next", "Next visible worker thread", "Threads", "alt+j"),
            new("worker.prev", "Previous visible worker thread", "Threads", "alt+k"),
            new("bot.model", "Choose bot model and effort", "Projects", "mod+shift+m", AllowInEditable: true),
            new("panel.toggle", "Toggle project panel", "Navigation", "alt+b"),
            new("panel.expand", "Expand or restore project panel", "Navigation", "alt+m"),
            new("nav.back", "Go back", "Navigation", "mod+[", AllowInEditable: false),
            new("nav.forward", "Go forward", "Navigation", "mod+]", AllowInEditable: false),
            new("sidebar.toggle", "Toggle sidebar", "Navigation", "mod+b"),
            new("go:/", "Go to Home", "Navigation", "g h"),
            new("go:/#needs-you", "Go to Needs You", "Navigation", "g n"),
            new("go:/agents", "Go to Agents", "Navigation", "g w"),
            new("go:/settings", "Go to Settings", "Navigation", "g s"),
            new("palette.projects.chord", "Switch Project Bot", "Navigation", "g p")
        ];

        for (var i = 1; i <= 9; i++)
        {
            list.Add(new($"project.{i}", $"Jump to Project Bot {i}", "Projects", $"alt+{i}"));
            list.Add(new($"worker.{i}", $"Jump to visible worker thread {i}", "Threads", $"alt+shift+{i}"));
            list.Add(new($"workspace.{i}", $"Switch to workspace {i}", "Workspaces", $"g {i}"));
        }

        foreach (var (key, label, keys) in SettingsSections)
        {
            if (keys is not null)
                list.Add(new($"go:/settings/{key}", "Go to " + label, "Settings", keys));
        }

        return list;
    }

    /// <summary>Bindings for the JS module: everything except Ctrl+K (owned by <c>noe-ui.js</c>).</summary>
    public static IReadOnlyList<PaletteKeyBinding> KeyBindings { get; } =
        Shortcuts.Where(static s => s.Id != "palette.all")
            .Select(static s => new PaletteKeyBinding(s.Id, s.Keys, s.AllowInEditable))
            .ToArray();

    /// <summary>First shortcut bound to <paramref name="id"/>, formatted for display.</summary>
    public static string? KeysFor(string id, bool isMac) =>
        Shortcuts.FirstOrDefault(s => s.Id == id) is { } s ? FormatKeys(s.Keys, isMac) : null;

    /// <summary>Splits a leading scope prefix off the raw query.</summary>
    public static (PaletteScope Scope, string Term) ParseQuery(string? raw)
    {
        var query = (raw ?? string.Empty).TrimStart();
        if (query.Length > 0)
        {
            foreach (var (prefix, scope, _) in Prefixes)
            {
                if (query[0] == prefix)
                    return (scope, query[1..].Trim());
            }
        }

        return (PaletteScope.All, query.Trim());
    }

    public static char? PrefixFor(PaletteScope scope)
    {
        foreach (var (prefix, s, _) in Prefixes)
        {
            if (s == scope)
                return prefix;
        }

        return null;
    }

    /// <summary>Formats <c>mod+shift+p</c> as <c>Ctrl+Shift+P</c> (or <c>⌘⇧P</c> on macOS); chords as <c>G H</c>.</summary>
    public static string FormatKeys(string keys, bool isMac)
    {
        var chords = keys.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        var sb = new StringBuilder();
        for (var c = 0; c < chords.Length; c++)
        {
            if (c > 0)
                sb.Append(' ');
            var parts = chords[c].Split('+');
            // "mod+shift++" is not used; a trailing empty part would be '+' itself.
            for (var i = 0; i < parts.Length; i++)
            {
                var label = KeyLabel(parts[i], isMac);
                if (i > 0 && !isMac)
                    sb.Append('+');
                sb.Append(label);
            }
        }

        return sb.ToString();
    }

    private static string KeyLabel(string part, bool isMac) => part.ToLowerInvariant() switch
    {
        "mod" => isMac ? "⌘" : "Ctrl",
        "ctrl" => isMac ? "⌃" : "Ctrl",
        "meta" or "cmd" => isMac ? "⌘" : "Win",
        "alt" => isMac ? "⌥" : "Alt",
        "shift" => isMac ? "⇧" : "Shift",
        "arrowup" => "↑",
        "arrowdown" => "↓",
        "arrowleft" => "←",
        "arrowright" => "→",
        "enter" => "↵",
        "escape" => "Esc",
        var p when p.Length == 1 => p.ToUpperInvariant(),
        var p => char.ToUpperInvariant(p[0]) + p[1..]
    };

    /// <summary>
    /// Fuzzy score of <paramref name="query"/> against <paramref name="text"/>; <c>-1</c> when it doesn't match.
    /// Exact &gt; prefix &gt; word-prefix &gt; substring &gt; in-order subsequence, earlier and tighter matches first.
    /// </summary>
    public static int Score(string text, string query)
    {
        if (query.Length == 0)
            return 0;
        if (string.IsNullOrEmpty(text))
            return -1;

        if (string.Equals(text, query, StringComparison.OrdinalIgnoreCase))
            return 1000;
        if (text.StartsWith(query, StringComparison.OrdinalIgnoreCase))
            return 900 - Math.Min(text.Length - query.Length, 100);

        var index = text.IndexOf(query, StringComparison.OrdinalIgnoreCase);
        if (index > 0)
        {
            var boundary = !char.IsLetterOrDigit(text[index - 1]);
            return (boundary ? 700 : 500) - Math.Min(index, 100);
        }

        // Every query word must prefix-match some word ("sw pr" -> "Switch Project").
        var words = query.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        if (words.Length > 1 && words.All(w => WordPrefixIndex(text, w) >= 0))
            return 450;

        // Subsequence: characters in order; penalize gaps.
        var gaps = 0;
        var ti = 0;
        var last = -1;
        foreach (var qc in query)
        {
            if (qc == ' ')
                continue;
            var found = -1;
            for (; ti < text.Length; ti++)
            {
                if (char.ToLowerInvariant(text[ti]) == char.ToLowerInvariant(qc))
                {
                    found = ti++;
                    break;
                }
            }

            if (found < 0)
                return -1;
            if (last >= 0)
                gaps += found - last - 1;
            last = found;
        }

        return Math.Max(1, 300 - gaps * 8);
    }

    private static int WordPrefixIndex(string text, string word)
    {
        var start = 0;
        while (start < text.Length)
        {
            var at = text.IndexOf(word, start, StringComparison.OrdinalIgnoreCase);
            if (at < 0)
                return -1;
            if (at == 0 || !char.IsLetterOrDigit(text[at - 1]))
                return at;
            start = at + 1;
        }

        return -1;
    }

    /// <summary>Best score across label (full weight), detail and category (reduced weight).</summary>
    public static int ScoreEntry(PaletteEntry entry, string term)
    {
        if (term.Length == 0)
            return 0;
        var best = Score(entry.Label, term);
        if (entry.Detail is { Length: > 0 } detail)
            best = Math.Max(best, Score(detail, term) is var d and >= 0 ? d / 2 : -1);
        best = Math.Max(best, Score(entry.Category, term) is var c and >= 0 ? c / 3 : -1);
        return best;
    }

    // ------------------------------------------------------------------ icons

    /// <summary>Leading icon for a results group header (and for help rows, which reuse their shortcut group).</summary>
    public static string GroupIcon(string? group) => group switch
    {
        "Recent" => "history",
        "Go to" or "Navigation" => "compass",
        "Project Bots" => "bot",
        "Projects" => "folder",
        "Threads" => "message-square",
        "Settings" => "settings",
        "Commands" or "Palette" => "command",
        "Workspaces" => "building-2",
        "Search" => "search",
        _ => "circle-dot"
    };

    /// <summary>Icon for a palette scope (the scope chip and remote search hits).</summary>
    public static string ScopeIcon(PaletteScope scope) => scope switch
    {
        PaletteScope.Commands => "command",
        PaletteScope.Projects => "folder",
        PaletteScope.Threads => "message-square",
        PaletteScope.Settings => "settings",
        PaletteScope.Help => "keyboard",
        _ => "search"
    };

    private static readonly Dictionary<string, string> CommandIcons = new(StringComparer.Ordinal)
    {
        ["home"] = "house",
        ["needs"] = "hand",
        ["settings"] = "settings",
        ["new-project"] = "folder-plus",
        ["new-workspace"] = "plus",
        ["cmd-switch-project"] = "folder-search",
        ["cmd-switch-thread"] = "messages-square",
        ["cmd-settings"] = "text-search",
        ["cmd-panel"] = "panel-right",
        ["cmd-sidebar"] = "panel-left",
        ["cmd-back"] = "arrow-left",
        ["cmd-forward"] = "arrow-right",
        ["cmd-help"] = "keyboard"
    };

    /// <summary>
    /// Leading icon for one result, following the app-wide domain conventions: projects are folders, threads message
    /// bubbles, settings sections reuse the Settings navigation icon, commands name their action.
    /// </summary>
    public static string IconFor(PaletteEntry entry)
    {
        if (CommandIcons.TryGetValue(entry.Id, out var icon))
            return icon;
        if (entry.Id.StartsWith("s-", StringComparison.Ordinal))
            return Settings.SettingsSectionCatalog.Find(entry.Id[2..])?.Icon ?? "settings";
        if (entry.Id.StartsWith("team-", StringComparison.Ordinal))
            return "building-2";
        if (entry.Scope == PaletteScope.Help)
            return GroupIcon(entry.Group);
        return ScopeIcon(entry.Scope);
    }

    /// <summary>Records a visit at the front of the MRU list, de-duplicated by href and capped.</summary>
    public static IReadOnlyList<PaletteRecent> PushRecent(IReadOnlyList<PaletteRecent> recents, PaletteRecent visit)
    {
        var next = new List<PaletteRecent>(MaxRecents) { visit };
        foreach (var r in recents)
        {
            if (next.Count >= MaxRecents)
                break;
            if (!string.Equals(r.Href, visit.Href, StringComparison.Ordinal))
                next.Add(r);
        }

        return next;
    }

    /// <summary>Extracts <c>(slug, threadId)</c> from <c>/p/{slug}</c> or <c>/p/{slug}/t/{thread}</c>; null otherwise.</summary>
    public static (string Slug, string? ThreadId)? ParseProjectPath(string? path)
    {
        if (string.IsNullOrEmpty(path))
            return null;
        var clean = path.Split('?', '#')[0].Trim('/');
        var parts = clean.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 2 || parts[0] != "p")
            return null;
        var slug = Uri.UnescapeDataString(parts[1]);
        if (parts.Length >= 4 && parts[2] == "t")
            return (slug, Uri.UnescapeDataString(parts[3]));
        return (slug, null);
    }
}
