using System.Text.RegularExpressions;
using System.Diagnostics;
using System.Net;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Rendering;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.Web.HtmlRendering;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// T3 Code-style keyboard shortcuts and command palette parity: catalog logic (scopes, key labels, fuzzy scoring,
/// recents), the rendered palette driven through its <c>RunShortcut</c> JS entry point, and the
/// <c>/js/noe-shortcuts.js</c> key matcher under Node.
/// </summary>
public sealed class CommandPaletteShortcutsTests
{
    private static readonly string[] SettingsKeys =
    [
        "fleet", "analytics", "events", "audit", "sandboxes", "recoverability", "onboarding", "preferences", "team", "voice",
        "repositories", "reviews", "vault", "skills", "mcp", "members"
    ];

    // ------------------------------------------------------------------ catalog

    [Theory]
    [InlineData("", PaletteScope.All, "")]
    [InlineData("  noe ", PaletteScope.All, "noe")]
    [InlineData(">new", PaletteScope.Commands, "new")]
    [InlineData("@ edge", PaletteScope.Projects, "edge")]
    [InlineData("#wal", PaletteScope.Threads, "wal")]
    [InlineData(":vault", PaletteScope.Settings, "vault")]
    [InlineData("?", PaletteScope.Help, "")]
    public void ParseQuery_SplitsScopePrefix(string raw, PaletteScope scope, string term)
    {
        var parsed = CommandPaletteCatalog.ParseQuery(raw);
        Assert.Equal(scope, parsed.Scope);
        Assert.Equal(term, parsed.Term);
    }

    [Theory]
    [InlineData("mod+p", false, "Ctrl+P")]
    [InlineData("mod+p", true, "⌘P")]
    [InlineData("mod+alt+n", false, "Ctrl+Alt+N")]
    [InlineData("mod+alt+n", true, "⌘⌥N")]
    [InlineData("alt+arrowdown", false, "Alt+↓")]
    [InlineData("g h", false, "G H")]
    [InlineData("?", true, "?")]
    [InlineData("mod+[", false, "Ctrl+[")]
    public void FormatKeys_RendersPlatformLabels(string keys, bool mac, string expected) =>
        Assert.Equal(expected, CommandPaletteCatalog.FormatKeys(keys, mac));

    [Fact]
    public void Score_RanksExactThenPrefixThenWordThenSubsequence()
    {
        var exact = CommandPaletteCatalog.Score("Vault", "vault");
        var prefix = CommandPaletteCatalog.Score("Vault & secrets", "vault");
        var word = CommandPaletteCatalog.Score("Members & shares", "shares");
        var inner = CommandPaletteCatalog.Score("Recoverability", "cover");
        var multiWord = CommandPaletteCatalog.Score("Switch Project Bot", "sw bot");
        var subsequence = CommandPaletteCatalog.Score("Team subscriptions & models", "tsm");

        Assert.True(exact > prefix, $"{exact} > {prefix}");
        Assert.True(prefix > word, $"{prefix} > {word}");
        Assert.True(word > inner, $"{word} > {inner}");
        Assert.True(inner > multiWord, $"{inner} > {multiWord}");
        Assert.True(multiWord > subsequence, $"{multiWord} > {subsequence}");
        Assert.True(subsequence > 0);
        Assert.Equal(-1, CommandPaletteCatalog.Score("Analytics", "zzz"));
        Assert.Equal(-1, CommandPaletteCatalog.Score("Audit", "tidua"));
    }

    [Fact]
    public void Shortcuts_CoverSettingsAndProjects_WithUniqueKeysAndNoTheme()
    {
        var bindings = CommandPaletteCatalog.KeyBindings;

        // Ctrl+K stays owned by noe-ui.js.
        Assert.DoesNotContain(bindings, b => b.Keys == "mod+k");
        Assert.Contains(CommandPaletteCatalog.Shortcuts, s => s.Keys == "mod+k");

        Assert.Equal(bindings.Count, bindings.Select(b => b.Keys).Distinct(StringComparer.Ordinal).Count());
        Assert.DoesNotContain(CommandPaletteCatalog.Shortcuts, s => s.Id.Contains("theme", StringComparison.OrdinalIgnoreCase)
            || s.Label.Contains("theme", StringComparison.OrdinalIgnoreCase));

        for (var i = 1; i <= 9; i++)
            Assert.Contains(bindings, b => b.Id == $"project.{i}" && b.Keys == $"alt+{i}");

        Assert.Equal(SettingsKeys, CommandPaletteCatalog.SettingsSections.Select(s => s.Key));
        foreach (var (key, _, keys) in CommandPaletteCatalog.SettingsSections.Where(s => s.Keys is not null))
            Assert.Contains(bindings, b => b.Id == $"go:/settings/{key}" && b.Keys == keys);

        // Plain-key and Alt bindings must never fire while typing; mod-bindings may.
        Assert.All(bindings.Where(b => !b.Keys.Contains("mod+", StringComparison.Ordinal)), b => Assert.False(b.AllowInEditable, b.Id));
    }

    [Fact]
    public void PushRecent_DeduplicatesAndCaps()
    {
        IReadOnlyList<PaletteRecent> recents = [];
        for (var i = 0; i < 12; i++)
            recents = CommandPaletteCatalog.PushRecent(recents, new($"/p/p{i}", $"P{i}", "Project Bot"));
        recents = CommandPaletteCatalog.PushRecent(recents, new("/p/p5", "P5", "Project Bot"));

        Assert.Equal(CommandPaletteCatalog.MaxRecents, recents.Count);
        Assert.Equal("/p/p5", recents[0].Href);
        Assert.Single(recents, r => r.Href == "/p/p5");
        Assert.Equal("/p/p11", recents[1].Href);
    }

    [Theory]
    [InlineData("/p/noe", "noe", null)]
    [InlineData("p/noe/t/thr-1?x=1", "noe", "thr-1")]
    [InlineData("/p/edge-proxy#needs", "edge-proxy", null)]
    public void ParseProjectPath_ReadsSlugAndThread(string path, string slug, string? thread)
    {
        var parsed = CommandPaletteCatalog.ParseProjectPath(path);
        Assert.NotNull(parsed);
        Assert.Equal(slug, parsed.Value.Slug);
        Assert.Equal(thread, parsed.Value.ThreadId);
    }

    [Theory]
    [InlineData("/")]
    [InlineData("/settings/team")]
    [InlineData("/p")]
    public void ParseProjectPath_IgnoresOtherRoutes(string path) =>
        Assert.Null(CommandPaletteCatalog.ParseProjectPath(path));

    // ------------------------------------------------------------------ icon conventions

    /// <summary>Matches a NoeIcon by name whether it renders from the sprite (<c>#icon-x</c>) or inline (<c>data-icon</c>).</summary>
    private static string Icon(string name) => $"(?:data-icon=\"{Regex.Escape(name)}\"|#icon-{Regex.Escape(name)}\")";

    /// <summary>An <c>&lt;svg&gt;</c> start tag that draws <paramref name="name"/> (inline attribute or sprite <c>&lt;use&gt;</c>).</summary>
    private static string SvgIcon(string name) => $"<svg [^>]*(?:>\\s*<use [^>]*)?{Icon(name)}";

    [Theory]
    [InlineData("home", PaletteScope.Commands, "house")]
    [InlineData("needs", PaletteScope.Commands, "hand")]
    [InlineData("new-project", PaletteScope.Commands, "folder-plus")]
    [InlineData("cmd-help", PaletteScope.Commands, "keyboard")]
    [InlineData("p-noe", PaletteScope.Projects, "folder")]
    [InlineData("t-123", PaletteScope.Threads, "message-square")]
    [InlineData("team-abc", PaletteScope.Commands, "users")]
    [InlineData("x-remote", PaletteScope.Threads, "message-square")]
    public void IconFor_FollowsDomainConventions(string id, PaletteScope scope, string icon) =>
        Assert.Equal(icon, CommandPaletteCatalog.IconFor(new PaletteEntry(id, "Label", "Category", scope, "/")));

    [Fact]
    public void IconFor_SettingsSectionsReuseTheSettingsNavigationIcon()
    {
        foreach (var (key, label, _) in CommandPaletteCatalog.SettingsSections)
        {
            var section = Noe.Web.Blazor.Components.Settings.SettingsSectionCatalog.Find(key);
            Assert.NotNull(section);
            Assert.Equal(section.Icon, CommandPaletteCatalog.IconFor(new PaletteEntry("s-" + key, label, "Settings", PaletteScope.Settings, "/settings/" + key)));
        }
    }

    [Fact]
    public void GroupIcons_CoverEveryPaletteAndShortcutGroup()
    {
        var groups = new[] { "Recent", "Go to", "Project Bots", "Threads", "Settings", "Commands", "Teams", "Search" }
            .Concat(CommandPaletteCatalog.Shortcuts.Select(static s => s.Group));
        Assert.All(groups, group => Assert.NotEqual("circle-dot", CommandPaletteCatalog.GroupIcon(group)));
    }

    [Fact]
    public async Task NoMatches_ShowsIconEmptyStateWithGuidance()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        await harness.RunAsync("palette.all");
        await harness.WaitForAsync(h => h.Contains("class=\"noe-palette\"", StringComparison.Ordinal));
        await harness.TypeAsync("zzqqxx");
        var html = await harness.WaitForAsync(h => h.Contains("noe-palette__empty", StringComparison.Ordinal));
        var text = WebUtility.HtmlDecode(html);

        Assert.Contains("data-icon=\"search-x\"", html, StringComparison.Ordinal);
        Assert.Contains("No matches for “zzqqxx”.", text, StringComparison.Ordinal);
        Assert.Contains("narrow the search", text, StringComparison.Ordinal);
        Assert.DoesNotContain("role=\"option\"", html, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ rendered palette

    [Fact]
    public async Task Browse_ListsGroupedProjectsSettingsAndCommandsWithShortcuts()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        await harness.RunAsync("palette.all");
        var html = await harness.WaitForAsync(h => h.Contains("class=\"noe-palette\"", StringComparison.Ordinal));
        var text = WebUtility.HtmlDecode(html);

        Assert.Contains("data-scope=\"all\"", html, StringComparison.Ordinal);
        // Each group header leads with its section icon, then the group name.
        foreach (var group in new[] { "Go to", "Project Bots", "Settings", "Commands" })
            Assert.Matches($"class=\"noe-palette__group-label\" role=\"presentation\">{SvgIcon(CommandPaletteCatalog.GroupIcon(group))}[\\s\\S]*?</svg>{Regex.Escape(group)}</li>", text);
        // Every result leads with a domain icon tile.
        Assert.Equal(Regex.Count(html, "role=\"option\""), Regex.Count(html, "class=\"noe-palette__tile\""));
        foreach (var key in SettingsKeys)
            Assert.Contains($"data-href=\"/settings/{key}\"", html, StringComparison.Ordinal);
        foreach (var project in harness.State.Projects)
            Assert.Contains(project.Name + " Bot", text, StringComparison.Ordinal);

        Assert.Contains("Alt+1", text, StringComparison.Ordinal);
        Assert.Contains("Ctrl+Alt+N", text, StringComparison.Ordinal);
        Assert.Contains("G F", text, StringComparison.Ordinal);
        Assert.DoesNotContain("theme", text, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("aria-selected=\"true\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectShortcut_OpensProjectScopeOnly()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        await harness.RunAsync("palette.projects");
        var html = await harness.WaitForAsync(h => h.Contains("data-scope=\"projects\"", StringComparison.Ordinal));
        var text = WebUtility.HtmlDecode(html);

        Assert.Matches($"class=\"noe-palette__scope\" aria-hidden=\"true\">{SvgIcon("folder")}[\\s\\S]*?</svg>Projects</span>", text);
        Assert.Contains("Switch to a Project Bot", text, StringComparison.Ordinal);
        Assert.DoesNotContain("data-href=\"/settings/", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-kind=\"commands\"", html, StringComparison.Ordinal);
        foreach (var project in harness.State.Projects)
            Assert.Contains($"data-href=\"/p/{project.Slug}\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HelpShortcut_ClosesPaletteAndProvidesSearchableDialog()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        await harness.RunAsync("palette.all");
        Assert.True(harness.State.IsPaletteOpen);

        await harness.RunAsync("palette.help");
        var html = await harness.WaitForAsync(h => !h.Contains("class=\"noe-palette\"", StringComparison.Ordinal));
        Assert.False(harness.State.IsPaletteOpen);
        Assert.Contains("<dialog id=\"noe-shortcuts-dialog\"", html, StringComparison.Ordinal);
        Assert.Contains("Find a shortcut", html, StringComparison.Ordinal);
        Assert.Contains("Toggle sidebar", html, StringComparison.Ordinal);
        Assert.Contains("Reset defaults", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ThreadShortcut_ShowsThreadsFromServerSearch()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        await harness.RunAsync("palette.threads");
        var html = await harness.WaitForAsync(h => h.Contains("/p/noe/t/thr-noe-settled-01", StringComparison.Ordinal));

        Assert.Contains("data-scope=\"threads\"", html, StringComparison.Ordinal);
        Assert.Contains("SQLite WAL group-commit tuning", WebUtility.HtmlDecode(html), StringComparison.Ordinal);
        Assert.DoesNotContain("data-href=\"/settings", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectJumpAndCycle_NavigateAndRecordRecents()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        var projects = harness.State.Projects;
        Assert.True(projects.Count >= 2);

        await harness.RunAsync("project.2");
        Assert.EndsWith($"/p/{projects[1].Slug}", harness.Nav.Uri, StringComparison.Ordinal);

        await harness.RunAsync("project.next");
        Assert.EndsWith($"/p/{projects[2 % projects.Count].Slug}", harness.Nav.Uri, StringComparison.Ordinal);

        await harness.RunAsync("project.prev");
        Assert.EndsWith($"/p/{projects[1].Slug}", harness.Nav.Uri, StringComparison.Ordinal);

        // Alt+` returns to the previously visited Project Bot.
        await harness.RunAsync("project.recent");
        Assert.EndsWith($"/p/{projects[2 % projects.Count].Slug}", harness.Nav.Uri, StringComparison.Ordinal);

        await harness.RunAsync("palette.all");
        var html = await harness.WaitForAsync(h => h.Contains(">Recent</li>", StringComparison.Ordinal));
        Assert.Contains($"data-href=\"/p/{projects[1].Slug}\"", html, StringComparison.Ordinal);

        // Out-of-range jumps are ignored.
        var before = harness.Nav.Uri;
        await harness.RunAsync("project.9");
        if (projects.Count < 9)
            Assert.Equal(before, harness.Nav.Uri);
    }

    [Fact]
    public async Task SettingsChordsAndCommands_NavigateAndToggleShell()
    {
        await using var harness = await PaletteHarness.StartAsync("/");

        await harness.RunAsync("go:/settings/vault");
        Assert.EndsWith("/settings/vault", harness.Nav.Uri, StringComparison.Ordinal);

        await harness.RunAsync("go:/settings/fleet");
        Assert.EndsWith("/settings/fleet", harness.Nav.Uri, StringComparison.Ordinal);

        var nav = harness.State.IsNavOpen;
        await harness.RunAsync("sidebar.toggle");
        Assert.NotEqual(nav, harness.State.IsNavOpen);

        await harness.RunAsync("project.new");
        Assert.True(harness.State.IsNewProjectOpen);
        Assert.False(harness.State.IsPaletteOpen);
    }

    [Fact]
    public async Task OpenPalette_SwitchesScopeInPlace()
    {
        await using var harness = await PaletteHarness.StartAsync("/");
        await harness.RunAsync("palette.all");
        await harness.WaitForAsync(h => h.Contains("data-scope=\"all\"", StringComparison.Ordinal));

        await harness.RunAsync("palette.settings");
        var html = await harness.WaitForAsync(h => h.Contains("data-scope=\"settings\"", StringComparison.Ordinal));
        Assert.True(harness.State.IsPaletteOpen);
        Assert.Contains("data-href=\"/settings/mcp\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-kind=\"projects\"", html, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ noe-shortcuts.js

    [Fact]
    public async Task ShortcutsModulePassesNodeSyntaxCheck()
        => await RunNodeAsync("--check", "wwwroot/js/noe-shortcuts.js");

    [Fact]
    public async Task ShortcutsModuleMatchesKeysChordsAndFocusRules()
    {
        await RunNodeAsync("--input-type=module", "--eval", """
            import assert from "node:assert/strict";
            const m = await import("./wwwroot/js/noe-shortcuts.js");

            const plain = { closest: () => null };
            const input = { closest: sel => sel.includes("input") ? {} : null };
            const monaco = { closest: sel => sel.includes(".monaco-editor") ? {} : null };
            const ev = (key, opts = {}) => ({
              key, code: opts.code ?? "", ctrlKey: !!opts.ctrl, metaKey: !!opts.meta, altKey: !!opts.alt,
              shiftKey: !!opts.shift, repeat: false, isComposing: false, target: opts.target ?? plain,
              defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }
            });

            // Spec parsing: mod is Cmd on macOS, Ctrl elsewhere.
            assert.deepEqual(m.parseKeySpec("mod+shift+p", false), { key: "p", ctrl: true, meta: false, alt: false, shift: true });
            assert.equal(m.parseKeySpec("mod+p", true).meta, true);
            assert.equal(m.parseBinding("g h").length, 2);
            assert.equal(m.detectMac({ platform: "MacIntel" }), true);
            assert.equal(m.detectMac({ platform: "Linux x86_64" }), false);

            // "/" must not fire on "?", Alt+digit matches by physical key (macOS Option rewrites event.key).
            const slash = m.parseKeySpec("/", false);
            assert.equal(m.matchesSpec(slash, ev("/")), true);
            assert.equal(m.matchesSpec(slash, ev("?", { code: "Slash", shift: true })), false);
            assert.equal(m.matchesSpec(m.parseKeySpec("?", false), ev("?", { shift: true })), true);
            assert.equal(m.matchesSpec(m.parseKeySpec("alt+1", false), ev("¡", { code: "Digit1", alt: true })), true);
            assert.equal(m.matchesSpec(m.parseKeySpec("mod+p", false), ev("p", { ctrl: true, shift: true })), false);

            const calls = [];
            const dotnet = { invokeMethodAsync: (name, id) => { calls.push([name, id]); return Promise.resolve(); } };
            const isMac = m.init(dotnet, [
              { id: "palette.all", keys: "mod+k", allowInEditable: true },
              { id: "palette.projects", keys: "mod+p", allowInEditable: true },
              { id: "palette.search", keys: "/", allowInEditable: false },
              { id: "project.1", keys: "alt+1", allowInEditable: false },
              { id: "go:/settings/fleet", keys: "g f", allowInEditable: false }
            ]);
            assert.equal(typeof isMac, "boolean");
            const mod = isMac ? { meta: true } : { ctrl: true };

            // Ctrl+K is left to noe-ui.js.
            const k = ev("k", mod);
            assert.equal(m.handleKeyDown(k), null);
            assert.equal(k.defaultPrevented, false);

            // Mod bindings fire while typing, plain keys don't; nothing fires inside Monaco.
            const p = ev("p", { ...mod, target: input });
            assert.equal(m.handleKeyDown(p), "palette.projects");
            assert.equal(p.defaultPrevented, true);
            assert.equal(m.handleKeyDown(ev("/", { target: input })), null);
            assert.equal(m.handleKeyDown(ev("p", { ...mod, target: monaco })), null);
            assert.equal(m.handleKeyDown(ev("/")), "palette.search");
            assert.equal(m.handleKeyDown(ev("1", { code: "Digit1", alt: true })), "project.1");

            // Chords: g then f; an unknown follow-up cancels; typing "g" in an input never starts one.
            assert.equal(m.handleKeyDown(ev("g")), null);
            assert.equal(m.handleKeyDown(ev("f")), "go:/settings/fleet");
            m.handleKeyDown(ev("g"));
            assert.equal(m.handleKeyDown(ev("z")), null);
            assert.equal(m.handleKeyDown(ev("f")), null);
            m.handleKeyDown(ev("g", { target: input }));
            assert.equal(m.handleKeyDown(ev("f")), null);

            await Promise.resolve();
            assert.deepEqual(calls.map(c => c[1]), ["palette.projects", "palette.search", "project.1", "go:/settings/fleet"]);
            assert.ok(calls.every(c => c[0] === "RunShortcut"));

            // Disposed with a stale reference is a no-op; with the live one it detaches.
            m.dispose({});
            assert.equal(m.handleKeyDown(ev("/")), "palette.search");
            m.dispose(dotnet);
            assert.equal(m.handleKeyDown(ev("/")), null);

            // Recents round-trip through localStorage and drop malformed rows.
            const store = new Map();
            globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
            m.writeRecents("ws1", [{ href: "/p/noe", label: "Noe Bot", category: "Project Bot" }]);
            store.set("noe-palette-recents:ws2", JSON.stringify([{ href: "https://evil", label: "x" }, { href: "/p/a", label: "A" }]));
            assert.deepEqual(m.readRecents("ws1"), [{ href: "/p/noe", label: "Noe Bot", category: "Project Bot" }]);
            assert.deepEqual(m.readRecents("ws2"), [{ href: "/p/a", label: "A", category: "Recent" }]);
            assert.deepEqual(m.readRecents("missing"), []);
            """);
    }

    [Fact]
    public void ShortcutsStylesheetExistsAndAvoidsThemeOverrides()
    {
        var css = File.ReadAllText(Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "css", "shortcuts.css"));
        foreach (var selector in new[] { ".noe-palette__scope", ".noe-palette__group-label", ".noe-palette__hints", ".noe-shortcut-chord" })
            Assert.Contains(selector, css, StringComparison.Ordinal);
        Assert.DoesNotContain("data-theme", css, StringComparison.Ordinal);
        // Tokens only: no hard-coded colors.
        Assert.DoesNotMatch(@"#[0-9a-fA-F]{3,8}\b", css);
    }

    // ------------------------------------------------------------------ helpers

    private static string RepoRoot()
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Noe.slnx")))
            root = root.Parent;
        Assert.NotNull(root);
        return root.FullName;
    }

    private static async Task RunNodeAsync(params string[] arguments)
    {
        var start = new ProcessStartInfo("node")
        {
            WorkingDirectory = Path.Combine(RepoRoot(), "src", "Noe.Web"),
            UseShellExecute = false,
            RedirectStandardError = true
        };
        foreach (var argument in arguments)
            start.ArgumentList.Add(argument);
        using var process = Process.Start(start)!;
        var errors = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        Assert.True(process.ExitCode == 0, await errors);
    }

    private sealed class TestNavigationManager : NavigationManager
    {
        public TestNavigationManager(string relativeUri) =>
            Initialize("http://localhost/", "http://localhost/" + relativeUri.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options)
        {
            Uri = ToAbsoluteUri(uri).ToString();
            NotifyLocationChanged(isInterceptedLink: false);
        }
    }

    /// <summary>Renders the palette and captures the instance so tests can drive it like noe-shortcuts.js does.</summary>
    private sealed class PaletteHost : ComponentBase
    {
        [Parameter] public Action<CommandPalette>? Captured { get; set; }

        protected override void BuildRenderTree(RenderTreeBuilder builder)
        {
            builder.OpenComponent<CommandPalette>(0);
            builder.AddComponentReferenceCapture(1, r => Captured?.Invoke((CommandPalette)r));
            builder.CloseComponent();
            builder.OpenComponent<KeyboardShortcutsSettings>(2);
            builder.CloseComponent();
        }
    }

    private sealed class PaletteHarness : IAsyncDisposable
    {
        private readonly ServiceProvider _services;
        private readonly HtmlRenderer _renderer;
        private HtmlRootComponent _root;
        private CommandPalette _palette = null!;

        private PaletteHarness(ServiceProvider services, HtmlRenderer renderer)
        {
            _services = services;
            _renderer = renderer;
        }

        public NoeAppState State => _services.GetRequiredService<NoeAppState>();

        public NavigationManager Nav => _services.GetRequiredService<NavigationManager>();

        public static async Task<PaletteHarness> StartAsync(string route)
        {
            var services = new ServiceCollection();
            services.AddLogging();
            services.AddNoeWebCore(o =>
            {
                o.AllowAnonymousLocalViewer = true;
                o.LocalWorkspaceId = SeededIds.Workspace.Value;
                o.LocalUserId = SeededIds.UserMario.Value;
            });
            services.AddNoeSeededProjections();
            services.AddSingleton<INoeRichProjectionReader>(static sp => sp.GetRequiredService<SeededNoeProjectionReader>());
            services.AddSingleton<NavigationManager>(new TestNavigationManager(route));
            services.AddNoeBlazorUi().AddBlueprintTestServices();
            var provider = services.BuildServiceProvider();
            await provider.GetRequiredService<NoeAppState>().EnsureInitializedAsync();

            var renderer = new HtmlRenderer(provider, provider.GetRequiredService<ILoggerFactory>());
            var harness = new PaletteHarness(provider, renderer);
            harness._root = await renderer.Dispatcher.InvokeAsync(() => renderer.RenderComponentAsync<PaletteHost>(
                ParameterView.FromDictionary(new Dictionary<string, object?>
                {
                    [nameof(PaletteHost.Captured)] = (Action<CommandPalette>)(p => harness._palette = p)
                })));
            Assert.NotNull(harness._palette);
            return harness;
        }

        public Task RunAsync(string id) => _palette.RunShortcut(id);

        public Task TypeAsync(string query) => _renderer.Dispatcher.InvokeAsync(() => _palette.SetQueryAsync(query));

        public async Task<string> WaitForAsync(Func<string, bool> predicate)
        {
            var html = string.Empty;
            for (var attempt = 0; attempt < 100; attempt++)
            {
                html = await _renderer.Dispatcher.InvokeAsync(() => _root.ToHtmlString());
                if (predicate(html))
                    return html;
                await Task.Delay(20);
            }

            Assert.Fail("Palette never rendered the expected state. Last HTML:\n" + html);
            return html;
        }

        public async ValueTask DisposeAsync()
        {
            await _renderer.DisposeAsync();
            await _services.DisposeAsync();
        }
    }
}
