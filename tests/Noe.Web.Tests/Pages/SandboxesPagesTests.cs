using System.Text.RegularExpressions;
using System.Xml.Linq;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Pages.Sandboxes;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class SandboxesPagesTests
{
    private static readonly string[] ExpectedTileIds =
    [
        "rec-journal-ack",
        "rec-checkpoint-gaps",
        "rec-deletion-eligibility",
        "rec-uncertain-effects",
        "rec-mesh-sync-age",
        "rec-authority",
        "rec-backups-drills",
        "rec-provider-image-compat",
        "rec-agent37-native-backups"
    ];

    private static readonly string[] ExpectedHarnesses =
    [
        "Direct API",
        "OpenCode v1",
        "OpenCode v2",
        "Codex app-server",
        "Claude Code",
        "Antigravity ACP",
        "Pi RPC"
    ];

    [Fact]
    public async Task SandboxesMeshView_SandboxesTab_RendersKpisSandboxesReadinessAndActions()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetSandboxesPageAsync(SeededIds.Workspace);
        var tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["MeshPeers"] = reader.GetMeshPeers(),
            ["CostBreakdown"] = reader.GetSandboxCostBreakdown(),
            ["RecoverabilityTiles"] = tiles,
            ["ActiveTab"] = "sandboxes",
            ["ReferenceTime"] = clock.GetUtcNow()
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        Assert.Contains("Machines &amp; Mesh", raw, StringComparison.Ordinal);
        Assert.Contains("Active Sandboxes", html, StringComparison.Ordinal);
        Assert.Contains("Active Threads Hosted", html, StringComparison.Ordinal);
        Assert.Contains("$21.40", html, StringComparison.Ordinal);
        Assert.Contains("$60.00", html, StringComparison.Ordinal);
        Assert.Contains("$0.08/GB-mo", html, StringComparison.Ordinal);
        Assert.DoesNotContain("$0.09", html, StringComparison.Ordinal);
        Assert.Contains("Mode A · Anchor: homelab · Healthy", html, StringComparison.Ordinal);

        Assert.Contains("sbx-us-01", html, StringComparison.Ordinal);
        Assert.Contains("sbx-eu-vm-02", html, StringComparison.Ordinal);
        Assert.Contains("sbx-pub-03", html, StringComparison.Ordinal);
        Assert.Contains("default · gVisor 4×16 40 GB", html, StringComparison.Ordinal);
        Assert.Contains("vm · KVM 4×32 80 GB", html, StringComparison.Ordinal);
        Assert.Contains("private", html, StringComparison.Ordinal);
        Assert.Contains("public", html, StringComparison.Ordinal);

        Assert.Contains("ProcessAlive", html, StringComparison.Ordinal);
        Assert.Contains("Authenticated", html, StringComparison.Ordinal);
        Assert.Contains("StateSync", html, StringComparison.Ordinal);
        Assert.Contains("Ready", html, StringComparison.Ordinal);

        Assert.Contains("@get('/frag/sandboxes?tab=sandboxes')", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/sandboxes?tab=mesh')", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/sandboxes?tab=recoverability')", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/sandboxes?tab=snapshots')", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/settings/general#authority\"", html, StringComparison.Ordinal);
        Assert.Contains("data-frag=\"/frag/settings/general\"", html, StringComparison.Ordinal);
        Assert.Contains("data-scroll-target=\"authority\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("/frag/settings/general#authority", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/sandboxes/sbx-us-01/sleep')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/sandboxes/sbx-eu-vm-02/wake')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/sandboxes/sbx-us-01/evacuate')", html, StringComparison.Ordinal);
        Assert.Contains("del-block-sbx-us-01", html, StringComparison.Ordinal);
        Assert.Contains("no verified evacuation receipt", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("left:80.0%", html, StringComparison.Ordinal);
        Assert.DoesNotContain("@@get", html, StringComparison.Ordinal);
        Assert.DoesNotContain("@@post", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SandboxesMeshView_MeshTab_RendersNetBirdPeersAndControls()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetSandboxesPageAsync(SeededIds.Workspace);
        var tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["MeshPeers"] = reader.GetMeshPeers(),
            ["CostBreakdown"] = reader.GetSandboxCostBreakdown(),
            ["RecoverabilityTiles"] = tiles,
            ["ActiveTab"] = "mesh",
            ["ReferenceTime"] = clock.GetUtcNow()
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        Assert.Contains("Mesh Peers (NetBird)", html, StringComparison.Ordinal);
        Assert.Contains("homelab", html, StringComparison.Ordinal);
        Assert.Contains("mario-laptop", html, StringComparison.Ordinal);
        Assert.Contains("sbx-us-01", html, StringComparison.Ordinal);
        Assert.Contains("sbx-eu-vm-02", html, StringComparison.Ordinal);
        Assert.Contains("TrustedAdmin", html, StringComparison.Ordinal);
        Assert.Contains("Sandbox", html, StringComparison.Ordinal);
        Assert.Contains("100.88.1.10", html, StringComparison.Ordinal);
        Assert.Contains("fd7a:115c:a1e0::10", html, StringComparison.Ordinal);
        Assert.Contains("cloud-byop", html, StringComparison.Ordinal);
        Assert.Contains("self-hosted", html, StringComparison.Ordinal);
        Assert.Contains("direct", html, StringComparison.Ordinal);
        Assert.Contains("Enroll peer", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mesh/peers/enroll')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/mesh/peers/peer-mario-laptop/revoke')", html, StringComparison.Ordinal);
        Assert.Contains("Authority anchor cannot be revoked directly", html, StringComparison.Ordinal);
        Assert.Contains("$0.08", html, StringComparison.Ordinal);
        Assert.DoesNotContain("$0.09", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SandboxesMeshView_RecoverabilityTab_EmbedsAllNineTilesWithoutDoublePageWrapper()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetSandboxesPageAsync(SeededIds.Workspace);
        var tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["MeshPeers"] = reader.GetMeshPeers(),
            ["CostBreakdown"] = reader.GetSandboxCostBreakdown(),
            ["RecoverabilityTiles"] = tiles,
            ["ActiveTab"] = "recoverability",
            ["ReferenceTime"] = clock.GetUtcNow()
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        Assert.Equal(1, CountOccurrences(html, "class=\"noe-page\""));
        foreach (var tileId in ExpectedTileIds)
        {
            Assert.Contains($"id=\"{tileId}\"", html, StringComparison.Ordinal);
        }

        Assert.Contains("Reconcile", html, StringComparison.Ordinal);
        Assert.Contains("Mark resolved (step-up)", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/recoverability/reconcile')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/recoverability/resolve?tile=uncertain-effects')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/backup/create')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/backup/drill')", html, StringComparison.Ordinal);
        Assert.Contains("sbx-us-01 — Blocked:", html, StringComparison.Ordinal);
        Assert.Contains("Recent Backups &amp; Restore Drills", raw, StringComparison.Ordinal);
        Assert.Contains("bkp-2026-12-15-g42", html, StringComparison.Ordinal);

        foreach (var harness in ExpectedHarnesses)
        {
            Assert.Contains(harness, html, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task SandboxesMeshView_SnapshotsTab_RendersGoldenImagesHygieneAndRebuildActions()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetSandboxesPageAsync(SeededIds.Workspace);
        var tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);

        var raw = await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["MeshPeers"] = reader.GetMeshPeers(),
            ["CostBreakdown"] = reader.GetSandboxCostBreakdown(),
            ["RecoverabilityTiles"] = tiles,
            ["ActiveTab"] = "snapshots",
            ["ReferenceTime"] = clock.GetUtcNow()
        });
        var html = RazorTestHarness.Decode(raw);

        AssertCleanStaticSsr(html);
        Assert.Contains("sandbox-default", html, StringComparison.Ordinal);
        Assert.Contains("3.90 GB", html, StringComparison.Ordinal);
        Assert.Contains("sandbox-vm", html, StringComparison.Ordinal);
        Assert.Contains("4.63 GB", html, StringComparison.Ordinal);
        Assert.Contains("12 GB warn", html, StringComparison.Ordinal);
        Assert.Contains("Credential-free", html, StringComparison.Ordinal);
        Assert.Contains("filesystem mode", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/snapshots/sandbox-default/rebuild')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/snapshots/sandbox-vm/rebuild')", html, StringComparison.Ordinal);
        Assert.Contains("$0.08", html, StringComparison.Ordinal);
        Assert.DoesNotContain("$0.09", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SandboxesMeshView_AllTab_RendersEverySection()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var projection = await reader.GetSandboxesPageAsync(SeededIds.Workspace);
        var tiles = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);

        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = projection,
            ["MeshPeers"] = reader.GetMeshPeers(),
            ["CostBreakdown"] = reader.GetSandboxCostBreakdown(),
            ["RecoverabilityTiles"] = tiles,
            ["ActiveTab"] = "all",
            ["ReferenceTime"] = clock.GetUtcNow()
        }));

        AssertCleanStaticSsr(html);
        Assert.Contains("id=\"sandboxes\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"mesh\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"recoverability\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"snapshots\"", html, StringComparison.Ordinal);
        Assert.Contains("homelab", html, StringComparison.Ordinal);
        Assert.Contains("sbx-us-01", html, StringComparison.Ordinal);
        Assert.Contains("sbx-eu-vm-02", html, StringComparison.Ordinal);
        foreach (var tileId in ExpectedTileIds)
        {
            Assert.Contains($"id=\"{tileId}\"", html, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task RecoverabilityDashboardView_Standalone_RendersAllNineTilesAndUpdatesAfterReconcile()
    {
        var clock = new ManualTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
        var reader = new SeededNoeProjectionReader(clock);
        var sandboxes = (await reader.GetSandboxesPageAsync(SeededIds.Workspace)).Sandboxes;
        var tilesBefore = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);

        var htmlBefore = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<RecoverabilityDashboardView>(new Dictionary<string, object?>
        {
            ["Tiles"] = tilesBefore,
            ["Sandboxes"] = sandboxes,
            ["ReferenceTime"] = clock.GetUtcNow()
        }));

        AssertCleanStaticSsr(htmlBefore);
        Assert.Contains("2 blocked", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-page\"", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("1 item needs attention before retry", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("Reconcile", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("Mark resolved (step-up)", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("14-day restore drill threshold", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/backup/create')", htmlBefore, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/backup/drill')", htmlBefore, StringComparison.Ordinal);
        foreach (var tileId in ExpectedTileIds)
        {
            Assert.Contains($"id=\"{tileId}\"", htmlBefore, StringComparison.Ordinal);
        }

        Assert.True(reader.ReconcileTile("uncertain-effects", out _));
        var tilesAfter = await reader.GetRecoverabilityTilesAsync(SeededIds.Workspace);
        var htmlAfter = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<RecoverabilityDashboardView>(new Dictionary<string, object?>
        {
            ["Tiles"] = tilesAfter,
            ["Sandboxes"] = sandboxes,
            ["ReferenceTime"] = clock.GetUtcNow()
        }));

        Assert.Contains("All recoverability checks healthy", htmlAfter, StringComparison.Ordinal);
        Assert.DoesNotContain("Mark resolved (step-up)", htmlAfter, StringComparison.Ordinal);
        Assert.DoesNotContain("@post('/cmd/recoverability/reconcile')", htmlAfter, StringComparison.Ordinal);
    }

    [Fact]
    public async Task RecoverabilityDashboardView_CriticalUncertainTile_UsesDangerResolveButton()
    {
        var tiles = new RecoverabilityTileProjection[]
        {
            new("uncertain-effects", "Uncertain external effects", "3 unknown", "Three ledger effects awaiting verification.", TileHealth.Critical, "Reconcile", "/cmd/recoverability/reconcile")
        };

        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<RecoverabilityDashboardView>(new Dictionary<string, object?>
        {
            ["Tiles"] = tiles
        }));

        Assert.Contains("1 critical recoverability issue", html, StringComparison.Ordinal);
        Assert.Contains("noe-btn--danger", html, StringComparison.Ordinal);
        Assert.Contains("Critical", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/recoverability/reconcile')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/recoverability/resolve?tile=uncertain-effects')", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SandboxesMeshView_BudgetThresholdsAndEmptyState_RenderCleanly()
    {
        var emptyProj = new SandboxesPageProjection([], 0m, 60m, 0, 0, 1);
        var emptyHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = emptyProj
        }));
        Assert.Contains("No sandboxes provisioned", emptyHtml, StringComparison.Ordinal);

        var softCapProj = new SandboxesPageProjection([], 51m, 60m, 0, 0, 2);
        var softCapHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = softCapProj
        }));
        Assert.Contains("width:85.0%;background:var(--noe-status-waiting);", softCapHtml, StringComparison.Ordinal);

        var overCapProj = new SandboxesPageProjection([], 68m, 60m, 0, 0, 3);
        var overCapHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SandboxesMeshView>(new Dictionary<string, object?>
        {
            ["Projection"] = overCapProj
        }));
        Assert.Contains("width:100.0%;background:var(--noe-status-failed);", overCapHtml, StringComparison.Ordinal);
    }

    [Fact]
    public void SandboxesPages_FollowStaticSsrRulesAndOnlyUseValidSpriteIcons()
    {
        var root = FindRepoRoot();
        var pagesDir = Path.Combine(root, "src", "Noe.Web", "Pages", "Sandboxes");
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
            Assert.DoesNotContain("$0.09", text, StringComparison.Ordinal);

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
        private DateTimeOffset _utcNow = initialUtc;

        public override DateTimeOffset GetUtcNow() => _utcNow;
    }
}
