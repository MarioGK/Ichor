using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.Components.Settings;
using Noe.Web.Fleet;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

public sealed class T3SettingsAndFleetMobileTests
{
    private static async Task<string> RenderAsync<T>(Dictionary<string, object?>? parameters = null) where T : IComponent
    {
        await using var services = new ServiceCollection().AddLogging().AddBlueprintTestServices().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = ParameterView.FromDictionary(parameters ?? []);
            return (await renderer.RenderComponentAsync<T>(view)).ToHtmlString();
        });
    }

    private static string WebFile(string path)
    {
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !File.Exists(Path.Combine(root.FullName, "Noe.slnx"))) root = root.Parent;
        Assert.NotNull(root);
        return File.ReadAllText(Path.Combine(root.FullName, "src/Noe.Web", path));
    }

    [Fact]
    public async Task SettingsHubUsesSearchableRailAndScrollableSections()
    {
        var html = await RenderAsync<SettingsHub>();
        Assert.Contains("aria-label=\"Settings sections\"", html);
        Assert.Contains("noe-settings__search", html);
        Assert.Contains("type=\"search\"", html);
        Assert.Contains("aria-label=\"Filter settings\"", html);
        var source = WebFile("Blazor/Pages/SettingsHub.razor");
        Assert.Contains("@bind-Value=\"_filter\" @bind-Value:after=\"LoadSearchDataAsync\"", source);
        Assert.Contains("UpdateTiming=\"UpdateTiming.Immediate\"", source);
        Assert.Equal(SettingsSectionCatalog.All.Count, Regex.Count(html, "class=\"[^\"]*\\bnoe-settings__tab\\b[^\"]*\""));
        foreach (var tab in new[] { "preferences", "team", "voice", "repositories", "reviews", "vault", "skills", "mcp", "members", "fleet", "sandboxes", "events", "analytics", "audit", "recoverability", "onboarding" })
        {
            var selected = await RenderAsync<SettingsHub>(new() { ["Tab"] = tab });
            Assert.Matches($"<a href=\"/settings/{tab}\"[^>]*aria-current=\"page\"", selected);
            Assert.Contains("noe-settings__body", selected);
        }

        // The header and rail stay fixed while the rail and the section body scroll on their own.
        var css = WebFile("wwwroot/css/settings-polish.css");
        Assert.Matches(@"\.noe-settings \.noe-settings__tabs\s*\{[^}]*overflow-y: auto", css);
        Assert.Matches(@"\.noe-settings > \.noe-settings__main > \.noe-settings__body\s*\{[^}]*overflow-y: auto", css);
        Assert.Matches(@"(?s)@media \(pointer: coarse\).*?\.noe-settings__tab\s*\{[^}]*min-height: 44px", css);
        Assert.Matches(@"\.noe-settings__tab\)\s*\{[^}]*min-height: 44px", WebFile("wwwroot/css/blazor-app.css"));
    }

    [Fact]
    public async Task PreferencesExposePersonalChatAndEditorControls()
    {
        var html = await RenderAsync<SettingsHub>(new() { ["Tab"] = "preferences" });
        Assert.Contains("Saved in this browser", html);
        Assert.Contains("Archived threads", html);
        foreach (var preference in new[] { "density", "timestamps", "badges", "motion", "fontSize", "diffLayout", "diffWhitespace", "diffWrap", "diffUnchanged" })
            Assert.Contains($"data-preference=\"{preference}\"", html);
    }

    [Fact]
    public async Task SettingsNavListsAllLabeledSectionsWithMobileSheetToggle()
    {
        var html = WebUtility.HtmlDecode(await RenderAsync<SettingsHub>());
        var nav = Regex.Match(html, "(?s)<nav id=\"noe-settings-sections\"[^>]*>.*?</nav>").Value;
        Assert.NotEmpty(nav);
        Assert.Contains("aria-label=\"Settings sections\"", nav);
        Assert.Contains("data-expanded=\"false\"", nav);
        Assert.Matches("class=\"[^\"]*\\bnoe-settings__all\"", nav);
        Assert.Contains("aria-expanded=\"false\" aria-haspopup=\"dialog\"", nav);
        Assert.Contains($"aria-label=\"Show all {SettingsSectionCatalog.All.Count} settings sections\"", nav);
        Assert.Equal(SettingsSectionCatalog.All.Count, Regex.Count(nav, "class=\"noe-settings__tablabel\""));
        Assert.Single(Regex.Matches(nav, "aria-current=\"page\""));
        foreach (var label in new[] { "Preferences", "Models", "Voice", "Repositories", "Reviews", "Vault", "Skills", "MCP", "Members & Shares",
                     "Fleet & Spend", "Sandboxes", "Events", "Analytics", "Audit", "Recoverability", "Onboarding" })
            Assert.Contains($"<span class=\"noe-settings__tablabel\">{label}</span>", nav);
        Assert.Contains($">Workspace<span class=\"noe-settings-group__count noe-num\" aria-hidden=\"true\">{SettingsSectionCatalog.All.Count(section => section.Group == SettingsSectionCatalog.WorkspaceGroup)}</span>", nav);
        Assert.DoesNotContain("href=\"/settings/policy\"", nav);
        Assert.Contains(">Operations<span class=\"noe-settings-group__count noe-num\" aria-hidden=\"true\">7</span>", nav);

        // Unknown direct links fall back to the first section instead of an empty page.
        var unknown = await RenderAsync<SettingsHub>(new() { ["Tab"] = "does-not-exist" });
        Assert.Matches("<a href=\"/settings/team\"[^>]*aria-current=\"page\"", unknown);
        Assert.Contains("data-section=\"team\"", unknown);
    }

    [Fact]
    public async Task SettingsHubShowsScopeOnceAndHelpfulEmptyStatesWithoutDuplicateHeadings()
    {
        var team = WebUtility.HtmlDecode(await RenderAsync<SettingsHub>(new() { ["Tab"] = "team" }));
        Assert.Contains("data-settings-context", team);
        Assert.Matches("class=\"[^\"]*noe-settings__close[^\"]*\"[\\s\\S]*?Back to inbox", team);
        Assert.Contains("data-scope=\"workspace\"", team);
        Assert.True(team.IndexOf("data-settings-card=\"providers\"", StringComparison.Ordinal)
                    < team.IndexOf("data-settings-card=\"models\"", StringComparison.Ordinal), "Provider sign-in stays first.");
        Assert.Contains("data-empty=\"models\"", team);
        Assert.Contains("No models enabled yet", team);
        Assert.Contains("data-empty=\"providers\"", team);
        Assert.DoesNotContain("Bot default", team);
        Assert.DoesNotContain("(unset)", team);

        foreach (var tab in new[] { "preferences", "team", "voice", "vault", "fleet", "reviews", "events", "onboarding" })
        {
            var html = WebUtility.HtmlDecode(await RenderAsync<SettingsHub>(new() { ["Tab"] = tab }));
            Assert.Equal(1, Regex.Count(html, "<h1[ >]"));
            var headings = Regex.Matches(html, "<h2[^>]*>([^<]+)</h2>").Select(m => m.Groups[1].Value.Trim()).ToArray();
            Assert.Equal(headings.Length, headings.Distinct(StringComparer.Ordinal).Count());
        }

        var fleet = await RenderAsync<SettingsHub>(new() { ["Tab"] = "fleet" });
        Assert.Contains("data-fleet-dashboard", fleet);
        Assert.Contains("data-embedded=\"true\"", fleet);
        Assert.DoesNotContain("noe-settings__scope", fleet);

        var source = WebFile("Blazor/Pages/SettingsHub.razor");
        Assert.Contains("AriaLabel=\"Clear settings search\"", source);
        Assert.Contains("role=\"search\"", source);
    }

    [Fact]
    public void DestructiveSettingsActionsAskForConfirmationFirst()
    {
        var hub = WebFile("Blazor/Pages/SettingsHub.razor");
        Assert.Contains("<BbAlertDialog Open=\"@(_confirm is not null)\"", hub);
        Assert.Contains("OnClick=\"() => ConfirmDeleteSubscription(sub)\"", hub);
        Assert.Contains("OnClick=\"() => ConfirmRemoveRepository(repo)\"", hub);
        Assert.DoesNotContain("OnClick=\"() => DeleteSubscriptionAsync(", hub);
        Assert.Contains("<BbAlertDialog", WebFile("Blazor/Components/Settings/FleetEnrollmentPanel.razor"));
    }

    [Fact]
    public void SettingsPolishCssKeepsNarrowNavigationLabeledAndReachable()
    {
        var css = WebFile("wwwroot/css/settings-polish.css");
        Assert.Matches(@"(?s)@media \(max-width: 860px\).*?\.noe-settings__tabs\s*\{[^}]*position: sticky[^}]*display: flex", css);
        Assert.Matches(@"(?s)\.noe-settings__all\s*\{[^}]*display: inline-flex[^}]*min-height: 44px", css);
        // On phones the rail collapses to the chooser; every section stays reachable in the bottom sheet.
        Assert.Matches(@"(?s)@media \(max-width: 860px\).*?\.noe-settings__tabs > :not\(\.noe-settings__all\)\s*\{[^}]*display: none", css);
        Assert.Matches(@"(?s)\.noe-settings-sheet\s*\{[^}]*max-height:[^}]*overflow-y: auto", css);
        Assert.Matches(@"(?s)\.noe-settings-sheet__nav\s*\{[^}]*display: grid[^}]*repeat\(2, minmax\(0, 1fr\)\)", css);
        Assert.Matches(@"(?s)\.noe-settings-sheet__nav \.noe-settings-group\s*\{[^}]*display: flex", css);
        Assert.Matches(@"(?s)\.noe-settings-sheet__nav \.noe-settings__tab\s*\{[^}]*min-height: 48px", css);

        var nav = WebFile("Blazor/Components/Settings/SettingsSectionNav.razor");
        Assert.Contains("<BbSheet Open=\"_expanded\"", nav);
        Assert.Contains("aria-label=\"All settings sections\"", nav);
        Assert.Matches(@"(?s)prefers-reduced-motion: reduce\).*?animation: none", css);
    }

    [Fact]
    public async Task SettingsSectionsAndBadgesCarryTheirConventionIcons()
    {
        // Each section header repeats its nav icon, and the phone chooser shows the current section's icon.
        foreach (var section in SettingsSectionCatalog.All.Where(s => s.Scope != SettingsScope.Activity && s.Key != "reviews"))
        {
            var html = await RenderAsync<SettingsHub>(new() { ["Tab"] = section.Key });
            var head = Regex.Match(html, "(?s)<span class=\"noe-settings__sectionicon\"[^>]*>.*?</span>").Value;
            Assert.True(head.Contains($"#icon-{section.Icon}\"", StringComparison.Ordinal) || head.Contains($"data-icon=\"{section.Icon}\"", StringComparison.Ordinal),
                $"{section.Key} header should show {section.Icon}");
            var chooser = Regex.Match(html, "(?s)<[^>]*class=\"[^\"]*noe-settings__all\"[^>]*>.*?noe-settings__alllabel").Value;
            Assert.True(chooser.Contains($"#icon-{section.Icon}\"", StringComparison.Ordinal) || chooser.Contains($"data-icon=\"{section.Icon}\"", StringComparison.Ordinal),
                $"{section.Key} chooser should show {section.Icon}");
        }

        Assert.Equal(["sliders-horizontal", "sparkles", "audio-lines", "folder-git-2", "key-round", "wand-sparkles", "plug-zap", "users", "scroll-text"],
            new[] { "preferences", "team", "voice", "repositories", "vault", "skills", "mcp", "members", "audit" }.Select(k => SettingsSectionCatalog.Find(k)!.Icon));
        Assert.Equal("crown", SettingsIcons.Role("Owner"));
        Assert.Equal("shield", SettingsIcons.Role("admin"));
        Assert.Equal("user", SettingsIcons.Role("Collaborator"));
        Assert.Equal("eye", SettingsIcons.Role("Viewer"));

        // Status badges always render their status icon, never colour alone.
        foreach (var (tone, icon) in new[] { ("success", "circle-check"), ("danger", "circle-x"), ("pending", "circle-dashed"), ("off", "circle-pause") })
        {
            var badge = await RenderAsync<SettingsStatusBadge>(new()
            {
                [nameof(SettingsStatusBadge.Tone)] = tone,
                [nameof(SettingsStatusBadge.ChildContent)] = (RenderFragment)(b => b.AddContent(0, "State"))
            });
            Assert.Contains($"data-tone=\"{tone}\"", badge);
            Assert.Contains($"data-icon=\"{icon}\"", badge);
            Assert.Contains("State", badge);
        }

        // Destructive confirms lead with a warning icon and a trash action.
        var hub = WebFile("Blazor/Pages/SettingsHub.razor");
        Assert.Matches("(?s)<BbAlertDialogTitle[^>]*>.*?triangle-alert", hub);
        Assert.Contains("<NoeIcon Name=\"trash-2\" Size=\"NoeSize.Sm\" />@_confirm?.Action", hub);

        // Full width: the body is never capped; half cards pair up and list tiles grow columns on wide bodies.
        var css = WebFile("wwwroot/css/settings-polish.css");
        Assert.DoesNotMatch(@"\.noe-settings(__content|__body|__main)?\s*\{[^}]*max-width", css);
        Assert.Matches(@"(?s)@container noe-settings-body \(min-width: 56rem\).*?\.noe-settings-card--half\s*\{[^}]*grid-column: auto", css);
        Assert.Matches(@"\.noe-settings-card \.noe-settings__list\s*\{[^}]*repeat\(auto-fill, minmax\(min\(100%, 20rem\), 1fr\)\)", css);
    }

    [Fact]
    public async Task FleetRendersResponsiveKpisUtilizationSpendAndTrend()
    {
        var html = WebUtility.HtmlDecode(await RenderAsync<FleetDashboard>());
        Assert.Equal(4, Regex.Count(html, "data-kpi="));
        Assert.Contains("Server Utilization", html);
        Assert.Contains("noe-fleet__threadhero noe-blz-mono noe-num", html);
        Assert.Contains("Multi-Tool Spend Breakdown", html);
        foreach (var tool in new[] { "Agent 37", "T3 Code", "Noe", "OpenCode", "Claude", "Codex", "Antigravity", "Gemini" })
            Assert.Contains(tool, html);
        Assert.Contains("noe-fleet__ledger", html);
        Assert.Contains("noe-fleet__trend", html);
        Assert.Equal(30, Regex.Count(html, "<rect "));
        // The log form is a collapsed disclosure (BbCollapsible) that keeps the API example and form in the markup.
        Assert.Matches(@"<button type=""button""[^>]*noe-fleet__logtrigger[^>]*aria-expanded=""false""", html);
        Assert.Contains("data-fleet-spend-form", html);
        Assert.Contains("POST /api/fleet/spend", html);
        Assert.Contains("\"source\":\"agent37\"", html);
        Assert.Contains("X-Noe-Csrf: 1", html);
        Assert.Contains("noe-grid-auto noe-ops__stats noe-fleet__kpis", html);
        var css = WebFile("wwwroot/css/fleet-ops.css");
        Assert.Matches(@"\.noe-ops__stats\s*\{[^}]*repeat\(auto-fit, minmax\(min\(100%, 11rem\), 1fr\)\)", css);
        Assert.Matches(@"(?s)@media \(max-width: 767px\).*?\.noe-ops__stats\s*\{[^}]*repeat\(2, minmax\(0, 1fr\)\)", css);
        Assert.Matches(@"(?s)@media \(max-width: 767px\).*?\.noe-fleet__servers[^{}]+\{[^}]*grid-template-columns: minmax\(0, 1fr\)", css);
    }

    [Fact]
    public async Task LiveThirtyDayKpiIncludesPriorMonthWhileShareBarsUseCurrentMonth()
    {
        var now = new DateTimeOffset(2026, 4, 1, 12, 0, 0, TimeSpan.Zero);
        var daily = Enumerable.Range(-29, 30).Select(i => new DailySpendPointDto(
            DateOnly.FromDateTime(now.UtcDateTime.AddDays(i)), i == 0 ? 3m : 1m)).ToArray();
        SpendBreakdownItemDto item = new("noe", "openai", "gpt", 3m, 3m, 50m, 1000, 125, 15, now);
        var snapshot = new FleetSnapshotDto(new("test"), now, 0, 0, 3m, 3m, [], [item], [item], daily);
        var html = WebUtility.HtmlDecode(await RenderAsync<FleetDashboard>(new()
        {
            ["InitialSnapshot"] = FleetDashboard.FromSnapshot(snapshot)
        }));
        Assert.Contains("$32.00", html);
        Assert.Contains("Spend this month · $3.00", html);
        Assert.Contains("50.00 USD", html);
        Assert.Equal(2, Regex.Count(html, @"100%\s*</span>"));
    }

    [Fact]
    public async Task CollectorBookmarksRealTelemetryAndResumesPartialLinesWithoutDuplicates()
    {
        var root = Directory.CreateTempSubdirectory("noe-cost-");
        try
        {
            var workspace = new WorkspaceId("test-workspace");
            using var store = new SqliteLiveWorkspaceStore(Path.Combine(root.FullName, "noe.db"));
            var telemetry = new FleetTelemetryService(store);
            LocalToolCostCollectorService Collector() => new(store, telemetry, NullLogger<LocalToolCostCollectorService>.Instance);
            using var collector = Collector();
            Assert.Equal(0, await collector.CollectOnceAsync(workspace));
            var feed = Path.Combine(root.CreateSubdirectory("fleet-feeds").FullName, "spend.jsonl");
            await File.WriteAllTextAsync(feed, """
                {"source":"Agent 37","provider":"OpenAI","model":"gpt","costUsd":0.12345678,"inputTokens":101}
                malformed
                {"tool":"T3 Code","provider":"google","model":"gemini","amountUsd":"1.20","outputTokens":32}
                {"source":"Claude","provider":"Anthropic","model":"opus","cost_usd":0.00000001,"usage":{"input_tokens":15}}
                {"source":"bad","costUsd":-1}
                {"source":"Claude","provider":"Anthropic","model":"opus","cost_usd":
                """);
            Assert.Equal(3, await collector.CollectOnceAsync(workspace));
            using var restarted = Collector();
            Assert.Equal(0, await restarted.CollectOnceAsync(workspace));
            var snapshot = await telemetry.GetSnapshotAsync(workspace);
            Assert.Equal(1.32345679m, snapshot.TotalTodayUsd);
            Assert.Equal(snapshot.TotalTodayUsd, snapshot.TotalMonthUsd);
            Assert.Equal(["agent37", "claude", "t3-code"], snapshot.SpendBySource.Select(s => s.Source));
            Assert.Equal(116, snapshot.SpendBySource.Sum(s => s.InputTokens));
            Assert.Equal(32, snapshot.SpendBySource.Sum(s => s.OutputTokens));
            Assert.Empty((await telemetry.GetSnapshotAsync(new WorkspaceId("other"))).SpendBySource);

            // Simulate a process exit after recording spend but before saving its position.
            using (var connection = new SqliteConnection($"Data Source={store.DatabasePath};Pooling=False"))
            {
                connection.Open();
                using var command = connection.CreateCommand();
                command.CommandText = "DELETE FROM app_fleet_feed_offsets";
                command.ExecuteNonQuery();
            }
            await File.AppendAllTextAsync(feed, "0.25}\n");
            Assert.Equal(1, await restarted.CollectOnceAsync(workspace));
            Assert.Equal(0, await restarted.CollectOnceAsync(workspace));
            var updated = await telemetry.GetSnapshotAsync(workspace);
            Assert.Equal(1.57345679m, updated.TotalTodayUsd);
            Assert.Equal(4, updated.SpendBySource.Sum(s => s.RequestCount));

            var html = WebUtility.HtmlDecode(await RenderAsync<FleetDashboard>(new()
            {
                ["InitialSnapshot"] = FleetDashboard.FromSnapshot(updated)
            }));
            Assert.Contains("Month to date", html);
            Assert.Contains("All time", html);
            Assert.Contains("Agent 37", html);
            Assert.Contains("T3 Code", html);
            Assert.Contains("$1.57", html);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task CollectorReadsExplicitJsonArraysAndNdjsonAndKeepsEqualCharges()
    {
        var root = Directory.CreateTempSubdirectory("noe-exports-");
        try
        {
            var workspace = new WorkspaceId("local");
            using var store = new SqliteLiveWorkspaceStore(Path.Combine(root.FullName, "noe.db"));
            var telemetry = new FleetTelemetryService(store);
            using var collector = new LocalToolCostCollectorService(store, telemetry, NullLogger<LocalToolCostCollectorService>.Instance);
            const string item = """{"tool":"Open Code","provider":"openai","model":"gpt","total_cost_usd":0.075}""";
            var json = Path.Combine(root.FullName, "billing.json");
            var ndjson = Path.Combine(root.FullName, "sessions.ndjson");
            await File.WriteAllTextAsync(json, $"[\n{item},\n{item}\n]");
            await File.WriteAllTextAsync(ndjson, new string(' ', 32765) + item);
            var paths = $"{json}{Path.PathSeparator}{ndjson}";
            Assert.Equal(3, await collector.CollectOnceAsync(workspace, paths));
            Assert.Equal(0, await collector.CollectOnceAsync(workspace, paths));
            await File.WriteAllTextAsync(json, $"[{item},{item},{item}]");
            Assert.Equal(1, await collector.CollectOnceAsync(workspace, paths));
            var row = Assert.Single((await telemetry.GetSnapshotAsync(workspace)).SpendBySource);
            Assert.Equal("opencode", row.Source);
            Assert.Equal(0.30m, row.TotalUsd);
        }
        finally { root.Delete(true); }
    }
}
