using System.Text.RegularExpressions;
using System.Xml.Linq;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Analytics;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class AnalyticsPagesTests
{
    private static readonly DateTimeOffset FixedNow = new(2026, 12, 18, 16, 0, 0, TimeSpan.Zero);

    [Fact]
    public async Task AnalyticsAuditView_CostTab_RendersKpisSparklinesChartModelsAndSpecialists()
    {
        var clock = new ManualTimeProvider(FixedNow);
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetAnalyticsPageAsync(SeededIds.Workspace, FixedNow.AddDays(-13), FixedNow);
        var detail = reader.GetAnalyticsDetail();
        var audit = await reader.GetAuditEntriesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<AnalyticsAuditView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["Detail"] = detail,
            ["AuditEntries"] = audit,
            ["ActiveTab"] = "cost",
            ["ReferenceTime"] = FixedNow
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        AssertNoSvgNaN(html);

        Assert.Contains("Analytics &amp; Audit", raw, StringComparison.Ordinal);
        Assert.Contains("Zero prompts or file contents stored", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/analytics?tab=cost')", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/analytics?tab=audit')", html, StringComparison.Ordinal);
        Assert.Contains("/api/analytics/export.csv", html, StringComparison.Ordinal);
        Assert.Contains("/api/analytics/export.jsonl", html, StringComparison.Ordinal);

        // 4 KPI cards with sparklines
        Assert.Contains("id=\"kpi-total-spend\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"kpi-cache-hit\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"kpi-total-tokens\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"kpi-cost-per-pr\"", html, StringComparison.Ordinal);
        Assert.Equal(4, CountOccurrences(html, "class=\"noe-sparkline\""));
        Assert.Contains("$26.48", html, StringComparison.Ordinal);
        Assert.Contains("81.3%", html, StringComparison.Ordinal);
        Assert.Contains("34.2%", html, StringComparison.Ordinal);
        Assert.Contains("cache-read", html, StringComparison.Ordinal);
        Assert.Contains("reasoning", html, StringComparison.Ordinal);
        Assert.Contains("$1.10", html, StringComparison.Ordinal);

        // 14-day pure SVG chart with theme-aware CSS custom properties (OLED & light contrast)
        Assert.Contains("id=\"analytics-daily-chart\"", html, StringComparison.Ordinal);
        Assert.Contains("var(--noe-accent)", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("var(--noe-accent-cyan)", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("var(--noe-verified)", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("var(--noe-swarm)", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("#7c5cff", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("#22d3ee", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("#2ee59d", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("#ffe14d", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("<polyline", html, StringComparison.Ordinal);
        Assert.Equal(28, CountOccurrences(html, "<rect ")); // 14 spend + 14 savings bars

        // Model & profile breakdown
        Assert.Contains("DeepSeek-V4.1-Flash-1214", html, StringComparison.Ordinal);
        Assert.Contains("Peak vs off-peak", html, StringComparison.Ordinal);
        Assert.Contains("Meta Muse Ember 1.1", html, StringComparison.Ordinal);
        Assert.Contains("16k/32k cap", html, StringComparison.Ordinal);
        Assert.Contains("frontier-plan", html, StringComparison.Ordinal);
        Assert.Contains("frontier-review", html, StringComparison.Ordinal);
        Assert.Contains("frontier-escalate", html, StringComparison.Ordinal);
        Assert.Contains("claude-opus-5-5", html, StringComparison.Ordinal);
        Assert.Contains("gpt-6.3-astra", html, StringComparison.Ordinal);

        // Specialist breakdown strip
        Assert.Contains("id=\"spec-pm\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"spec-coding\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"spec-qa\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"spec-review\"", html, StringComparison.Ordinal);
        Assert.Contains("PM", html, StringComparison.Ordinal);
        Assert.Contains("Coding", html, StringComparison.Ordinal);
        Assert.Contains("QA", html, StringComparison.Ordinal);
        Assert.Contains("Review", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnalyticsAuditView_AuditTab_EmbedsAuditFeedWithoutDoublePageWrapper()
    {
        var clock = new ManualTimeProvider(FixedNow);
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetAnalyticsPageAsync(SeededIds.Workspace, FixedNow.AddDays(-13), FixedNow);
        var detail = reader.GetAnalyticsDetail();
        var audit = await reader.GetAuditEntriesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<AnalyticsAuditView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["Detail"] = detail,
            ["AuditEntries"] = audit,
            ["ActiveTab"] = "audit",
            ["ReferenceTime"] = FixedNow
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        Assert.Equal(1, CountOccurrences(html, "class=\"noe-page\""));
        Assert.Contains("id=\"audit-feed\"", html, StringComparison.Ordinal);
        Assert.Contains("usr-mario", html, StringComparison.Ordinal);
        Assert.Contains("usr-elena", html, StringComparison.Ordinal);
        Assert.Contains("merge-executor", html, StringComparison.Ordinal);
        Assert.Contains("policy-engine", html, StringComparison.Ordinal);
        Assert.Contains("term 14", html, StringComparison.Ordinal);
        Assert.Contains("term 13", html, StringComparison.Ordinal);
        Assert.Contains("runAs", html, StringComparison.Ordinal);
        Assert.Contains("authorityTerm", html, StringComparison.Ordinal);
        Assert.Contains("Export JSONL", html, StringComparison.Ordinal);
        Assert.Contains("/api/audit/export.jsonl", html, StringComparison.Ordinal);
        Assert.Equal(1, CountOccurrences(html, "Export JSONL"));
        Assert.Contains("@get('/frag/analytics?tab=audit&actor=usr-mario')", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/analytics?tab=audit&actor=usr-elena')", html, StringComparison.Ordinal);
        Assert.Contains("/p/noe?pr=142", html, StringComparison.Ordinal);
        Assert.Contains("/sandboxes#sbx-sbx-eu-vm-02", html, StringComparison.Ordinal);
        Assert.Contains("/settings#policy", html, StringComparison.Ordinal);
        Assert.Contains("/s/shr-noe-demo-snapshot", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnalyticsAuditView_EmptySeries_RendersEmptyStatesWithZeroNaN()
    {
        var emptyProjection = new AnalyticsPageProjection(
            FixedNow.AddDays(-13),
            FixedNow,
            TotalRuns: 0,
            MergedPrCount: 0,
            AutoMergedPrCount: 0,
            TotalInputTokens: 0,
            TotalOutputTokens: 0,
            TotalEstimatedCostUsd: 0m,
            MedianVerifyToMergeMinutes: 0,
            CostSeries: [],
            Revision: 1);

        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<AnalyticsAuditView>(new Dictionary<string, object?>
        {
            ["Projection"] = emptyProjection,
            ["ActiveTab"] = "cost",
            ["ReferenceTime"] = FixedNow
        }));

        AssertCleanStaticSsr(html);
        AssertNoSvgNaN(html);
        Assert.Contains("No daily spend data", html, StringComparison.Ordinal);
        Assert.Contains("No model usage recorded", html, StringComparison.Ordinal);
        Assert.Contains("$0.00", html, StringComparison.Ordinal);
        Assert.Contains("0.0%", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AnalyticsAuditView_NonFiniteAndSinglePointData_RendersSafeSvgWithoutNaN()
    {
        var singleProjection = new AnalyticsPageProjection(
            FixedNow.AddDays(-1),
            FixedNow,
            TotalRuns: 3,
            MergedPrCount: 0,
            AutoMergedPrCount: 0,
            TotalInputTokens: 100_000,
            TotalOutputTokens: 20_000,
            TotalEstimatedCostUsd: 0.42m,
            MedianVerifyToMergeMinutes: 2.5,
            CostSeries: [new("12-18", 0.42m)],
            Revision: 2);
        var detail = new SeededAnalyticsDetail(
            [new("DeepSeek-V4.1-Flash-1214", 100_000, 50_000, 20_000, double.NaN, 0.42m)],
            [new("12-18", 50m)],
            [new("12-18", 120m)],
            CostPerMergedPrUsd: 0m,
            SwaPrimingSavingsPercent: double.NaN);

        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<AnalyticsAuditView>(new Dictionary<string, object?>
        {
            ["Projection"] = singleProjection,
            ["Detail"] = detail,
            ["ActiveTab"] = "cost",
            ["ReferenceTime"] = FixedNow
        }));

        AssertCleanStaticSsr(html);
        AssertNoSvgNaN(html);
        Assert.Contains("id=\"analytics-daily-chart\"", html, StringComparison.Ordinal);
        Assert.Contains("DeepSeek-V4.1-Flash-1214", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AuditFeedView_Standalone_RendersChronologicalEntriesFiltersAndExport()
    {
        var clock = new ManualTimeProvider(FixedNow);
        var reader = new SeededNoeProjectionReader(clock);
        var audit = await reader.GetAuditEntriesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<AuditFeedView>(new Dictionary<string, object?>
        {
            ["Entries"] = audit,
            ["Embedded"] = false,
            ["ReferenceTime"] = FixedNow
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        Assert.Contains("class=\"noe-page\"", html, StringComparison.Ordinal);
        Assert.Contains("Audit &amp; Activity Feed", raw, StringComparison.Ordinal);
        Assert.Contains("Zero prompts or file contents stored", html, StringComparison.Ordinal);
        Assert.Contains("Export JSONL", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/api/audit/export.jsonl\"", html, StringComparison.Ordinal);
        Assert.Contains("pow.verify", html, StringComparison.Ordinal);
        Assert.Contains("needs_you.claim", html, StringComparison.Ordinal);
        Assert.Contains("sandbox.sleep", html, StringComparison.Ordinal);
        Assert.Contains("share.create", html, StringComparison.Ordinal);
        Assert.Contains("policy.activate", html, StringComparison.Ordinal);
        Assert.Contains("secret.rotate", html, StringComparison.Ordinal);
        Assert.Contains("usr-mario", html, StringComparison.Ordinal);
        Assert.Contains("usr-elena", html, StringComparison.Ordinal);
        Assert.Contains("merge-executor", html, StringComparison.Ordinal);
        Assert.Contains("term 14", html, StringComparison.Ordinal);
        Assert.Contains("term 13", html, StringComparison.Ordinal);
        Assert.Contains("noe-avatar", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/analytics?tab=audit', {contentType: 'form'})", html, StringComparison.Ordinal);

        // Verify chronological descending order (aud-501 at -1m before aud-506 at -12d)
        var idx501 = html.IndexOf("id=\"aud-aud-501\"", StringComparison.Ordinal);
        var idx506 = html.IndexOf("id=\"aud-aud-506\"", StringComparison.Ordinal);
        Assert.True(idx501 >= 0 && idx506 > idx501, "Audit entries should be ordered newest first.");
    }

    [Fact]
    public async Task AuditFeedView_ActiveFilters_NarrowRowsAndUpdateExportLink()
    {
        var clock = new ManualTimeProvider(FixedNow);
        var reader = new SeededNoeProjectionReader(clock);
        var audit = await reader.GetAuditEntriesAsync(SeededIds.Workspace);

        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<AuditFeedView>(new Dictionary<string, object?>
        {
            ["Entries"] = audit,
            ["ActorFilter"] = "usr-elena",
            ["ProjectFilter"] = "noe",
            ["KindFilter"] = "needs_you.claim",
            ["Embedded"] = true,
            ["ReferenceTime"] = FixedNow
        }));

        AssertCleanStaticSsr(html);
        Assert.DoesNotContain("class=\"noe-page\"", html, StringComparison.Ordinal);
        Assert.Contains("1 / 6 entries", html, StringComparison.Ordinal);
        Assert.Contains("id=\"aud-aud-502\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"aud-aud-501\"", html, StringComparison.Ordinal);
        Assert.Contains("/api/audit/export.jsonl?actor=usr-elena&project=noe&kind=needs_you.claim", html, StringComparison.Ordinal);
        Assert.Contains("Clear filters", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task AuditFeedView_ZeroMatchingFilter_RendersEmptyStateWithClearAction()
    {
        var clock = new ManualTimeProvider(FixedNow);
        var reader = new SeededNoeProjectionReader(clock);
        var audit = await reader.GetAuditEntriesAsync(SeededIds.Workspace);

        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<AuditFeedView>(new Dictionary<string, object?>
        {
            ["Entries"] = audit,
            ["ActorFilter"] = "usr-nonexistent",
            ["Embedded"] = true,
            ["ReferenceTime"] = FixedNow
        }));

        AssertCleanStaticSsr(html);
        Assert.Contains("No matching audit entries", html, StringComparison.Ordinal);
        Assert.Contains("0 / 6 entries", html, StringComparison.Ordinal);
        Assert.Contains("Clear filters", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/analytics?tab=audit')", html, StringComparison.Ordinal);
    }

    [Fact]
    public void AnalyticsPages_FollowStaticSsrRulesAndOnlyUseValidSpriteIcons()
    {
        var root = FindRepoRoot();
        var pagesDir = Path.Combine(root, "src", "Noe.Web", "Pages", "Analytics");
        var spritePath = Path.Combine(root, "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");

        var doc = XDocument.Parse(File.ReadAllText(spritePath));
        XNamespace svgNs = "http://www.w3.org/2000/svg";
        var symbols = doc.Descendants(svgNs + "symbol")
            .Select(el => el.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        var files = Directory.EnumerateFiles(pagesDir, "*.razor", SearchOption.AllDirectories)
            .Concat(Directory.EnumerateFiles(pagesDir, "*.cs", SearchOption.AllDirectories))
            .ToArray();

        Assert.NotEmpty(files);
        var missingIcons = new List<string>();

        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("@page", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@rendermode", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@onclick", text, StringComparison.Ordinal);
            Assert.DoesNotContain("blazor.web.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("SignalR", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("RazorSlices", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("chart.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("echarts", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("d3.js", text, StringComparison.OrdinalIgnoreCase);

            foreach (Match m in IconAttrRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!symbols.Contains(symbol))
                {
                    missingIcons.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }
        }

        Assert.True(missingIcons.Count == 0, $"Missing sprite.svg icons: {string.Join(", ", missingIcons)}");
    }

    private static void AssertCleanStaticSsr(string html)
    {
        Assert.DoesNotContain("blazor.web.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@onclick", html, StringComparison.Ordinal);
        Assert.DoesNotContain("@rendermode", html, StringComparison.Ordinal);
        Assert.DoesNotContain("SignalR", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@@get", html, StringComparison.Ordinal);
        Assert.DoesNotContain("@@post", html, StringComparison.Ordinal);
    }

    private static void AssertNoSvgNaN(string html)
    {
        Assert.DoesNotContain("NaN", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Infinity", html, StringComparison.Ordinal);
    }

    private static int CountOccurrences(string source, string value)
    {
        var count = 0;
        var index = 0;
        while ((index = source.IndexOf(value, index, StringComparison.Ordinal)) >= 0)
        {
            count++;
            index += value.Length;
        }

        return count;
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new DirectoryNotFoundException("Could not locate repository root containing Noe.slnx.");
    }

    [GeneratedRegex(@"(?:<NoeIcon[^>]*\bName|\bIcon|\bEmptyIcon)\s*=\s*""([a-z0-9-]+)""")]
    private static partial Regex IconAttrRegex();

    private sealed class ManualTimeProvider(DateTimeOffset initialUtc) : TimeProvider
    {
        public override DateTimeOffset GetUtcNow() => initialUtc;
    }
}
