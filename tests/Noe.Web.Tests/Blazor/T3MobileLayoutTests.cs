using System.Diagnostics;
using System.Net;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;
using Noe.Web.Tests.Assets;

namespace Noe.Web.Tests.Blazor;

public sealed class T3MobileLayoutTests
{
    private sealed class Viewer : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) =>
            ValueTask.FromResult<ViewerContext?>(new(SeededIds.UserMario, "Mario", "mario", SeededIds.Workspace, WorkspaceRole.Owner));
    }

    private sealed class Navigation : NavigationManager
    {
        public Navigation() => Initialize("http://localhost/", "http://localhost/p/noe");
    }

    private static async Task<string> RenderShellAsync(bool project)
    {
        await using var services = new ServiceCollection()
            .AddLogging()
            .AddNoeSeededProjections()
            .AddNoeBlazorUi().AddBlueprintTestServices()
            .AddSingleton<INoeBlazorViewerAccessor>(new Viewer())
            .AddSingleton<NavigationManager>(new Navigation())
            .BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            RenderFragment body = builder =>
            {
                if (!project) return;
                builder.OpenComponent<ProjectBot>(0);
                builder.AddAttribute(1, nameof(ProjectBot.Slug), "noe");
                builder.AddAttribute(2, nameof(ProjectBot.WorkerThreadId), "worker-1");
                builder.CloseComponent();
            };
            var root = await renderer.RenderComponentAsync<MainLayout>(ParameterView.FromDictionary(
                new Dictionary<string, object?> { [nameof(MainLayout.Body)] = body }));
            if (!project)
                services.GetRequiredService<NoeAppState>().ToggleNav(true);
            return WebUtility.HtmlDecode(root.ToHtmlString());
        });
    }

    [Fact]
    public async Task MainLayout_RendersDrawerWithBackdropAndNavigation()
    {
        var html = await RenderShellAsync(project: false);
        Assert.Contains("noe-app__mobilebar", html);
        Assert.Contains("aria-controls=\"noe-app-nav\" aria-expanded=\"true\"", html);
        Assert.Contains("data-nav-open=\"true\"", html);
        Assert.Contains("id=\"noe-app-nav\"", html);
        // One nav element serves both the desktop rail and the phone drawer: ids and controls never repeat.
        Assert.Single(System.Text.RegularExpressions.Regex.Matches(html, "id=\"noe-app-nav\""));
        Assert.Single(System.Text.RegularExpressions.Regex.Matches(html, "<nav\\b"));
        Assert.Contains("aria-label=\"Close navigation\"", html);
        Assert.Contains("noe-app__scrim", html);
        Assert.Contains("noe-app__unread", html);
        Assert.Contains("href=\"/settings\"", html);
        Assert.DoesNotContain("href=\"/fleet\"", html);
        Assert.Contains("noe-rail-inbox", html);
        Assert.Contains("requests need you", html);
        Assert.Contains("Open command palette", html);
        Assert.DoesNotContain("noe-app__threads", html);
    }

    [Fact]
    public async Task ProjectBot_SharesTitleAndThreadsWithMobileBarAndUsesOnlyPaneTabsInSplitView()
    {
        var html = await RenderShellAsync(project: true);
        var header = html[..html.IndexOf("</header>", StringComparison.Ordinal)];
        Assert.Contains("noe-app__botname\">Noe", header);
        Assert.DoesNotContain("noe-app__status", header);
        Assert.Contains("noe-chat-tools-trigger", header);
        Assert.Contains("Open Threads (0)", header);
        Assert.DoesNotContain("noe-app__threadcount", header);
        Assert.Contains("aria-expanded=\"true\"", header);
        Assert.DoesNotContain("noe-project-panels", html);
        foreach (var tab in new[] { "Code", "Diffs", "Workers", "Terminal", "Soul", "Routines" })
            Assert.Contains($"id=\"noe-sp-tab-{tab}\"", html);
        Assert.Contains("noe-botpage__backdrop", html);
        Assert.Contains("data-tab=\"workers\"", html);
        Assert.Contains("aria-label=\"Close side pane\"", html);
        Assert.DoesNotContain("datastar", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("kanban", html, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void ShellCss_UsesSafeAreasReducedMotionAndAuditedColors()
    {
        const string file = "t3-mobile-shell.css";
        var audit = new DesignSystemAuditTests();
        audit.AuditedStylesheet_ExistsAndHasBalancedBracesAndDelimiters(file);
        audit.TokensAndBlazorStylesheets_ContainZeroBannedVioletLiteralsAnywhere(file);
        var css = File.ReadAllText(Path.Combine(WebRoot(), "css", file));
        foreach (var edge in new[] { "top", "right", "bottom", "left" })
            Assert.Contains($"env(safe-area-inset-{edge})", css);
        Assert.Contains("prefers-reduced-motion: reduce", css);
        Assert.Contains("max-width: 860px", css);
        Assert.DoesNotContain("datastar", css, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ShellScript_PassesNodeSyntaxCheck()
    {
        using var process = Process.Start(new ProcessStartInfo("node")
        {
            ArgumentList = { "--check", Path.Combine(WebRoot(), "js", "noe-ui.js") },
            UseShellExecute = false,
            RedirectStandardError = true
        })!;
        var errors = process.StandardError.ReadToEndAsync();
        await process.WaitForExitAsync();
        Assert.True(process.ExitCode == 0, await errors);
    }

    private static string WebRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return Path.Combine(dir.FullName, "src", "Noe.Web", "wwwroot");
    }
}
