using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives.Serialization;
using Noe.Web.Blazor.Pages;
using Noe.Web.Projections;
using Noe.Web.Realtime;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Render and design-system tests for the Fleet &amp; Spend Dashboard (<c>/fleet</c>) via ASP.NET Core's
/// <see cref="HtmlRenderer"/> and for <c>wwwroot/css/t3-motion.css</c> (balanced delimiters,
/// <c>prefers-reduced-motion</c>, and zero violet colors).
/// </summary>
public sealed partial class FleetDashboardTests
{
    private const double VioletHueMin = 270.0;
    private const double VioletHueMax = 330.0;
    private const double VioletChromaThreshold = 0.03;

    private static readonly string[] BannedVioletNamedColors =
    [
        "violet",
        "purple",
        "indigo",
        "lavender",
        "magenta",
        "fuchsia",
        "orchid",
        "plum",
        "rebeccapurple",
        "blueviolet",
        "darkviolet",
        "mediumpurple",
        "mediumorchid",
        "darkorchid",
        "darkmagenta",
        "mediumslateblue",
        "slateblue",
        "darkslateblue",
        "thistle"
    ];

    private static async Task<string> RenderAsync(
        IServiceProvider services,
        IReadOnlyDictionary<string, object?>? parameters = null)
    {
        var loggerFactory = services.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null
                ? ParameterView.Empty
                : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<FleetDashboard>(view);
            return root.ToHtmlString();
        });
    }

    private static string Text(string html) => WebUtility.HtmlDecode(html);

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
        {
            dir = dir.Parent;
        }

        Assert.NotNull(dir);
        return dir.FullName;
    }

    private static void AssertZeroDatastarAndKanban(string html)
    {
        Assert.DoesNotMatch(DatastarPattern(), html);
        Assert.DoesNotMatch(KanbanPattern(), html);
    }

    // ------------------------------------------------------------------ FleetDashboard render tests

    [Fact]
    public async Task FleetDashboard_IsolatedRender_ShowsServersRunningThreadsSpendAndJetBrainsMono()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        await using var provider = services.BuildServiceProvider();

        var html = await RenderAsync(provider);
        var text = Text(html);

        AssertZeroDatastarAndKanban(html);

        // Header & KPIs
        Assert.Contains("Fleet & Spend", text, StringComparison.Ordinal);
        Assert.Contains("Today Spend", text, StringComparison.Ordinal);
        Assert.Contains("30-Day Spend", text, StringComparison.Ordinal);
        Assert.Contains("Running Threads", text, StringComparison.Ordinal);
        Assert.Contains("Online Servers", text, StringComparison.Ordinal);

        // Server utilization cards & running thread hero counts
        Assert.Contains("data-server=\"alpha\"", html, StringComparison.Ordinal);
        Assert.Contains("data-server=\"gamma\"", html, StringComparison.Ordinal);
        Assert.Contains("data-server=\"delta\"", html, StringComparison.Ordinal);
        Assert.Contains("data-server=\"mariogk-desktop\"", html, StringComparison.Ordinal);
        Assert.Contains("data-running-threads=\"14\"", html, StringComparison.Ordinal);
        Assert.Contains("data-running-threads=\"19\"", html, StringComparison.Ordinal);
        Assert.Contains("running threads", text, StringComparison.Ordinal);
        Assert.Contains("queued", text, StringComparison.Ordinal);
        Assert.Contains("sandboxes", text, StringComparison.Ordinal);
        Assert.Contains("Load 1m", text, StringComparison.Ordinal);
        Assert.Contains("role=\"progressbar\"", html, StringComparison.Ordinal);

        // Multi-tool Cost & Spend sections (Agent37, T3 Code, Noe, OpenCode, Claude, Codex, Antigravity, Gemini)
        Assert.Contains("Agent37", text, StringComparison.Ordinal);
        Assert.Contains("T3 Code", text, StringComparison.Ordinal);
        Assert.Contains("Noe", text, StringComparison.Ordinal);
        Assert.Contains("OpenCode", text, StringComparison.Ordinal);
        Assert.Contains("Claude", text, StringComparison.Ordinal);
        Assert.Contains("Codex", text, StringComparison.Ordinal);
        Assert.Contains("Antigravity", text, StringComparison.Ordinal);
        Assert.Contains("Gemini", text, StringComparison.Ordinal);
        Assert.Contains("Spend by Tool / Source", text, StringComparison.Ordinal);
        Assert.Contains("Spend by Provider & Model", text, StringComparison.Ordinal);
        Assert.Contains("noe-fleet__hbarfill", html, StringComparison.Ordinal);
        Assert.Contains("claude-opus-4-6", text, StringComparison.Ordinal);

        // Inline Log External Spend form
        Assert.Contains("Log External Spend", text, StringComparison.Ordinal);
        Assert.Contains("data-fleet-spend-form", html, StringComparison.Ordinal);
        Assert.Contains("POST /api/fleet/spend", text, StringComparison.Ordinal);

        // JetBrains Mono metric classes applied to KPIs, running thread counts, and tabular figures
        Assert.Contains("noe-fleet__kpival noe-blz-mono noe-num", html, StringComparison.Ordinal);
        Assert.Contains("noe-fleet__threadhero noe-blz-mono noe-num", html, StringComparison.Ordinal);
        Assert.Contains("is-num is-mono noe-blz-mono noe-num", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task FleetDashboard_HttpClientSnapshot_FetchesAndRendersLiveJsonPayload()
    {
        const string snapshotJson = """
            {
              "capturedAt": "2026-12-19T15:30:00Z",
              "todaySpendUsd": 99.50,
              "thirtyDaySpendUsd": 640.25,
              "servers": [
                {
                  "serverId": "srv-omega",
                  "hostname": "omega",
                  "role": "gpu-worker",
                  "status": "online",
                  "uptimeSeconds": 90061,
                  "runningThreads": 27,
                  "queuedThreads": 4,
                  "activeSandboxes": 9,
                  "cpuPercent": 88.4,
                  "ramUsedGb": 96.0,
                  "ramTotalGb": 128.0,
                  "diskUsedGb": 1200.0,
                  "diskTotalGb": 2000.0,
                  "load1m": 6.42
                },
                {
                  "serverId": "srv-beta",
                  "hostname": "beta",
                  "role": "edge",
                  "status": "degraded",
                  "uptime": "4d 11h",
                  "runningThreads": 11,
                  "queuedThreads": 2,
                  "activeSandboxes": 3,
                  "cpuPercent": 74.0,
                  "ramUsedGb": 24.0,
                  "ramTotalGb": 64.0,
                  "diskUsedGb": 300.0,
                  "diskTotalGb": 1000.0,
                  "load1m": 3.15
                }
              ],
              "spendByTool": [
                { "tool": "Agent37", "todayUsd": 61.20, "thirtyDayUsd": 385.10, "requests": 910, "totalTokens": 31200000 },
                { "tool": "T3 Code", "todayUsd": 38.30, "thirtyDayUsd": 255.15, "requests": 640, "totalTokens": 19500000 }
              ],
              "spendByModel": [
                { "provider": "anthropic", "model": "claude-opus-4-6", "requests": 910, "totalTokens": 31200000, "costUsd": 385.10 },
                { "provider": "openai", "model": "gpt-5.4", "requests": 640, "totalTokens": 19500000, "costUsd": 255.15 }
              ]
            }
            """;

        var requestedPaths = new List<string>();
        using var handler = new StubHttpMessageHandler(req =>
        {
            requestedPaths.Add(req.RequestUri?.AbsolutePath ?? string.Empty);
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(snapshotJson, Encoding.UTF8, "application/json")
            };
        });
        using var httpClient = new HttpClient(handler) { BaseAddress = new Uri("http://localhost:5000/") };

        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton(httpClient);
        await using var provider = services.BuildServiceProvider();

        var html = await RenderAsync(provider);
        var text = Text(html);

        AssertZeroDatastarAndKanban(html);
        Assert.Contains(FleetDashboard.SnapshotEndpoint, requestedPaths);
        Assert.Contains("data-mode=\"live\"", html, StringComparison.Ordinal);
        Assert.Contains("data-server=\"omega\"", html, StringComparison.Ordinal);
        Assert.Contains("data-server=\"beta\"", html, StringComparison.Ordinal);
        Assert.Contains("data-running-threads=\"27\"", html, StringComparison.Ordinal);
        Assert.Contains("data-running-threads=\"11\"", html, StringComparison.Ordinal);
        Assert.Contains("data-level=\"hot\"", html, StringComparison.Ordinal);
        Assert.Contains("data-level=\"warn\"", html, StringComparison.Ordinal);
        Assert.Contains("$99.50", text, StringComparison.Ordinal);
        Assert.Contains("$640.25", text, StringComparison.Ordinal);
        Assert.Contains("1d 01h", text, StringComparison.Ordinal);
        Assert.Contains("6.42", text, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task LiveContractRendersMonthSourcesProvidersAndDailyBars(bool camelCase)
    {
        var now = new DateTimeOffset(2026, 3, 10, 15, 30, 0, TimeSpan.Zero);
        SpendBreakdownItemDto[] rows =
        [
            new("agent37", "anthropic", "opus", 5m, 40m, 400m, 110, 90, 3, now),
            new("t3-code", "openai", "gpt", 4m, 25m, 250m, 80, 50, 2, now),
            new("noe", "google", "gemini", 3.50m, 15m, 150m, 100, 50, 4, now)
        ];
        var trend = Enumerable.Range(-29, 30).Select(i => new DailySpendPointDto(
            DateOnly.FromDateTime(now.UtcDateTime.AddDays(i)), i == 0 ? 12.5m : i >= -9 ? 7.5m : 0m)).ToArray();
        var snapshot = new FleetSnapshotDto(SeededIds.Workspace, now, 7, 1, 12.50m, 80m,
            [new("n1", "omega", "worker", true, 10, 1024, 4096, 15, 50, 1, 7, 3, 2, 600, now),
             new("n2", "beta", "worker", false, 0, 0, 4096, 15, 50, 0, 12, 0, 0, 600, now)],
            rows, rows, trend);
        var json = camelCase ? JsonSerializer.Serialize(snapshot, NoeJsonConventions.Options)
            : JsonSerializer.Serialize(snapshot);
        using var client = new HttpClient(new StubHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json")
        })) { BaseAddress = new Uri("http://localhost/") };
        await using var provider = new ServiceCollection().AddLogging().AddSingleton(client).BuildServiceProvider();

        var html = Text(await RenderAsync(provider));
        Assert.Contains("Updated 15:30:00 UTC", html);
        Assert.Contains("1 online · 7 active threads", html);
        Assert.Contains("data-server=\"omega\"", html);
        Assert.Contains("Spend this month", html);
        Assert.Contains("$12.50", html);
        Assert.Contains("$80.00", html);
        Assert.Contains("9 reqs", html);
        foreach (var row in rows)
        {
            Assert.Contains($"<strong>{row.Source}</strong>", html);
            Assert.Contains($">{row.Provider}</td>", html);
            Assert.Contains($">{row.Model}</td>", html);
            Assert.Contains(row.MonthUsd.ToString("$0.00", CultureInfo.InvariantCulture), html);
            Assert.DoesNotContain(row.TotalUsd.ToString("$0.00", CultureInfo.InvariantCulture), html);
        }
        Assert.Equal(30, Regex.Count(html, "<rect "));
        Assert.Equal(9, Regex.Count(html, """<rect [^>]*height="30" """));
        Assert.Contains("""<rect x="290" y="0" width="8" height="50" """, html);
        Assert.Contains("2026-03-10 · $12.50", html);
    }

    [Fact]
    public async Task RealtimeBurstRefreshesImmediatelyAndOnceMoreAfterCooldown()
    {
        await using var broker = new NoeRealtimeBroker();
        int requests = 0;
        var leading = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var trailing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var client = new HttpClient(new StubHttpMessageHandler(_ =>
        {
            if (Interlocked.Increment(ref requests) == 1) leading.TrySetResult();
            else trailing.TrySetResult();
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("{}") };
        })) { BaseAddress = new Uri("http://localhost/") };
        await using var provider = new ServiceCollection().AddLogging().AddSingleton(client)
            .AddSingleton<INoeRealtimeBroker>(broker).BuildServiceProvider();
        await using var renderer = new HtmlRenderer(provider, provider.GetRequiredService<ILoggerFactory>());
        await renderer.Dispatcher.InvokeAsync(() => renderer.RenderComponentAsync<FleetDashboard>(
            ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(FleetDashboard.RealtimeWorkspaceId)] = SeededIds.Workspace,
                [nameof(FleetDashboard.InitialSnapshot)] = FleetDashboard.CreateBaselinePreview()
            })));

        var timer = System.Diagnostics.Stopwatch.StartNew();
        for (int i = 0; i < 20; i++)
            await broker.PublishLocalAsync(new(0, FleetDashboard.FleetUpdatedEventName, SeededIds.Workspace,
                null, null, "{}", DateTimeOffset.UtcNow));
        await leading.Task.WaitAsync(TimeSpan.FromSeconds(1));
        await trailing.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.True(timer.Elapsed >= TimeSpan.FromMilliseconds(1450));
        Assert.Equal(2, Volatile.Read(ref requests));
    }

    [Fact]
    public async Task FleetDashboard_InitialSnapshotParameter_RendersCustomStateAndOfflineBadge()
    {
        var snapshot = new FleetDashboard.FleetSnapshotView(
            new DateTimeOffset(2026, 12, 19, 16, 0, 0, TimeSpan.Zero),
            12.34m,
            210.50m,
            5,
            1,
            [
                new("srv-1", "alpha", "control-plane", "online", "9d 04h", 5, 1, 2, 33.3, 16.0, 64.0, 25.0, 200.0, 1000.0, 20.0, 0.85),
                new("srv-2", "delta", "worker", "offline", "0m", 0, 0, 0, 0.0, 0.0, 128.0, 0.0, 100.0, 2000.0, 5.0, 0.0)
            ],
            [
                new("Agent37", 8.00m, 140.00m, 320, 8_400_000),
                new("T3 Code", 4.34m, 70.50m, 180, 4_200_000)
            ],
            [
                new("google", "gemini-3.5-pro", 500, 12_600_000, 210.50m)
            ]);

        var services = new ServiceCollection();
        services.AddLogging();
        await using var provider = services.BuildServiceProvider();

        var html = await RenderAsync(provider, new Dictionary<string, object?>
        {
            [nameof(FleetDashboard.InitialSnapshot)] = snapshot
        });
        var text = Text(html);

        AssertZeroDatastarAndKanban(html);
        Assert.Contains("data-mode=\"live\"", html, StringComparison.Ordinal);
        Assert.Contains("data-status=\"offline\"", html, StringComparison.Ordinal);
        Assert.Contains("1 / 2", text, StringComparison.Ordinal);
        Assert.Contains("$12.34", text, StringComparison.Ordinal);
        Assert.Contains("$210.50", text, StringComparison.Ordinal);
        Assert.Contains("gemini-3.5-pro", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task FleetDashboard_CreateSpendRequest_IncludesCsrfHeaderOriginAndPayload()
    {
        var draft = new FleetDashboard.FleetSpendLogDraft
        {
            Tool = "T3 Code",
            Provider = "anthropic",
            Model = "claude-opus-4-6",
            CostUsd = 2.75m,
            InputTokens = 55_000,
            OutputTokens = 14_000,
            Requests = 3,
            Server = "gamma",
            Note = "Fleet UI implementation"
        };

        using var request = FleetDashboard.CreateSpendRequest(
            new Uri("http://localhost:5000/api/fleet/spend"),
            draft,
            new Uri("http://localhost:5000/"),
            "noe-session=abc123");

        Assert.Equal(HttpMethod.Post, request.Method);
        Assert.Equal("/api/fleet/spend", request.RequestUri?.AbsolutePath);
        Assert.True(request.Headers.TryGetValues(FleetDashboard.CsrfHeaderName, out var csrfValues));
        Assert.Equal("1", Assert.Single(csrfValues));
        Assert.True(request.Headers.TryGetValues("Origin", out var originValues));
        Assert.Equal("http://localhost:5000", Assert.Single(originValues));
        Assert.True(request.Headers.TryGetValues("Cookie", out var cookieValues));
        Assert.Equal("noe-session=abc123", Assert.Single(cookieValues));

        Assert.NotNull(request.Content);
        var json = await request.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        Assert.Equal("T3 Code", root.GetProperty("tool").GetString());
        Assert.Equal("T3 Code", root.GetProperty("source").GetString());
        Assert.Equal("anthropic", root.GetProperty("provider").GetString());
        Assert.Equal("claude-opus-4-6", root.GetProperty("model").GetString());
        Assert.Equal(2.75m, root.GetProperty("costUsd").GetDecimal());
        Assert.Equal(55_000L, root.GetProperty("inputTokens").GetInt64());
        Assert.Equal(14_000L, root.GetProperty("outputTokens").GetInt64());
        Assert.Equal(3, root.GetProperty("requests").GetInt32());
    }

    [Fact]
    public async Task FleetDashboard_RealtimeFleetUpdatedEvent_RefreshesRenderedMarkup()
    {
        await using var broker = new NoeRealtimeBroker();
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<INoeRealtimeBroker>(broker);
        await using var provider = services.BuildServiceProvider();

        var loggerFactory = provider.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(provider, loggerFactory);

        var root = await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var parameters = ParameterView.FromDictionary(new Dictionary<string, object?>
            {
                [nameof(FleetDashboard.RealtimeWorkspaceId)] = SeededIds.Workspace
            });
            return await renderer.RenderComponentAsync<FleetDashboard>(parameters);
        });

        // Wait briefly for the subscription to attach to the broker.
        for (var i = 0; i < 40 && broker.ActiveSubscriptionCount == 0; i++)
        {
            await Task.Delay(15);
        }

        Assert.True(broker.ActiveSubscriptionCount >= 1, "Expected FleetDashboard to subscribe to INoeRealtimeBroker.");

        const string updatedPayload = """
            {
              "todaySpendUsd": 144.80,
              "thirtyDaySpendUsd": 910.00,
              "servers": [
                {
                  "serverId": "srv-sigma",
                  "hostname": "sigma",
                  "role": "worker",
                  "status": "online",
                  "uptime": "7d 02h",
                  "runningThreads": 31,
                  "queuedThreads": 2,
                  "activeSandboxes": 8,
                  "cpuPercent": 62.5,
                  "ramUsedGb": 48.0,
                  "ramTotalGb": 128.0,
                  "diskUsedGb": 400.0,
                  "diskTotalGb": 2000.0,
                  "load1m": 2.90
                }
              ],
              "spendByTool": [
                { "tool": "Agent37", "todayUsd": 144.80, "thirtyDayUsd": 910.00, "requests": 1200, "totalTokens": 42000000 }
              ]
            }
            """;

        await broker.PublishLocalAsync(new NoeRealtimeEvent(
            0,
            FleetDashboard.FleetUpdatedEventName,
            SeededIds.Workspace,
            null,
            null,
            updatedPayload,
            DateTimeOffset.UtcNow));

        var rendered = string.Empty;
        for (var i = 0; i < 50; i++)
        {
            rendered = await renderer.Dispatcher.InvokeAsync(() => root.ToHtmlString());
            if (rendered.Contains("data-server=\"sigma\"", StringComparison.Ordinal))
            {
                break;
            }

            await Task.Delay(20);
        }

        Assert.Contains("data-server=\"sigma\"", rendered, StringComparison.Ordinal);
        Assert.Contains("data-running-threads=\"31\"", rendered, StringComparison.Ordinal);
        Assert.Contains("$144.80", Text(rendered), StringComparison.Ordinal);
    }

    [Fact]
    public void FleetDashboard_RazorSource_DeclaresFleetRouteAndInteractiveServerMode()
    {
        var razorPath = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "Blazor", "Pages", "FleetDashboard.razor");
        Assert.True(File.Exists(razorPath), $"Expected FleetDashboard.razor at {razorPath}");

        var source = File.ReadAllText(razorPath);
        Assert.Contains("@page \"/fleet\"", source, StringComparison.Ordinal);
        Assert.DoesNotMatch(DatastarPattern(), source);

        var appRazor = File.ReadAllText(Path.Combine(FindRepoRoot(), "src", "Noe.Web", "Blazor", "App.razor"));
        Assert.Contains("@rendermode=\"InteractiveServer\"", appRazor, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ t3-motion.css audit tests

    [Fact]
    public void T3MotionCss_ExistsHasBalancedDelimitersReducedMotionAndZeroVioletColors()
    {
        var cssPath = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "wwwroot", "css", "t3-motion.css");
        Assert.True(File.Exists(cssPath), $"Expected t3-motion.css at {cssPath}");

        var rawCss = File.ReadAllText(cssPath);
        Assert.False(string.IsNullOrWhiteSpace(rawCss), "t3-motion.css must not be empty.");

        // 1. Balanced braces, parentheses, brackets, strings, and block comments
        AssertBalancedCssDelimiters(rawCss, "t3-motion.css");

        // 2. Required T3 Code motion primitives & strict prefers-reduced-motion override
        Assert.Contains("@keyframes noe-slide-up-fade", rawCss, StringComparison.Ordinal);
        Assert.Contains("cubic-bezier(0.22, 1, 0.36, 1)", rawCss, StringComparison.Ordinal);
        Assert.Contains("width 260ms cubic-bezier(0.22, 1, 0.36, 1)", rawCss, StringComparison.Ordinal);
        Assert.Contains("@media (prefers-reduced-motion: reduce)", rawCss, StringComparison.Ordinal);
        Assert.Contains("animation: none !important", rawCss, StringComparison.Ordinal);
        Assert.Contains("transition: none !important", rawCss, StringComparison.Ordinal);

        // 3. Zero Datastar references or attribute selectors
        Assert.DoesNotContain("datastar", rawCss, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotMatch(DatastarPattern(), rawCss);

        // 4. Only authorized font tokens (var(--noe-font-sans), var(--noe-font-mono), or inherit)
        var stripped = CommentRegex().Replace(rawCss, string.Empty);
        foreach (Match fontMatch in FontFamilyDeclarationRegex().Matches(stripped))
        {
            var value = fontMatch.Groups[1].Value.Replace("!important", string.Empty, StringComparison.OrdinalIgnoreCase).Trim();
            Assert.True(
                value is "var(--noe-font-sans)" or "var(--noe-font-mono)" or "inherit",
                $"Unauthorized font-family '{value}' in t3-motion.css.");
        }

        // 5. ZERO violet colors (OKLCH hue 270–330°, chroma > 0.03, and banned violet names)
        var violations = new List<string>();
        FindVioletViolations(stripped, "t3-motion.css", violations);
        Assert.True(
            violations.Count == 0,
            $"Banned violet colors found in t3-motion.css:{Environment.NewLine}{string.Join(Environment.NewLine, violations)}");
    }

    // ------------------------------------------------------------------ CSS & color audit helpers

    private static void AssertBalancedCssDelimiters(string rawCss, string fileName)
    {
        var braceDepth = 0;
        var parenDepth = 0;
        var bracketDepth = 0;
        var ruleBlocks = 0;
        var line = 1;

        for (var i = 0; i < rawCss.Length; i++)
        {
            var ch = rawCss[i];
            if (ch == '\n')
            {
                line++;
                continue;
            }

            if (ch == '/' && i + 1 < rawCss.Length && rawCss[i + 1] == '*')
            {
                var startLine = line;
                var end = rawCss.IndexOf("*/", i + 2, StringComparison.Ordinal);
                Assert.True(end >= 0, $"{fileName}:{startLine} has an unclosed block comment.");
                for (var k = i + 2; k < end; k++)
                {
                    if (rawCss[k] == '\n') line++;
                }

                i = end + 1;
                continue;
            }

            if (ch is '"' or '\'')
            {
                var quote = ch;
                var startLine = line;
                var closed = false;
                for (i++; i < rawCss.Length; i++)
                {
                    if (rawCss[i] == '\\' && i + 1 < rawCss.Length)
                    {
                        if (rawCss[i + 1] == '\n') line++;
                        i++;
                        continue;
                    }

                    if (rawCss[i] == '\n') line++;
                    if (rawCss[i] == quote)
                    {
                        closed = true;
                        break;
                    }
                }

                Assert.True(closed, $"{fileName}:{startLine} has an unclosed {quote} string literal.");
                continue;
            }

            switch (ch)
            {
                case '{':
                    braceDepth++;
                    ruleBlocks++;
                    break;
                case '}':
                    braceDepth--;
                    Assert.True(braceDepth >= 0, $"{fileName}:{line} has an unmatched closing '}}'.");
                    break;
                case '(':
                    parenDepth++;
                    break;
                case ')':
                    parenDepth--;
                    Assert.True(parenDepth >= 0, $"{fileName}:{line} has an unmatched closing ')'.");
                    break;
                case '[':
                    bracketDepth++;
                    break;
                case ']':
                    bracketDepth--;
                    Assert.True(bracketDepth >= 0, $"{fileName}:{line} has an unmatched closing ']'.");
                    break;
            }
        }

        Assert.True(ruleBlocks > 0, $"{fileName} must contain at least one CSS rule block.");
        Assert.Equal(0, braceDepth);
        Assert.Equal(0, parenDepth);
        Assert.Equal(0, bracketDepth);
    }

    private static void FindVioletViolations(string text, string location, List<string> violations)
    {
        foreach (Match match in HexColorRegex().Matches(text))
        {
            var hex = match.Value;
            if (hex.Length - 1 is not (3 or 4 or 6 or 8))
                continue;

            var (chroma, hue) = HexToOklch(hex);
            if (IsBannedVioletOklch(chroma, hue))
                violations.Add($"{location} -> hex {hex} (OKLCH C={chroma:F3}, H={hue:F1}°)");
        }

        foreach (Match match in RgbFunctionRegex().Matches(text))
        {
            if (TryParseRgbFunction(match.Groups[1].Value, out var r, out var g, out var b))
            {
                var (chroma, hue) = SrgbToOklch(r, g, b);
                if (IsBannedVioletOklch(chroma, hue))
                    violations.Add($"{location} -> {match.Value} (OKLCH C={chroma:F3}, H={hue:F1}°)");
            }
        }

        foreach (var named in BannedVioletNamedColors)
        {
            if (Regex.IsMatch(text, $@"(?<![a-z0-9_-]){named}(?![a-z0-9_-])", RegexOptions.IgnoreCase))
                violations.Add($"{location} -> named violet color '{named}'");
        }
    }

    private static bool IsBannedVioletOklch(double chroma, double hue) =>
        chroma > VioletChromaThreshold && hue is >= VioletHueMin and <= VioletHueMax;

    private static (double Chroma, double Hue) HexToOklch(string hex)
    {
        var span = hex.AsSpan().TrimStart('#');
        int r, g, b;
        if (span.Length is 3 or 4)
        {
            r = ParseHexNibble(span[0]) * 17;
            g = ParseHexNibble(span[1]) * 17;
            b = ParseHexNibble(span[2]) * 17;
        }
        else
        {
            r = int.Parse(span[..2], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            g = int.Parse(span[2..4], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
            b = int.Parse(span[4..6], NumberStyles.HexNumber, CultureInfo.InvariantCulture);
        }

        return SrgbToOklch(r / 255.0, g / 255.0, b / 255.0);
    }

    private static int ParseHexNibble(char ch) => ch switch
    {
        >= '0' and <= '9' => ch - '0',
        >= 'a' and <= 'f' => ch - 'a' + 10,
        >= 'A' and <= 'F' => ch - 'A' + 10,
        _ => throw new FormatException($"Invalid hex digit '{ch}'.")
    };

    private static bool TryParseRgbFunction(string args, out double r, out double g, out double b)
    {
        r = g = b = 0;
        var beforeSlash = args.Split('/', 2)[0];
        var parts = beforeSlash.Split([',', ' ', '\t', '\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length < 3)
            return false;

        static bool TryChannel(string token, out double value)
        {
            value = 0;
            if (token.EndsWith('%'))
            {
                if (!double.TryParse(token[..^1], NumberStyles.Float, CultureInfo.InvariantCulture, out var pct))
                    return false;
                value = pct / 100.0;
                return true;
            }

            if (!double.TryParse(token, NumberStyles.Float, CultureInfo.InvariantCulture, out var num))
                return false;
            value = num / 255.0;
            return true;
        }

        return TryChannel(parts[0], out r) && TryChannel(parts[1], out g) && TryChannel(parts[2], out b);
    }

    private static (double Chroma, double Hue) SrgbToOklch(double r, double g, double b)
    {
        static double Linearize(double c)
        {
            var clamped = Math.Clamp(c, 0.0, 1.0);
            return clamped <= 0.04045
                ? clamped / 12.92
                : Math.Pow((clamped + 0.055) / 1.055, 2.4);
        }

        var lr = Linearize(r);
        var lg = Linearize(g);
        var lb = Linearize(b);

        var l = Math.Cbrt((0.4122214708 * lr) + (0.5363325363 * lg) + (0.0514459929 * lb));
        var m = Math.Cbrt((0.2119034982 * lr) + (0.6806995451 * lg) + (0.1073969566 * lb));
        var s = Math.Cbrt((0.0883024619 * lr) + (0.2817188376 * lg) + (0.6299787005 * lb));

        var labA = (1.9779984951 * l) - (2.4285922050 * m) + (0.4505937099 * s);
        var labB = (0.0259040371 * l) + (0.7827717662 * m) - (0.8086757660 * s);

        var chroma = Math.Sqrt((labA * labA) + (labB * labB));
        var hue = Math.Atan2(labB, labA) * (180.0 / Math.PI);
        if (hue < 0.0)
            hue += 360.0;

        return (chroma, hue);
    }

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(responder(request));
    }

    [GeneratedRegex(@"data-on[:-]|data-bind|data-signals|datastar|/sse/app", RegexOptions.IgnoreCase)]
    private static partial Regex DatastarPattern();

    [GeneratedRegex(@"kanban|board__column|noe-column|data-column", RegexOptions.IgnoreCase)]
    private static partial Regex KanbanPattern();

    [GeneratedRegex(@"/\*[\s\S]*?\*/")]
    private static partial Regex CommentRegex();

    [GeneratedRegex(@"font-family\s*:\s*([^;{}]+)", RegexOptions.IgnoreCase)]
    private static partial Regex FontFamilyDeclarationRegex();

    [GeneratedRegex(@"#[0-9a-fA-F]{3,8}\b")]
    private static partial Regex HexColorRegex();

    [GeneratedRegex(@"rgba?\(\s*([^)]+)\)", RegexOptions.IgnoreCase)]
    private static partial Regex RgbFunctionRegex();
}
