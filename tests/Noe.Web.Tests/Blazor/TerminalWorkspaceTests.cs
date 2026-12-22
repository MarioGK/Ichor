using System.Net;
using System.Runtime.CompilerServices;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Primitives;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// T3-style terminal tabs / splits (parity 9.2) and the project preview pane (parity 9.5): the pure layout model, the
/// preview URL policy, and static renders of <see cref="TerminalWorkspace"/> and <see cref="ProjectPreviewPane"/>.
/// </summary>
public sealed class TerminalWorkspaceTests
{
    private static readonly SeededTerminalSession Term =
        new("thr-noe-bot", new SandboxId("local"), "Local host", "/bin/bash", "/srv/git/noe", false, "");

    // ------------------------------------------------------------------ layout model

    [Fact]
    public void Layout_StartsWithOneFocusedTerminal()
    {
        var layout = new NoeTerminalLayout();

        var group = Assert.Single(layout.Groups);
        var pane = Assert.Single(group.Panes);
        Assert.Equal(group.Id, layout.ActiveGroupId);
        Assert.Equal(pane.Id, layout.ActivePaneId);
        Assert.Equal("Terminal 1", NoeTerminalLayout.Label(group));
    }

    [Fact]
    public void Layout_NewTabAndSplitsFocusTheNewTerminal()
    {
        var layout = new NoeTerminalLayout();
        Assert.True(layout.NewTerminal());
        Assert.Equal(2, layout.Groups.Count);
        Assert.Equal(layout.Groups[1].Id, layout.ActiveGroupId);

        Assert.True(layout.Split(NoeTerminalSplit.Down));
        var active = layout.ActiveGroup!;
        Assert.Equal(NoeTerminalSplit.Down, active.Split);
        Assert.Equal(2, active.Panes.Count);
        Assert.Equal(active.Panes[1].Id, layout.ActivePaneId);
        Assert.Equal("Terminal 2 +1", NoeTerminalLayout.Label(active));
        Assert.Equal(3, layout.TerminalCount);
    }

    [Fact]
    public void Layout_SplitInsertsNextToTheFocusedPane()
    {
        var layout = new NoeTerminalLayout();
        layout.Split(NoeTerminalSplit.Right);
        layout.FocusPane(layout.Groups[0].Panes[0].Id);
        layout.Split(NoeTerminalSplit.Right);

        Assert.Equal(["tp-1", "tp-3", "tp-2"], layout.Groups[0].Panes.Select(p => p.Id));
        Assert.Equal("tp-3", layout.ActivePaneId);
    }

    [Fact]
    public void Layout_CapsSplitsPerTabAndTerminalsPerPane()
    {
        var layout = new NoeTerminalLayout();
        for (int i = 1; i < NoeTerminalLayout.MaxPanesPerGroup; i++)
            Assert.True(layout.Split(NoeTerminalSplit.Right));
        Assert.False(layout.CanSplit);
        Assert.False(layout.Split(NoeTerminalSplit.Right));

        while (layout.CanAddTerminal)
            Assert.True(layout.NewTerminal());

        Assert.Equal(NoeTerminalLayout.MaxTerminals, layout.TerminalCount);
        Assert.False(layout.NewTerminal());
        Assert.False(layout.Split(NoeTerminalSplit.Down));
        Assert.Equal(NoeTerminalLayout.MaxTerminals, layout.TerminalCount);
    }

    [Fact]
    public void Layout_ClosingPanesMovesFocusAndRemovesEmptyTabs()
    {
        var layout = new NoeTerminalLayout();
        layout.Split(NoeTerminalSplit.Right);   // tg-1: tp-1, tp-2 (focused)
        layout.NewTerminal();                     // tg-2: tp-3 (focused)

        Assert.True(layout.Close("tp-3"));
        Assert.Single(layout.Groups);
        Assert.Equal("tg-1", layout.ActiveGroupId);
        Assert.Equal("tp-1", layout.ActivePaneId);

        Assert.True(layout.Close("tp-1"));
        Assert.Equal("tp-2", layout.ActivePaneId);
        Assert.False(layout.Close("tp-404"));

        Assert.True(layout.CloseGroup("tg-1"));
        Assert.Empty(layout.Groups);
        Assert.Null(layout.ActiveGroupId);
        Assert.Null(layout.ActivePaneId);
        Assert.False(layout.CanSplit);

        Assert.True(layout.NewTerminal());
        Assert.Equal("Terminal 4", NoeTerminalLayout.Label(layout.Groups[0]));
    }

    [Fact]
    public void Layout_CycleWrapsBothWays()
    {
        var layout = new NoeTerminalLayout();
        layout.NewTerminal();
        layout.NewTerminal();
        Assert.Equal("tg-3", layout.ActiveGroupId);

        layout.Cycle(1);
        Assert.Equal("tg-1", layout.ActiveGroupId);
        layout.Cycle(-1);
        Assert.Equal("tg-3", layout.ActiveGroupId);
        layout.Cycle(-1);
        Assert.Equal("tg-2", layout.ActiveGroupId);
        Assert.Equal("tp-2", layout.ActivePaneId);
    }

    // ------------------------------------------------------------------ preview URL policy

    [Theory]
    [InlineData("https://noe-pr-142.mesh.internal", "https://noe-pr-142.mesh.internal/")]
    [InlineData("  https://preview.example.com/app?x=1#top ", "https://preview.example.com/app?x=1#top")]
    [InlineData("https://8.8.8.8/", "https://8.8.8.8/")]
    public void PreviewPolicy_AllowsPublicHttpsUrls(string input, string expected)
    {
        var check = NoePreviewUrlPolicy.Check(input, "https://noe.example.org/");
        Assert.True(check.Allowed, check.Reason);
        Assert.Equal(expected, check.Url);
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("preview.example.com")]
    [InlineData("/p/noe")]
    [InlineData("http://preview.example.com")]
    [InlineData("javascript:alert(1)")]
    [InlineData("data:text/html,<script>alert(1)</script>")]
    [InlineData("file:///etc/passwd")]
    [InlineData("https://user:pw@preview.example.com")]
    [InlineData("https://localhost:5173")]
    [InlineData("https://app.localhost")]
    [InlineData("https://127.0.0.1")]
    [InlineData("https://10.1.2.3")]
    [InlineData("https://172.16.0.1")]
    [InlineData("https://192.168.1.10")]
    [InlineData("https://169.254.169.254/latest/meta-data")]
    [InlineData("https://100.64.0.1")]
    [InlineData("https://0.0.0.0")]
    [InlineData("https://[::1]/")]
    [InlineData("https://[fe80::1]/")]
    [InlineData("https://[fd00::1]/")]
    [InlineData("https://[::ffff:127.0.0.1]/")]
    [InlineData("https://noe.example.org/p/noe")]
    [InlineData("https://NOE.example.org:443/")]
    [InlineData("https://preview.example.com/a b")]
    public void PreviewPolicy_RefusesUnsafeUrls(string? input)
    {
        var check = NoePreviewUrlPolicy.Check(input, "https://noe.example.org/");
        Assert.False(check.Allowed);
        Assert.Null(check.Url);
        Assert.False(string.IsNullOrWhiteSpace(check.Reason));
    }

    [Fact]
    public void PreviewPolicy_RefusesOverlongUrls()
    {
        var check = NoePreviewUrlPolicy.Check("https://preview.example.com/" + new string('a', NoePreviewUrlPolicy.MaxLength));
        Assert.False(check.Allowed);
    }

    [Fact]
    public void PreviewPolicy_SandboxNeverGrantsTopNavigationOrPopups()
    {
        Assert.DoesNotContain("allow-top-navigation", NoePreviewUrlPolicy.IframeSandbox);
        Assert.DoesNotContain("allow-popups", NoePreviewUrlPolicy.IframeSandbox);
        Assert.DoesNotContain("allow-downloads", NoePreviewUrlPolicy.IframeSandbox);
    }

    // ------------------------------------------------------------------ renders

    [Fact]
    public async Task Workspace_RendersOneTerminalTabWithSplitActionsAndHiddenPreview()
    {
        var html = await RenderAsync<TerminalWorkspace>(new()
        {
            [nameof(TerminalWorkspace.Terminal)] = Term,
            [nameof(TerminalWorkspace.Previews)] = Array.Empty<SeededPreviewEnvironment>()
        });

        Assert.Contains("aria-label=\"Terminals\"", html);
        Assert.Contains("Terminal 1", html);
        Assert.Contains("aria-label=\"New terminal\"", html);
        Assert.Contains("aria-label=\"Split terminal right\"", html);
        Assert.Contains("aria-label=\"Split terminal down\"", html);
        // Tabs stay closable and the reconnect action keeps an accessible name when it collapses to an icon.
        Assert.Contains("aria-label=\"Close Terminal 1\"", html);
        Assert.Contains("aria-label=\"Reconnect terminal\"", html);
        // Icon conventions: a terminal icon per tab, columns-2 / rows-2 splits, x to close, plug to reconnect.
        Assert.Matches(@"role=""tab"" class=""noe-termtabs__tabbtn[^>]*>\s*<svg[^>]*><use href=""[^""]*#icon-terminal""", html);
        Assert.Matches(@"aria-label=""Split terminal right""[^>]*>\s*<svg[^>]*data-icon=""columns-2""", html);
        Assert.Matches(@"aria-label=""Split terminal down""[^>]*>\s*<svg[^>]*data-icon=""rows-2""", html);
        Assert.Matches(@"aria-label=""Close focused terminal""[^>]*>\s*<svg[^>]*><use href=""[^""]*#icon-x""", html);
        Assert.Matches(@"aria-label=""Reconnect terminal""[^>]*>\s*<svg[^>]*><use href=""[^""]*#icon-plug""", html);
        Assert.Contains("data-pane-id=\"tp-1\"", html);
        Assert.Equal(1, Count(html, "class=\"noe-term\""));
        Assert.Contains("noe · bash", WebUtility.HtmlDecode(html));
        Assert.Contains("#1 · Local host · /bin/bash · /srv/git/noe", WebUtility.HtmlDecode(html));
        Assert.Contains("class=\"noe-term__dot\"", html);
        Assert.Contains("No sandbox previews are published for this project yet.", html);
        Assert.DoesNotContain("<iframe", html);
        // The view switch hides the preview panel until the viewer picks it.
        Assert.Matches("id=\"[^\"]+-preview\"[^>]*hidden", html);
    }

    [Fact]
    public async Task Workspace_WithoutTerminalShowsHonestUnavailableStateButKeepsPreview()
    {
        var html = await RenderAsync<TerminalWorkspace>(new()
        {
            [nameof(TerminalWorkspace.Terminal)] = null,
            [nameof(TerminalWorkspace.StartOnPreview)] = true
        });

        Assert.Contains("No sandbox terminal is attached to this Project Bot yet.", html);
        Assert.DoesNotContain("class=\"noe-term\"", html);
        Assert.DoesNotContain("aria-label=\"New terminal\"", html);
        Assert.Contains("Open an https URL", html);
    }

    [Fact]
    public async Task Preview_ListsPublishedPreviewsButFramesNothingBeforeAClick()
    {
        var html = await RenderAsync<ProjectPreviewPane>(new()
        {
            [nameof(ProjectPreviewPane.Previews)] = new SeededPreviewEnvironment[]
            {
                new("prv-web-142", "Noe.Web PR #142", "https://noe-pr-142.mesh.internal", "Healthy", "abc1234"),
                new("prv-plain", "Plain HTTP build", "http://insecure.example.com", "Healthy", "def5678"),
                new("prv-meta", "Metadata probe", "https://169.254.169.254/", "Healthy", "0000000")
            }
        });

        Assert.Contains("data-preview-id=\"prv-web-142\"", html);
        Assert.Equal(1, Count(html, "Load preview"));
        Assert.Contains("Unavailable: Only https:// previews are allowed.", html);
        Assert.Contains("Unavailable: Loopback, private, and link-local addresses cannot be previewed.", html);
        Assert.DoesNotContain("<iframe", html);
        Assert.DoesNotContain("insecure.example.com\"", html);
        Assert.Contains("type=\"url\"", html);
    }

    [Fact]
    public void SidePane_EmbedsTerminalWorkspaceAndAppLinksItsStylesheet()
    {
        var root = RepoRoot();
        var sidePane = File.ReadAllText(Path.Combine(root, "src", "Noe.Web", "Blazor", "Components", "SidePane.razor"));

        Assert.Contains("<TerminalWorkspace", sidePane);
        Assert.DoesNotContain("<TerminalPane", sidePane);
        Assert.Contains("/css/terminal-tabs.css", Noe.Web.Assets.NoeStylesheetBundle.Files);
        Assert.Contains("/css/wterm.css", Noe.Web.Assets.NoeStylesheetBundle.Files);
        Assert.True(File.Exists(Path.Combine(root, "src", "Noe.Web", "wwwroot", "css", "terminal-tabs.css")));
        Assert.True(File.Exists(Path.Combine(root, "src", "Noe.Web", "wwwroot", "css", "wterm.css")));
        Assert.True(File.Exists(Path.Combine(root, "src", "Noe.Web", "wwwroot", "js", "wterm", "wterm.js")));
        Assert.True(File.Exists(Path.Combine(root, "src", "Noe.Web", "wwwroot", "js", "wterm", "wterm.wasm")));
    }

    private static int Count(string haystack, string needle)
    {
        int count = 0;
        for (int at = haystack.IndexOf(needle, StringComparison.Ordinal); at >= 0; at = haystack.IndexOf(needle, at + needle.Length, StringComparison.Ordinal))
            count++;
        return count;
    }

    private static string RepoRoot([CallerFilePath] string source = "")
    {
        // Walk up from this source file so out-of-tree artifact paths still find the checkout.
        var root = new DirectoryInfo(Path.GetDirectoryName(source) ?? AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Noe.slnx")))
            root = root.Parent;
        Assert.NotNull(root);
        return root.FullName;
    }

    private static async Task<string> RenderAsync<T>(Dictionary<string, object?> parameters) where T : IComponent
    {
        await using var services = new ServiceCollection().AddLogging().AddBlueprintTestServices().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var root = await renderer.RenderComponentAsync<T>(ParameterView.FromDictionary(parameters));
            return root.ToHtmlString();
        });
    }
}
