using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Blazor.State.Persistence;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Personal sidebar thread actions (pin, unread, snooze, archive, rename, filter): per-viewer SQLite scoping, pure
/// arrangement rules, authorized-only links, no lifecycle side effects, and the scoped thread-actions.css contract.
/// </summary>
public sealed partial class ThreadActionsTests : IDisposable
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
    private static readonly ViewerContext Viewer = new(SeededIds.UserMario, "Mario Karaziaki", "mario", SeededIds.Workspace, WorkspaceRole.Owner);
    private static readonly ViewerContext OtherViewer = new(new UserId("usr-someone-else"), "Someone", "someone", SeededIds.Workspace, WorkspaceRole.Collaborator);
    private static readonly ProjectId Project = SeededIds.ProjectNoe;

    private readonly DirectoryInfo _dir = Directory.CreateTempSubdirectory("noe-thread-prefs-");

    public void Dispose()
    {
        Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
        try { _dir.Delete(recursive: true); } catch (IOException) { }
    }

    private static ProjectThreadTreeNode Node(string id, string title, DateTimeOffset updated, ThreadStatus status = ThreadStatus.Idle,
        ThreadKind kind = ThreadKind.Specialist, IReadOnlyList<ProjectThreadTreeNode>? children = null, string? line = null) =>
        new(new ThreadId(id), null, title, kind, status, 1, null, line, ["api"], 3, updated, children ?? []);

    private static NoeThreadPreferenceScope Scope(ViewerContext viewer, ProjectId? project = null) =>
        NoeThreadPreferenceScope.For(viewer, project ?? Project);

    // ------------------------------------------------------------------ SQLite store

    [Fact]
    public void Sqlite_store_isolates_preferences_per_viewer_workspace_and_project()
    {
        var path = Path.Combine(_dir.FullName, "thread-prefs.db");
        var store = new SqliteNoeThreadPreferenceStore(path);
        store.Save(Scope(Viewer), new NoeThreadPreference("t-1", PinnedAt: Now, Alias: "Mine"));

        Assert.True(store.Load(Scope(Viewer))["t-1"].IsPinned);
        Assert.Empty(store.Load(Scope(OtherViewer)));
        Assert.Empty(store.Load(Scope(Viewer with { WorkspaceId = new WorkspaceId("ws-other") })));
        Assert.Empty(store.Load(Scope(Viewer, new ProjectId("prj-other"))));

        // Survives reopening (server restart).
        var reopened = new SqliteNoeThreadPreferenceStore(path);
        var row = reopened.Load(Scope(Viewer))["t-1"];
        Assert.Equal("Mine", row.Alias);
        Assert.Equal(Now, row.PinnedAt);
    }

    [Fact]
    public void Sqlite_store_round_trips_every_field_and_deletes_default_rows()
    {
        var store = new SqliteNoeThreadPreferenceStore(Path.Combine(_dir.FullName, "p.db"));
        var full = new NoeThreadPreference("t-9", Now, true, Now.AddMinutes(-5), Now.AddMinutes(-1), Now.AddHours(1), "Alias");
        store.Save(Scope(Viewer), full);
        Assert.Equal(full, store.Load(Scope(Viewer))["t-9"]);

        store.Save(Scope(Viewer), new NoeThreadPreference("t-9"));
        Assert.Empty(store.Load(Scope(Viewer)));
    }

    [Fact]
    public void Store_refuses_credential_like_and_overlong_aliases()
    {
        Assert.Null(NoeThreadPreference.NormalizeAlias("ghp_" + new string('a', 30)));
        Assert.Null(NoeThreadPreference.NormalizeAlias("   "));
        Assert.Equal(NoeThreadPreference.MaxAliasChars, NoeThreadPreference.NormalizeAlias(new string('x', 500))!.Length);
        Assert.Equal("a b", NoeThreadPreference.NormalizeAlias(" a\nb "));

        var store = new SqliteNoeThreadPreferenceStore(Path.Combine(_dir.FullName, "a.db"));
        store.Save(Scope(Viewer), new NoeThreadPreference("t-1", PinnedAt: Now, Alias: "password=hunter2hunter2"));
        Assert.Null(store.Load(Scope(Viewer))["t-1"].Alias);
    }

    [Fact]
    public void In_memory_store_isolates_viewers()
    {
        var store = new InMemoryNoeThreadPreferenceStore();
        store.Save(Scope(Viewer), new NoeThreadPreference("t-1", ArchivedAt: Now));
        Assert.Single(store.Load(Scope(Viewer)));
        Assert.Empty(store.Load(Scope(OtherViewer)));
        store.Save(Scope(Viewer), new NoeThreadPreference("t-1"));
        Assert.Empty(store.Load(Scope(Viewer)));
    }

    [Fact]
    public void Factory_uses_sqlite_next_to_configured_ui_state_path()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeBlazorUi(o => o.DatabasePath = Path.Combine(_dir.FullName, "ui-state.db")).AddBlueprintTestServices();
        using var provider = services.BuildServiceProvider();
        var store = Assert.IsType<SqliteNoeThreadPreferenceStore>(provider.GetRequiredService<INoeThreadPreferenceStore>());
        Assert.Equal(Path.Combine(_dir.FullName, "thread-prefs.db"), store.DatabasePath);
    }

    [Fact]
    public void Factory_falls_back_to_memory_without_a_data_directory()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        using var provider = services.BuildServiceProvider();
        Assert.IsType<InMemoryNoeThreadPreferenceStore>(provider.GetRequiredService<INoeThreadPreferenceStore>());
    }

    // ------------------------------------------------------------------ arrangement

    [Fact]
    public void Arrange_puts_pinned_first_then_working_then_recent_and_hides_archived_and_snoozed()
    {
        var threads = new[]
        {
            Node("old", "Old", Now.AddDays(-3)),
            Node("new", "New", Now.AddMinutes(-1)),
            Node("work", "Working", Now.AddDays(-2), ThreadStatus.Working),
            Node("pin", "Pinned", Now.AddDays(-5)),
            Node("arch", "Archived", Now),
            Node("snz", "Snoozed", Now),
        };
        var prefs = new Dictionary<string, NoeThreadPreference>
        {
            ["pin"] = new("pin", PinnedAt: Now),
            ["arch"] = new("arch", ArchivedAt: Now),
            ["snz"] = new("snz", SnoozedUntil: Now.AddHours(1)),
        };

        var result = NoeThreadArrangement.Arrange("noe", threads, prefs, Now);
        Assert.Equal(["pin", "work", "new", "old"], result.Rows.Select(r => r.Thread.ThreadId.Value));
        Assert.Equal(2, result.HiddenCount);

        var all = NoeThreadArrangement.Arrange("noe", threads, prefs, Now, showHidden: true);
        Assert.Equal(["pin", "work", "new", "old", "arch", "snz"], all.Rows.Select(r => r.Thread.ThreadId.Value));
        Assert.All(all.Rows.TakeLast(2), r => Assert.True(r.IsHidden));

        // An expired snooze returns the thread to the list.
        var later = NoeThreadArrangement.Arrange("noe", threads, prefs, Now.AddHours(2));
        Assert.Contains(later.Rows, r => r.Thread.ThreadId.Value == "snz" && !r.IsHidden && r.IsUnread);
    }

    [Fact]
    public void Unread_rules_cover_marked_updated_since_seen_snooze_wake_and_never_seen()
    {
        var thread = Node("t", "T", Now);
        Assert.False(NoeThreadArrangement.IsUnread(thread, new("t"), Now));
        Assert.True(NoeThreadArrangement.IsUnread(thread, new("t", MarkedUnread: true), Now));
        Assert.True(NoeThreadArrangement.IsUnread(thread, new("t", SeenAt: Now.AddMinutes(-1)), Now));
        Assert.False(NoeThreadArrangement.IsUnread(thread, new("t", SeenAt: Now), Now));
        Assert.False(NoeThreadArrangement.IsUnread(thread, new("t", SeenAt: Now, SnoozedUntil: Now.AddHours(1)), Now));
        Assert.True(NoeThreadArrangement.IsUnread(thread, new("t", SeenAt: Now, SnoozedUntil: Now.AddHours(1)), Now.AddHours(2)));
    }

    [Fact]
    public void Filter_matches_alias_title_status_repo_and_flags_and_reaches_hidden_threads()
    {
        var threads = new[]
        {
            Node("a", "Fix login", Now, line: "running tests"),
            Node("b", "Docs pass", Now.AddMinutes(-1)),
            Node("c", "Archived spike", Now.AddMinutes(-2)),
        };
        var prefs = new Dictionary<string, NoeThreadPreference>
        {
            ["b"] = new("b", PinnedAt: Now, Alias: "Readme rewrite"),
            ["c"] = new("c", ArchivedAt: Now),
        };

        string[] Ids(string filter) => NoeThreadArrangement.Arrange("noe", threads, prefs, Now, filter).Rows.Select(r => r.Thread.ThreadId.Value).ToArray();
        Assert.Equal(["a"], Ids("LOGIN"));
        Assert.Equal(["a"], Ids("running"));
        Assert.Equal(["b"], Ids("readme"));
        Assert.Equal(["b"], Ids("docs"));
        Assert.Equal(["b"], Ids("is:pinned"));
        Assert.Equal(["c"], Ids("spike"));
        Assert.Equal(["c"], Ids("is:archived"));
        Assert.Equal(["b", "a", "c"], Ids("api")); // pinned first, hidden last
        Assert.Empty(Ids("fix docs"));
    }

    [Fact]
    public void Arrange_ignores_preferences_for_threads_outside_the_authorized_tree_and_escapes_hrefs()
    {
        var threads = new[] { Node("t/1?x", "Mine", Now), Node("t/1?x", "Dup", Now) };
        var prefs = new Dictionary<string, NoeThreadPreference>
        {
            ["foreign"] = new("foreign", PinnedAt: Now, Alias: "Leaked"),
        };
        var result = NoeThreadArrangement.Arrange("my proj", threads, prefs, Now, showHidden: true);
        var row = Assert.Single(result.Rows);
        Assert.Equal("/p/my%20proj/t/t%2F1%3Fx", row.Href);
        Assert.DoesNotContain(result.Rows, r => r.Title == "Leaked");
    }

    [Fact]
    public void Snooze_presets_are_relative_to_now()
    {
        Assert.Equal(Now.AddHours(1), NoeThreadArrangement.SnoozeUntil(NoeThreadSnooze.OneHour, Now));
        Assert.Equal(Now.AddDays(1), NoeThreadArrangement.SnoozeUntil(NoeThreadSnooze.Tomorrow, Now));
        Assert.Equal(Now.AddDays(7), NoeThreadArrangement.SnoozeUntil(NoeThreadSnooze.NextWeek, Now));
    }

    // ------------------------------------------------------------------ component

    private sealed class FixedClock(DateTimeOffset now) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => now;
    }

    private sealed class TestNavigationManager : NavigationManager
    {
        public TestNavigationManager(string relative) => Initialize("http://localhost/", "http://localhost/" + relative.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options) => Uri = ToAbsoluteUri(uri).ToString();
    }

    private static ProjectBotSummary Summary(ProjectId id, string slug = "noe") =>
        new(id, slug, "Noe", "#3d9cff", new ThreadId("bot"), ThreadStatus.Idle, 0, 0, 0, false, 1, Now);

    private static async Task<(string Html, INoeProjectThreadTreeService Tree, INoeThreadPreferenceStore Store)> RenderInboxAsync(
        ProjectThreadTreeProjection? tree, Action<INoeThreadPreferenceStore>? seed = null, string route = "/", ViewerContext? viewer = null)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<NavigationManager>(new TestNavigationManager(route));
        services.AddSingleton<TimeProvider>(new FixedClock(Now));
        var store = new InMemoryNoeThreadPreferenceStore();
        seed?.Invoke(store);
        services.AddSingleton<INoeThreadPreferenceStore>(store);
        var treeService = Substitute.For<INoeProjectThreadTreeService>();
        treeService.GetTreeAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>()).Returns(tree);
        services.AddSingleton(treeService);
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        await using var state = new NoeAppState(provider);
        state.UseViewer(viewer ?? Viewer);

        await using var renderer = new HtmlRenderer(provider, provider.GetRequiredService<ILoggerFactory>());
        var html = await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<InboxProject>(ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(InboxProject.Project)] = Summary(Project),
                [nameof(InboxProject.StartExpanded)] = true,
                [nameof(InboxProject.AppState)] = state,
            }));
            return root.ToHtmlString();
        });
        return (WebUtility.HtmlDecode(html), treeService, store);
    }

    private static ProjectThreadTreeProjection Tree(ProjectId project, params ProjectThreadTreeNode[] agents) =>
        new(project, "noe", new ThreadId("bot"), agents.Length, 0, agents.Length + 1,
            [Node("bot", "Project Bot", Now, kind: ThreadKind.Bot, children: agents)]);

    [GeneratedRegex("href=\"(/p/[^\"]+)\"")]
    private static partial Regex HrefPattern();

    [Fact]
    public async Task Inbox_project_renders_personal_order_alias_flags_and_only_authorized_links()
    {
        var tree = Tree(Project,
            Node("t-old", "Old work", Now.AddDays(-1)),
            Node("t-pin", "Shared title", Now.AddDays(-3)),
            Node("t-arch", "Archived one", Now),
            Node("t-unread", "Fresh", Now));
        var (html, service, _) = await RenderInboxAsync(tree, store =>
        {
            var scope = Scope(Viewer);
            store.Save(scope, new NoeThreadPreference("t-pin", PinnedAt: Now, Alias: "My pinned"));
            store.Save(scope, new NoeThreadPreference("t-arch", ArchivedAt: Now));
            store.Save(scope, new NoeThreadPreference("t-unread", MarkedUnread: true));
            store.Save(scope, new NoeThreadPreference("t-foreign", PinnedAt: Now, Alias: "Not in tree"));
        });

        var hrefs = HrefPattern().Matches(html).Select(m => m.Groups[1].Value).ToList();
        Assert.Equal(["/p/noe", "/p/noe/t/t-pin", "/p/noe/t/t-unread", "/p/noe/t/t-old"], hrefs);
        Assert.Contains("My pinned", html);
        Assert.DoesNotContain("Not in tree", html);
        Assert.DoesNotContain("Archived one", html);
        Assert.Contains("Archived and snoozed (1)", html);
        Assert.Contains("data-pinned=\"true\"", html);
        Assert.Contains("data-unread=\"true\"", html);
        Assert.Contains("aria-label=\"Thread actions for My pinned\"", html);
        Assert.Contains("aria-haspopup=\"menu\"", html);
        // Parent sidebar markup is preserved on every thread link.
        Assert.Equal(4, Regex.Count(html, "class=\"noe-rail-row noe-rail-child( is-active)?\""));
        Assert.DoesNotContain("noe-thread-filter", html); // short list: no filter box

        // Reading the tree is the only service call; personal actions never touch the shared lifecycle.
        await service.ReceivedWithAnyArgs(1).GetTreeAsync(default!, default);
        await service.DidNotReceiveWithAnyArgs().SpawnChildThreadAsync(default!, default, default!);
    }

    [Fact]
    public async Task Inbox_project_preferences_of_another_viewer_do_not_apply()
    {
        var tree = Tree(Project, Node("t-a", "Alpha", Now), Node("t-b", "Beta", Now.AddDays(-1)));
        var (html, _, _) = await RenderInboxAsync(tree, store =>
        {
            store.Save(Scope(OtherViewer), new NoeThreadPreference("t-a", ArchivedAt: Now, Alias: "Their alias"));
        });

        Assert.Contains("Alpha", html);
        Assert.DoesNotContain("Their alias", html);
        Assert.DoesNotContain("Archived and snoozed", html);
    }

    [Fact]
    public async Task Inbox_project_drops_a_tree_for_a_different_project()
    {
        var (html, _, _) = await RenderInboxAsync(Tree(new ProjectId("prj-someone-elses"), Node("t-x", "Foreign thread", Now)));
        Assert.DoesNotContain("Foreign thread", html);
        Assert.DoesNotContain("/t/t-x", html);
        Assert.Contains("No worker threads yet", html);
    }

    [Fact]
    public async Task Inbox_project_shows_filter_for_long_lists_and_marks_the_open_thread_seen()
    {
        var agents = Enumerable.Range(0, InboxProject.FilterThreshold)
            .Select(i => Node($"t-{i}", $"Thread {i}", Now.AddMinutes(-i))).ToArray();
        var (html, _, store) = await RenderInboxAsync(Tree(Project, agents), s =>
            s.Save(Scope(Viewer), new NoeThreadPreference("t-2", MarkedUnread: true)), route: "/p/noe/t/t-2");

        Assert.Contains("class=\"noe-thread-filter__input\"", html);
        Assert.Contains("aria-label=\"Filter Noe threads\"", html);
        var seen = store.Load(Scope(Viewer))["t-2"];
        Assert.False(seen.MarkedUnread);
        Assert.Equal(Now, seen.SeenAt);
    }

    [Fact]
    public async Task Inbox_project_without_viewer_renders_no_thread_links()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddBlueprintTestServices();
        services.AddSingleton<NavigationManager>(new TestNavigationManager("/"));
        var treeService = Substitute.For<INoeProjectThreadTreeService>();
        services.AddSingleton(treeService);
        await using var provider = services.BuildServiceProvider();
        await using var renderer = new HtmlRenderer(provider, provider.GetRequiredService<ILoggerFactory>());
        var html = await renderer.Dispatcher.InvokeAsync(async () =>
            (await renderer.RenderComponentAsync<InboxProject>(ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(InboxProject.Project)] = Summary(Project),
                [nameof(InboxProject.StartExpanded)] = true,
            }))).ToHtmlString());

        Assert.DoesNotContain("/t/", html);
        await treeService.DidNotReceiveWithAnyArgs().GetTreeAsync(default!, default);
    }

    // ------------------------------------------------------------------ CSS contract

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return dir.FullName;
    }

    [GeneratedRegex(@"(?<sel>[^{}@/]+?)\s*\{", RegexOptions.Multiline)]
    private static partial Regex RulePattern();

    [GeneratedRegex(@"@[^{]+\{")]
    private static partial Regex AtRulePattern();

    [GeneratedRegex(@"/\*[\s\S]*?\*/")]
    private static partial Regex CommentPattern();

    [Fact]
    public void Thread_actions_css_is_scoped_compact_and_touch_sized()
    {
        var css = CommentPattern().Replace(File.ReadAllText(Path.Combine(RepoRoot(), "src/Noe.Web/wwwroot/css/thread-actions.css")), "");
        Assert.Contains("min-block-size: 32px", css);
        Assert.Contains("min-block-size: 44px", css);
        Assert.Contains("@media (max-width: 860px)", css);
        Assert.Contains("prefers-reduced-motion", css);

        // Every selector outside at-rule headers targets only this feature's own classes.
        var rules = AtRulePattern().Replace(css, "");
        var selectors = RulePattern().Matches(rules)
            .SelectMany(m => m.Groups["sel"].Value.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries))
            .ToList();
        Assert.NotEmpty(selectors);
        Assert.All(selectors, selector => Assert.StartsWith(".noe-thread-", selector));
    }
}
