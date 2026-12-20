using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// End-to-end Blazor Interactive Server render tests for demo and onboarding flows against the real
/// <see cref="SeededNoeProjectionReader"/> with <see cref="NoeWebOptions.AllowAnonymousLocalViewer"/> enabled:
/// covers every Blazor route (<c>/</c>, <c>/p/{slug}</c>, <c>/sandboxes</c>, <c>/recoverability</c>, <c>/events</c>,
/// <c>/analytics</c>, <c>/audit</c>, <c>/onboarding</c>, <c>/settings</c>, <c>CommandPalette</c>) and verifies zero
/// exceptions, zero Datastar attributes, and valid Interactive Server Blazor markup.
/// </summary>
public sealed partial class DemoAndOnboardingFlowTests(DemoAndOnboardingFlowTests.ReadOnlyInteractiveServerFixture sharedHost)
    : IClassFixture<DemoAndOnboardingFlowTests.ReadOnlyInteractiveServerFixture>
{
    public sealed class ReadOnlyInteractiveServerFixture : IAsyncLifetime
    {
        private InteractiveServerHost? _host;

        public HttpClient Client => (_host ?? throw new InvalidOperationException("Host not initialized.")).Client;

        public async Task InitializeAsync() =>
            _host = await InteractiveServerHost.StartAsync(allowAnonymousLocalViewer: true);

        public async Task DisposeAsync()
        {
            if (_host is not null)
                await _host.DisposeAsync();
        }
    }

    private sealed class TestNavigationManager : NavigationManager
    {
        public TestNavigationManager(string relativeUri) =>
            Initialize("http://localhost/", "http://localhost/" + relativeUri.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options) =>
            Uri = ToAbsoluteUri(uri).ToString();
    }

    private sealed class InteractiveServerHost : IAsyncDisposable
    {
        private readonly WebApplication _app;

        private InteractiveServerHost(WebApplication app, HttpClient client)
        {
            _app = app;
            Client = client;
        }

        public HttpClient Client { get; }

        public static async Task<InteractiveServerHost> StartAsync(bool allowAnonymousLocalViewer = true)
        {
            var builder = WebApplication.CreateBuilder();
            builder.WebHost.UseTestServer();
            builder.Logging.ClearProviders();

            builder.Services.AddRazorComponents().AddInteractiveServerComponents();
            builder.Services.AddNoeWebCore(o =>
            {
                o.AllowAnonymousLocalViewer = allowAnonymousLocalViewer;
                o.LocalWorkspaceId = SeededIds.Workspace.Value;
                o.LocalUserId = SeededIds.UserMario.Value;
            });
            builder.Services.AddNoeSeededProjections();
            builder.Services.AddSingleton<INoeRichProjectionReader>(static sp =>
                sp.GetRequiredService<SeededNoeProjectionReader>());
            builder.Services.AddNoeBlazorUi();

            var app = builder.Build();
            app.UseAntiforgery();
            app.MapRazorComponents<App>().AddInteractiveServerRenderMode();
            await app.StartAsync();

            var client = app.GetTestClient();
            return new InteractiveServerHost(app, client);
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            await _app.StopAsync();
            await _app.DisposeAsync();
        }
    }

    private static ServiceProvider CreateComponentServices(string route = "/", bool allowAnonymousLocalViewer = true)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = allowAnonymousLocalViewer;
            o.LocalWorkspaceId = SeededIds.Workspace.Value;
            o.LocalUserId = SeededIds.UserMario.Value;
        });
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeRichProjectionReader>(static sp =>
            sp.GetRequiredService<SeededNoeProjectionReader>());
        services.AddSingleton<NavigationManager>(new TestNavigationManager(route));
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        return services.BuildServiceProvider();
    }

    private static async Task<string> RenderAsync<TComponent>(
        IServiceProvider services,
        IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var loggerFactory = services.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null
                ? ParameterView.Empty
                : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<TComponent>(view);
            return root.ToHtmlString();
        });
    }

    [GeneratedRegex(
        @"data-on[:-]|data-bind(?:[:=\s>]|$)|data-signals(?:[:=\s>]|$)|data-show(?:[:=\s>]|$)|data-text(?:[:=\s>]|$)|data-attr(?:[:=\s>]|$)|data-class(?:[:=\s>]|$)|data-computed(?:[:=\s>]|$)|data-persist(?:[:=\s>]|$)|data-indicator(?:[:=\s>]|$)|data-intersects(?:[:=\s>]|$)|data-ref(?:[:=\s>]|$)|data-replace-url|data-custom-validity|datastar|/sse/app",
        RegexOptions.IgnoreCase)]
    private static partial Regex DatastarPattern();

    [GeneratedRegex(@"kanban|board__column|noe-column|data-column", RegexOptions.IgnoreCase)]
    private static partial Regex KanbanPattern();

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return dir.FullName;
    }

    private static void AssertZeroDatastar(string html)
    {
        Assert.False(string.IsNullOrWhiteSpace(html));
        Assert.DoesNotMatch(DatastarPattern(), html);
        Assert.DoesNotMatch(KanbanPattern(), html);
    }

    private static void AssertValidInteractiveServerDocument(string html, bool expectSignedIn = true)
    {
        AssertZeroDatastar(html);
        Assert.Contains("<!DOCTYPE html>", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("<script src=\"_framework/blazor.web.js\" autostart=\"false\"></script>", html, StringComparison.Ordinal);
        Assert.Contains("<!--Blazor:", html, StringComparison.Ordinal);
        Assert.Contains("\"type\":\"server\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"components-reconnect-modal\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-app\"", html, StringComparison.Ordinal);
        Assert.Contains("<nav id=\"noe-app-nav\"", html, StringComparison.Ordinal);
        Assert.Contains("<main id=\"noe-main\"", html, StringComparison.Ordinal);
        Assert.Contains("/js/noe-ui.js", html, StringComparison.Ordinal);
        Assert.Contains("/js/noe-monaco.js", html, StringComparison.Ordinal);
        Assert.Contains("/js/noe-voice.js", html, StringComparison.Ordinal);
        Assert.Contains("/js/noe-terminal.js", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Couldn't load your workspace", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Unhandled exception", html, StringComparison.OrdinalIgnoreCase);

        if (expectSignedIn)
        {
            Assert.DoesNotContain("Sign in to see your team", html, StringComparison.Ordinal);
            Assert.DoesNotContain("Sign in to see workspace operations", html, StringComparison.Ordinal);
        }
    }

    private static string Decode(string html) => WebUtility.HtmlDecode(html);

    // ------------------------------------------------------------------ Interactive Server HTTP routes

    [Theory]
    [InlineData("/", "Inbox</h1>", "Noe Bot", "TerraScale Core Bot", "Edge Proxy Bot")]
    [InlineData("/p/noe", "Noe Bot</h1>", "data-project=\"noe\"", "data-noe-checklist", "data-noe-composer")]
    [InlineData("/p/terrascale-core", "TerraScale Core Bot</h1>", "data-project=\"terrascale-core\"", "Compaction dry run completed", "data-noe-composer")]
    [InlineData("/p/edge-proxy", "Edge Proxy Bot</h1>", "data-project=\"edge-proxy\"", "All HTTP/2 ingress routes are healthy", "data-noe-composer")]
    [InlineData("/p/noe/t/thr-noe-settled-01", "Noe Bot</h1>", "data-pane-open=\"true\"", "data-tab=\"workers\"", "TopicConnectionManager")]
    [InlineData("/sandboxes", "Sandboxes</h1>", "data-section=\"sandboxes\"", "sbx-us-01", "sbx-eu-vm-02")]
    [InlineData("/recoverability", "Recoverability</h1>", "data-section=\"recoverability\"", "Last durable journal ack", "Uncertain external effects")]
    [InlineData("/events", "Events</h1>", "data-section=\"events\"", "default-pr-flow.ts", "pull_request.synchronize")]
    [InlineData("/analytics", "Analytics</h1>", "data-section=\"analytics\"", "Estimated cost", "noe-cost")]
    [InlineData("/audit", "Audit</h1>", "data-section=\"audit\"", "pow.verify", "secret.rotate")]
    [InlineData("/onboarding", "Onboarding</h1>", "data-section=\"onboarding\"", "NetBird mesh", "Golden sandbox image")]
    [InlineData("/p/demo/showcase", "Demo</h1>", "aria-label=\"Demo views\"", "aria-label=\"Sending is unavailable in Demo\"", "Read-only preview with sample data.")]
    [InlineData("/settings", "Settings</h1>", "Providers", "Enabled models", "Models")]
    [InlineData("/settings/team", "Settings</h1>", "Providers", "Create team", "aria-current=\"page\"")]
    [InlineData("/settings/voice", "Voice input order", "Model audio", "Browser speech recognition", "HomeLab speech proxy")]
    [InlineData("/settings/repositories", "Project repositories", "TerraScale Core", "Edge Proxy", "aria-label=\"Project\"")]
    [InlineData("/settings/vault", "Secret values are never displayed", "GITHUB_APP_PRIVATE_KEY", "AGENT37_MANAGEMENT_TOKEN", "DEEPSEEK_FLASH_API_KEY")]
    [InlineData("/settings/skills", "Installed skills", "dotnet-build-verify", "stacked-pr-restack", "oled-contrast-audit")]
    [InlineData("/settings/mcp", "MCP servers", "github-mcp", "sqlite-readonly", "netbird-mesh-diag")]
    [InlineData("/settings/members", "Mario Karaziaki", "dev-peer-04@mesh.internal", "PR #142 SSE Replay Walkthrough", "/s/shr-noe-demo-snapshot")]
    [InlineData("/not-found", "Page not found", "Back to inbox", "href=\"/\"", "noe-nf-title")]
    public async Task AllInteractiveServerRoutes_RenderHttp200WithValidBlazorMarkupAndZeroDatastar(
        string route,
        string expected1,
        string expected2,
        string expected3,
        string expected4)
    {
        using var response = await sharedHost.Client.GetAsync(route);
        var html = await response.Content.ReadAsStringAsync();
        var text = Decode(html);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        AssertValidInteractiveServerDocument(html);
        Assert.Contains("data-theme=\"oled\"", html, StringComparison.Ordinal);

        if (route == "/audit")
        {
            Assert.Contains("Verify proof of work", text, StringComparison.Ordinal);
            Assert.Contains("data-category=\"infrastructure\"", html, StringComparison.Ordinal);
            Assert.Contains("data-category=\"collaboration\"", html, StringComparison.Ordinal);
        }

        if (route == "/settings/repositories")
            Assert.DoesNotContain("data-noe-checklist", html, StringComparison.Ordinal);

        foreach (var expected in new[] { expected1, expected2, expected3, expected4 })
        {
            Assert.True(
                html.Contains(expected, StringComparison.Ordinal) || text.Contains(expected, StringComparison.Ordinal),
                $"Route '{route}' did not contain expected content '{expected}'.");
        }
    }

    [Fact]
    public async Task InteractiveServerHost_UnknownProjectSlug_RendersFriendlyFallbackWithZeroExceptions()
    {
        using var response = await sharedHost.Client.GetAsync("/p/nonexistent-demo-slug");
        var html = await response.Content.ReadAsStringAsync();
        var text = Decode(html);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertValidInteractiveServerDocument(html);
        Assert.Contains("No project “nonexistent-demo-slug”", text, StringComparison.Ordinal);
        Assert.Contains("Back to inbox", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task InteractiveServerHost_LegacyThemeCookie_RendersDarkDocument()
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "/onboarding");
        request.Headers.Add("Cookie", "noe-theme=light");
        using var response = await sharedHost.Client.SendAsync(request);
        var html = await response.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        AssertValidInteractiveServerDocument(html);
        Assert.Contains("data-theme=\"oled\"", html, StringComparison.Ordinal);
        Assert.Contains("content=\"#111113\"", html, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ Anonymous local viewer & onboarding

    [Fact]
    public async Task AllowAnonymousLocalViewer_ResolvesSeededOwnerViewerAgainstSeededProjectionReader()
    {
        await using var services = CreateComponentServices(route: "/", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();

        await state.EnsureInitializedAsync();

        Assert.True(state.IsInitialized);
        Assert.Null(state.LoadError);
        Assert.NotNull(state.Viewer);
        Assert.Equal(SeededIds.UserMario, state.Viewer!.UserId);
        Assert.Equal(SeededIds.Workspace, state.Viewer.WorkspaceId);
        Assert.Equal(WorkspaceRole.Owner, state.Viewer.Role);
        Assert.Equal(["noe", "terrascale-core", "edge-proxy"], state.Projects.Select(static p => p.Slug));
        Assert.Equal(3, state.NeedsYouCount);
    }

    [Fact]
    public async Task OnboardingRoute_RendersAllSixSeededReadinessChecksAsReady()
    {
        await using var services = CreateComponentServices(route: "/onboarding", allowAnonymousLocalViewer: true);

        var html = await RenderAsync<OperationalPages>(services);
        var text = Decode(html);

        AssertZeroDatastar(html);
        Assert.Contains("data-section=\"onboarding\"", html, StringComparison.Ordinal);
        Assert.Contains("Onboarding</h1>", html, StringComparison.Ordinal);

        string[] checks =
        [
            "NetBird mesh",
            "Vault",
            "Agent 37",
            "GitHub App",
            "SQLite storage",
            "Golden sandbox image"
        ];
        foreach (var check in checks)
            Assert.Contains(check, text, StringComparison.Ordinal);

        Assert.Equal(6, Regex.Matches(html, "data-available=\"true\"").Count);
        Assert.Equal(6, Regex.Matches(html, "data-state=\"done\"").Count);
        Assert.DoesNotContain("Needs setup", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingRoute_RendersIconStepperWithPerStepActions()
    {
        await using var services = CreateComponentServices(route: "/onboarding", allowAnonymousLocalViewer: true);

        var html = await RenderAsync<OperationalPages>(services);

        // Page icon tile (rocket) beside the h1, then a check/circle stepper with one action link per step.
        Assert.Matches(@"class=""noe-ops__pageicon"" data-icon=""rocket""", html);
        Assert.Equal(6, Regex.Matches(html, @"class=""noe-ops__stepmark"" data-state=""done""[^>]*>\s*<svg[^>]*data-icon=""circle-check""").Count);
        Assert.Equal(6, Regex.Matches(html, @"<a [^>]*class=""[^""]*noe-ops__stepaction").Count);
        Assert.Contains("href=\"/settings/vault\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/settings/repositories\"", html, StringComparison.Ordinal);
        Assert.Matches(@"noe-ops__readybadge""[^>]*data-icon=""shield-check""", html);
    }

    [Theory]
    [InlineData("/sandboxes", "package")]
    [InlineData("/events", "zap")]
    [InlineData("/analytics", "chart-line")]
    [InlineData("/audit", "scroll-text")]
    [InlineData("/recoverability", "life-buoy")]
    public async Task OperationalRoutes_LeadWithTheirPageIconAndBadgeStatusesWithIcons(string route, string icon)
    {
        await using var services = CreateComponentServices(route: route, allowAnonymousLocalViewer: true);

        var html = await RenderAsync<OperationalPages>(services);

        Assert.Contains($"class=\"noe-ops__pageicon\" data-icon=\"{icon}\"", html, StringComparison.Ordinal);
        Assert.Matches(@"<button[^>]*noe-ops__refresh", html);
        switch (route)
        {
            case "/sandboxes":
                // Running sandboxes carry the activity icon, rows lead with a package tile and a copy button, and
                // the inventory exports as CSV.
                Assert.Matches(@"noe-ops__state""[^>]*data-icon=""activity""", html);
                Assert.Contains("aria-label=\"Copy sandbox name sbx-us-01\"", html, StringComparison.Ordinal);
                Assert.Matches(@"<a href=""data:text/csv;charset=utf-8,Sandbox%2CPool[^""]*""[^>]*noe-ops__export", html);
                Assert.Matches(@"<a [^>]*download=""noe-sandboxes.csv""", html);
                break;
            case "/events":
                Assert.Matches(@"noe-ops__handler-state[^>]*data-active=""true""[^>]*>\s*<svg[^>]*data-icon=""circle-check""", html);
                Assert.Matches(@"noe-ops__handler-state[^>]*data-active=""false""[^>]*>\s*<svg[^>]*data-icon=""hand""", html);
                Assert.Matches(@"aria-label=""Copy event ID [^""]+""", html);
                break;
            case "/recoverability":
                Assert.Matches(@"noe-ops__health""[^>]*data-icon=""shield-check""", html);
                Assert.Matches(@"noe-ops__health""[^>]*data-icon=""triangle-alert""", html);
                Assert.Contains("1 of 9 recovery check needs attention", WebUtility.HtmlDecode(html), StringComparison.Ordinal);
                break;
            case "/analytics":
                Assert.Matches(@"noe-ops__trend""[^>]*data-direction=""(up|down|flat)""", html);
                break;
        }
    }

    [Fact]
    public void Csv_QuotesCellsAndNeutralizesFormulas()
    {
        var href = OperationalPages.Csv(["Name", "Note"], [["=cmd()", "a,b"], ["plain", "say \"hi\""]]);
        var csv = Uri.UnescapeDataString(href["data:text/csv;charset=utf-8,".Length..]);

        Assert.StartsWith("data:text/csv;charset=utf-8,", href, StringComparison.Ordinal);
        Assert.Equal("Name,Note\r\n'=cmd(),\"a,b\"\r\nplain,\"say \"\"hi\"\"\"\r\n", csv);
    }

    [Fact]
    public async Task DemoShowcase_UsesRoleIconsComposerToolbarAndStatusIcons()
    {
        await using var services = CreateComponentServices(route: "/p/demo/showcase", allowAnonymousLocalViewer: true);

        var html = await RenderAsync<DemoProject>(services);

        Assert.Contains("Demo</h1>", html, StringComparison.Ordinal);
        Assert.Matches(@"noe-showcase-chat__avatar--user""[^>]*>\s*<svg[^>]*data-icon=""user""", html);
        Assert.Matches(@"noe-showcase-chat__avatar""[^>]*>\s*<svg[^>]*>\s*<use href=""[^""]*#icon-bot""", html);
        Assert.Contains("aria-label=\"Attach a file (disabled in Demo)\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Voice input (disabled in Demo)\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Sending is unavailable in Demo\"", html, StringComparison.Ordinal);
        Assert.Equal(2, Regex.Matches(html, @"aria-label=""Copy message""").Count);
        Assert.Matches(@"noe-showcase-chat__proof""[^>]*>\s*<svg[^>]*data-icon=""shield-check""", html);
    }

    [Fact]
    public async Task AnalyticsRoute_OffersUsagePeriodsAsToggleGroupAndKeepsLoadedState()
    {
        await using var services = CreateComponentServices(route: "/analytics", allowAnonymousLocalViewer: true);

        var html = await RenderAsync<OperationalPages>(services);

        Assert.Contains("data-section=\"analytics\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-busy=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Usage period\"", html, StringComparison.Ordinal);
        foreach (var period in new[] { "Last 24 hours", "Last 7 days", "Last 30 days", "Last 90 days" })
            Assert.Contains($"aria-label=\"{period}\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("role=\"alert\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task OnboardingRoute_WhenAnonymousLocalViewerDisabled_StillRendersReadinessWithoutSignInAlert()
    {
        await using var host = await InteractiveServerHost.StartAsync(allowAnonymousLocalViewer: false);

        using var onboardingResponse = await host.Client.GetAsync("/onboarding");
        var onboardingHtml = await onboardingResponse.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, onboardingResponse.StatusCode);
        AssertValidInteractiveServerDocument(onboardingHtml, expectSignedIn: false);
        Assert.Contains("Onboarding</h1>", onboardingHtml, StringComparison.Ordinal);
        Assert.Contains("Golden sandbox image", Decode(onboardingHtml), StringComparison.Ordinal);
        Assert.DoesNotContain("Sign in to see workspace operations", onboardingHtml, StringComparison.Ordinal);

        using var homeResponse = await host.Client.GetAsync("/");
        var homeHtml = await homeResponse.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, homeResponse.StatusCode);
        AssertValidInteractiveServerDocument(homeHtml, expectSignedIn: false);
        Assert.Contains("Sign in to see your team's Project Bots.", Decode(homeHtml), StringComparison.Ordinal);

        using var sandboxesResponse = await host.Client.GetAsync("/sandboxes");
        var sandboxesHtml = await sandboxesResponse.Content.ReadAsStringAsync();

        Assert.Equal(HttpStatusCode.OK, sandboxesResponse.StatusCode);
        AssertValidInteractiveServerDocument(sandboxesHtml, expectSignedIn: false);
        Assert.Contains("Sign in to see workspace operations.", Decode(sandboxesHtml), StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ CommandPalette

    [Fact]
    public async Task CommandPalette_ClosedByDefault_RendersEmptyWithoutExceptions()
    {
        await using var services = CreateComponentServices(route: "/", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();

        var html = await RenderAsync<CommandPalette>(services);

        Assert.Equal(string.Empty, html.Trim());
    }

    [Fact]
    public async Task CommandPalette_WhenOpen_RendersAllSeededProjectBotsAndRoutesWithZeroDatastar()
    {
        await using var services = CreateComponentServices(route: "/", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        state.SetPaletteOpen(true);

        var html = await RenderAsync<CommandPalette>(services);
        var text = Decode(html);

        AssertZeroDatastar(html);
        Assert.Contains("class=\"noe-palette\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"dialog\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-modal=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"combobox\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-controls=\"noe-palette-results\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"listbox\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"option\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-selected=\"true\"", html, StringComparison.Ordinal);

        string[] expectedItems =
        [
            "Home",
            "Noe Bot",
            "TerraScale Core Bot",
            "Edge Proxy Bot",
            "Needs You queue",
            "Sandboxes",
            "Recoverability",
            "Events",
            "Analytics",
            "Audit log",
            "Settings",
            "Team subscriptions & models",
            "Voice input tiers",
            "New multi-repo project",
            "Keyboard shortcuts"
        ];
        foreach (var label in expectedItems)
            Assert.Contains(label, text, StringComparison.Ordinal);
        Assert.DoesNotContain("theme", text, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task CommandPalette_RenderedInsideMainLayout_OpensOverlayCleanlyWithSeededProjects()
    {
        await using var services = CreateComponentServices(route: "/p/noe", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        state.SetPaletteOpen(true);

        var html = await RenderAsync<MainLayout>(services, new Dictionary<string, object?>
        {
            ["Body"] = (RenderFragment)(b => b.AddMarkupContent(0, "<h1>Main body</h1>"))
        });
        var text = Decode(html);

        AssertZeroDatastar(html);
        Assert.Contains("id=\"noe-palette-title\"", html, StringComparison.Ordinal);
        Assert.Contains("TerraScale Core Bot", text, StringComparison.Ordinal);
        Assert.Contains("Edge Proxy Bot", text, StringComparison.Ordinal);
        Assert.Contains("<h1>Main body</h1>", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task CommandPalette_SeededProjectionSearch_MatchesSeededProjectsAndOperationalViews()
    {
        await using var services = CreateComponentServices(route: "/", allowAnonymousLocalViewer: true);
        var reader = services.GetRequiredService<INoeProjectionReader>();

        var projectMatches = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "terrascale", 10);
        Assert.Contains(projectMatches, static item => item.Href == "/p/terrascale-core");

        var recoverMatches = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "recoverability", 10);
        Assert.NotEmpty(recoverMatches);

        var settingsMatches = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "settings", 10);
        Assert.Contains(settingsMatches, static item => item.Href == "/settings");
    }

    // ------------------------------------------------------------------ Seeded demo interactive flows

    [Theory]
    [InlineData(NoeSidePaneTab.Checklist, "data-tab=\"checklist\"", "data-noe-checklist")]
    [InlineData(NoeSidePaneTab.Code, "data-tab=\"code\"", "BOT.md")]
    [InlineData(NoeSidePaneTab.Diffs, "data-tab=\"diffs\"", "TopicConnectionManager.cs")]
    [InlineData(NoeSidePaneTab.Workers, "data-tab=\"workers\"", "CursorRetentionPruner")]
    [InlineData(NoeSidePaneTab.Terminal, "data-tab=\"terminal\"", "sbx-us-01")]
    [InlineData(NoeSidePaneTab.Soul, "data-tab=\"soul\"", "SOUL.md")]
    [InlineData(NoeSidePaneTab.Routines, "data-tab=\"routines\"", "Routines")]
    public async Task ProjectBot_AllSidePaneTabs_RenderSeededDetailsWithZeroExceptionsAndZeroDatastar(
        NoeSidePaneTab tab,
        string expectedTabAttr,
        string expectedContent)
    {
        await using var services = CreateComponentServices(route: "/p/noe", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));
        state.OpenSidePane(tab);

        var html = await RenderAsync<ProjectBot>(services, new Dictionary<string, object?> { ["Slug"] = "noe" });
        var text = Decode(html);

        AssertZeroDatastar(html);
        Assert.Contains("data-pane-open=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"tablist\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"tabpanel\"", html, StringComparison.Ordinal);
        Assert.Contains(expectedTabAttr, html, StringComparison.Ordinal);
        Assert.Contains(expectedContent, text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task DemoFlow_SendMessageAndAnswerNeedsYou_UpdatesSeededReaderAndRerendersCleanly()
    {
        await using var services = CreateComponentServices(route: "/p/noe", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();
        var reader = services.GetRequiredService<SeededNoeProjectionReader>();

        Assert.True(await state.FocusProjectAsync("noe"));
        Assert.Equal(3, state.NeedsYouCount);

        const string prompt = "Verify the Blazor Interactive Server demo walkthrough";
        var sendResult = await state.SendMessageAsync(prompt);
        Assert.True(sendResult.Accepted);

        var projectHtml = await RenderAsync<ProjectBot>(services, new Dictionary<string, object?> { ["Slug"] = "noe" });
        AssertZeroDatastar(projectHtml);
        Assert.Contains(prompt, Decode(projectHtml), StringComparison.Ordinal);

        var chatProjection = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, limit: 100);
        Assert.NotNull(chatProjection);
        Assert.Contains(chatProjection!.Blocks, static b => b.ContentMarkdown == prompt);

        var answered = await state.AnswerNeedsYouAsync(SeededIds.NeedsYouOpenDecision, "Use 10,000 events or 4 MiB");
        Assert.True(answered);
        Assert.Equal(2, state.NeedsYouCount);

        var sidebar = await reader.GetSidebarAsync(SeededIds.Workspace);
        var updatedDecision = Assert.Single(sidebar.NeedsYou, static n => n.RequestId == SeededIds.NeedsYouOpenDecision);
        Assert.Equal(NeedsYouState.Answered, updatedDecision.State);

        var homeHtml = await RenderAsync<Home>(services);
        var homeText = Decode(homeHtml);
        AssertZeroDatastar(homeHtml);
        Assert.DoesNotContain("Select SSE backpressure skip threshold", homeText, StringComparison.Ordinal);
        Assert.Contains("Choose a migration window for the index rebuild", homeText, StringComparison.Ordinal);
    }

    [Fact]
    public async Task DemoFlow_NewProjectModal_RendersMultiRepoFormWithZeroDatastar()
    {
        await using var services = CreateComponentServices(route: "/", allowAnonymousLocalViewer: true);
        var state = services.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        state.SetNewProjectOpen(true);

        // NewProjectModal is a BbDialog: its overlay only renders in an interactive circuit (role="dialog",
        // aria-modal="true" and focus on the Name field are checked in the browser). The static renderer
        // covers the dialog body, and the modal source must keep wiring that body into the BbDialog.
        var html = await RenderAsync<NewProjectForm>(services);
        var text = Decode(html);

        AssertZeroDatastar(html);
        Assert.Contains("id=\"noe-newproj-name\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"noe-newproj-slug\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"noe-newproj-path-0\"", html, StringComparison.Ordinal);
        Assert.Contains("Repositories", text, StringComparison.Ordinal);
        Assert.Contains("Local path", text, StringComparison.Ordinal);
        Assert.Contains("Add repository", text, StringComparison.Ordinal);
        Assert.Contains("Create project", text, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Remove repository 1\"", html, StringComparison.Ordinal);

        var modal = File.ReadAllText(Path.Combine(RepoRoot(), "src", "Noe.Web", "Blazor", "Components", "NewProjectModal.razor"));
        Assert.Contains("<BbDialog Open=\"State.IsNewProjectOpen\"", modal, StringComparison.Ordinal);
        Assert.Contains("New multi-repo project", modal, StringComparison.Ordinal);
        Assert.Contains("<NewProjectForm />", modal, StringComparison.Ordinal);
        Assert.Contains("Create project", text, StringComparison.Ordinal);
    }
}
