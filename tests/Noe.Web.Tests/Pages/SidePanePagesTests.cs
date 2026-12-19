using System.Text.RegularExpressions;
using System.Xml.Linq;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Pane;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class SidePanePagesTests
{
    private readonly SeededNoeProjectionReader _reader = new();

    [Fact]
    public void PaneComponentsFollowPureStaticSsrAndValidSpriteIcons()
    {
        var root = FindRepoRoot();
        var paneDir = Path.Combine(root, "src", "Noe.Web", "Pages", "Pane");
        var spritePath = Path.Combine(root, "src", "Noe.Web", "wwwroot", "icons", "sprite.svg");

        var doc = XDocument.Parse(File.ReadAllText(spritePath));
        XNamespace svgNs = "http://www.w3.org/2000/svg";
        var availableSymbols = doc.Descendants(svgNs + "symbol")
            .Select(el => el.Attribute("id")?.Value)
            .Where(id => !string.IsNullOrEmpty(id))
            .ToHashSet(StringComparer.Ordinal);

        var files = Directory.EnumerateFiles(paneDir, "*.razor", SearchOption.AllDirectories)
            .Concat(Directory.EnumerateFiles(paneDir, "*.cs", SearchOption.AllDirectories))
            .ToList();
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

            foreach (Match m in IconAttrRegex().Matches(text))
            {
                var symbol = "icon-" + m.Groups[1].Value;
                if (!availableSymbols.Contains(symbol))
                {
                    missingIcons.Add($"{Path.GetFileName(file)}: {symbol}");
                }
            }
        }

        Assert.True(missingIcons.Count == 0, $"Missing sprite.svg symbols: {string.Join(", ", missingIcons)}");
    }

    [Theory]
    [InlineData("thread", "noe-pane-thread")]
    [InlineData("subagents", "noe-pane-subagents")]
    [InlineData("diffs", "noe-pane-diffs")]
    [InlineData("terminal", "noe-pane-terminal")]
    [InlineData("drive", "noe-pane-drive")]
    [InlineData("library", "noe-pane-library")]
    [InlineData("prs", "noe-pane-prs")]
    [InlineData("preview", "noe-pane-preview")]
    public async Task SidePaneContainerRoutesAllEightTabsWithDatastarNavigation(string tab, string expectedPanelClass)
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<SidePaneContainer>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["ActiveTab"] = tab,
            ["Title"] = "Noe Workbench",
            ["Detail"] = detail,
            ["Open"] = true
        }));

        Assert.Contains("id=\"pane\"", html, StringComparison.Ordinal);
        Assert.Contains("popover=\"manual\"", html, StringComparison.Ordinal);
        Assert.Contains("popovertarget=\"pane\"", html, StringComparison.Ordinal);
        Assert.Contains("popovertargetaction=\"hide\"", html, StringComparison.Ordinal);
        Assert.Contains(">Esc</kbd>", html, StringComparison.Ordinal);
        Assert.Contains(expectedPanelClass, html, StringComparison.Ordinal);
        Assert.Contains($"data-active-tab=\"{tab}\"", html, StringComparison.Ordinal);

        foreach (var candidate in SidePaneTabs.All)
        {
            Assert.Contains($"@get('/frag/p/noe/pane/{candidate.Id}?threadId=thr-noe-bot')", html, StringComparison.Ordinal);
            Assert.Contains($"href=\"/p/noe/pane/{candidate.Id}?threadId=thr-noe-bot\"", html, StringComparison.Ordinal);
        }

        Assert.DoesNotContain("blazor.web.js", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@onclick", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PaneThreadTabSupportsTakeOverHandBackAndTranscript()
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);
        var message = new NoeMessageModel(
            Id: "m-1",
            BlockId: "blk-m-1",
            Kind: NoeMessageKind.Bot,
            AuthorLabel: "Coding Specialist",
            TimestampLabel: "16:58",
            Markdown: "Updated **TopicConnectionManager** cursor guard.",
            Specialist: NoeSpecialistRole.Coding);

        var activeContext = new PaneThreadContext(
            ThreadId: SeededIds.ThreadNoeBot,
            Title: "SSE Replay Fix",
            Status: NoeBotStatus.Working,
            ModelProfile: "DeepSeek-V4.1-Flash-1214",
            OwnerEpoch: new OwnerEpoch(14),
            Specialist: NoeSpecialistRole.Coding,
            SandboxName: "sbx-us-01",
            SandboxId: SeededIds.SandboxUs01.Value,
            IsTakenOver: false,
            CostUsd: 0.042m,
            Tokens: 54_910,
            CacheHitPercent: 81.4,
            HasMoreHistory: true,
            EarliestSeq: 101,
            Messages: [message],
            Logs: detail.Logs);

        var takeOverHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneThreadTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Context"] = activeContext
        }));

        Assert.Contains("SSE Replay Fix", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("epoch 14", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("DeepSeek-V4.1-Flash-1214", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("sbx-us-01", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("Take over", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-bot/takeover')", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-bot/compact')", takeOverHtml, StringComparison.Ordinal);
        // "Load earlier" targets the pane's transcript, never the main conversation (FX-WEB-AUTH #3).
        Assert.Contains("@get('/frag/threads/thr-noe-bot/history?before=101&target=pane')", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("<strong>TopicConnectionManager</strong>", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("noe-cost-chip", takeOverHtml, StringComparison.Ordinal);
        Assert.Contains("noe-specialist", takeOverHtml, StringComparison.Ordinal);

        var handBackHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneThreadTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Context"] = activeContext with { IsTakenOver = true, TakenOverBy = "mario" }
        }));

        Assert.Contains("Hand back", handBackHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-bot/handback')", handBackHtml, StringComparison.Ordinal);
        Assert.Contains("Taken over · mario", handBackHtml, StringComparison.Ordinal);

        var viewerHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneThreadTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Context"] = activeContext,
            ["ViewerRole"] = WorkspaceRole.Viewer
        }));
        Assert.Contains("disabled", viewerHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@post('/cmd/threads/thr-noe-bot/takeover')", viewerHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PaneSubagentsTabRendersSwarmSignalsAndInspectLinks()
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneSubagentsTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["SeededSubagents"] = detail.Subagents
        }));

        Assert.Contains("$_swarm?.['thr-noe-bot']?.done", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-bot/swarm/pause')", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-bot/swarm/cancel')", html, StringComparison.Ordinal);
        Assert.Contains("TopicConnectionManager", html, StringComparison.Ordinal);
        Assert.Contains("wt/agt-01", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/thread?threadId=agt-01')", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PaneDiffsTabEmbedsNoeDiffPreventsScriptBreakoutAndRendersCheckpoints()
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);
        var maliciousDiff =
            "diff --git a/src/xss.html b/src/xss.html\n" +
            "--- a/src/xss.html\n" +
            "+++ b/src/xss.html\n" +
            "@@ -1,1 +1,2 @@\n" +
            "+<script>alert(1)</script><img src=x onerror=alert(1)>\n" +
            "+</SCRIPT><!-- comment -->\n";

        var maliciousFinding = new SeededReviewFinding(
            new FindingId("fnd-xss"),
            "src/xss.html",
            1,
            FindingSeverity.High,
            FindingTriage.Irrelevant,
            "Title </script><img src=x onerror=alert(2)>",
            "Body <!-- test --> </SCRIPT>",
            "astra",
            DateTimeOffset.UtcNow);

        var checkpoints = new[]
        {
            new PaneCheckpointItem("cp-pre-r3", "Before round 3 edits", "a1b2c3d4", DateTimeOffset.UtcNow.AddMinutes(-5), HasGaps: true, GapSummary: "1 untracked blob")
        };

        var rawHtml = await RazorTestHarness.RenderAsync<PaneDiffsTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["DiffFiles"] = detail.DiffFiles,
            ["UnifiedDiff"] = maliciousDiff,
            ["Findings"] = new[] { maliciousFinding },
            ["Checkpoints"] = checkpoints
        });
        Assert.Equal(2, Regex.Matches(rawHtml, "</script>", RegexOptions.IgnoreCase).Count);
        var html = RazorTestHarness.Decode(rawHtml);

        Assert.Contains("<noe-diff", html, StringComparison.Ordinal);
        Assert.Contains("data-ignore-morph", html, StringComparison.Ordinal);
        Assert.Contains("Open 1", html, StringComparison.Ordinal);
        Assert.Contains("Resolved 1", html, StringComparison.Ordinal);
        Assert.Contains("Irrelevant 1", html, StringComparison.Ordinal);
        Assert.DoesNotContain("summary-provided", html, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/checkpoints/cp-pre-r3/rollback')", html, StringComparison.Ordinal);

        // Exactly two <script> elements (plain diff + JSON findings), zero injected breakouts.
        Assert.Equal(2, Regex.Matches(html, "</script>", RegexOptions.IgnoreCase).Count);
        Assert.Contains("\\u003C/script\\u003E", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("\\u003C/SCRIPT\\u003E", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("\\u003C!-- comment --\\u003E", html, StringComparison.OrdinalIgnoreCase);

        var diffScriptMatch = Regex.Match(rawHtml, "<script type=\"text/plain\">(.*?)</script>", RegexOptions.Singleline | RegexOptions.IgnoreCase);
        Assert.True(diffScriptMatch.Success);
        var decodedDiff = System.Text.Json.JsonSerializer.Deserialize<string>(diffScriptMatch.Groups[1].Value);
        Assert.Equal(maliciousDiff, decodedDiff);

        var outsideScripts = Regex.Replace(html, "<script\\b[^>]*>.*?</script>", string.Empty, RegexOptions.Singleline | RegexOptions.IgnoreCase);
        Assert.DoesNotContain("<img", outsideScripts, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void EscapeInlineScriptText_RoundTripsLiteralAndAlreadyEscapedBreakoutSequences()
    {
        const string input = "a</script>b</SCRIPT>c<!--d<\\/script>e<\\!--f\"g\\h\n";
        var encoded = SidePaneFormatting.EscapeInlineScriptText(input);

        Assert.DoesNotContain("</script", encoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<!--", encoded, StringComparison.Ordinal);
        Assert.Equal(input, System.Text.Json.JsonSerializer.Deserialize<string>(encoded));
        Assert.Equal(string.Empty, System.Text.Json.JsonSerializer.Deserialize<string>(SidePaneFormatting.EscapeInlineScriptText(string.Empty)));
    }

    [Fact]
    public async Task SeededDiffTotalsMatchRenderedHunks()
    {
        var file = Assert.Single(_reader.GetSidePaneDetail(SeededIds.ThreadNoeBot).DiffFiles);
        var lines = file.Hunks.SelectMany(h => h.Lines).ToArray();
        var html = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneDiffsTab>(new Dictionary<string, object?>
        {
            ["DiffFiles"] = new[] { file }
        }));
        Assert.Contains("summary-provided", html, StringComparison.Ordinal);
        Assert.Contains("+4", html, StringComparison.Ordinal);
        Assert.Contains("-1", html, StringComparison.Ordinal);
        Assert.Equal(file.Additions, lines.Count(l => l.Kind == '+'));
        Assert.Equal(file.Deletions, lines.Count(l => l.Kind == '-'));
    }

    [Fact]
    public async Task PaneTerminalTabHandlesRunningSleepingWakingAndReadOnlyStates()
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);

        var liveHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneTerminalTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Terminal"] = detail.Terminal,
            ["SandboxState"] = SandboxState.Running,
            ["Ticket"] = "tkt-one-use-30s",
            ["WsBase"] = "wss://anchor.mesh.internal"
        }));

        Assert.Contains("<noe-terminal", liveHtml, StringComparison.Ordinal);
        Assert.Contains("data-ignore-morph", liveHtml, StringComparison.Ordinal);
        Assert.Contains($"sandbox-id=\"{detail.Terminal.SandboxId.Value}\"", liveHtml, StringComparison.Ordinal);
        Assert.Contains($"pty-id=\"{detail.Terminal.PtyId}\"", liveHtml, StringComparison.Ordinal);
        Assert.Contains($"thread-id=\"{SeededIds.ThreadNoeBot.Value}\"", liveHtml, StringComparison.Ordinal);
        Assert.Contains("ticket=\"tkt-one-use-30s\"", liveHtml, StringComparison.Ordinal);
        Assert.Contains("ws-base=\"wss://anchor.mesh.internal\"", liveHtml, StringComparison.Ordinal);
        Assert.Contains("Interactive", liveHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@post('/cmd/pty/attach?", liveHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@post('/cmd/pty/new?", liveHtml, StringComparison.Ordinal);

        var viewerHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneTerminalTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Terminal"] = detail.Terminal,
            ["SandboxState"] = SandboxState.Running,
            ["ViewerRole"] = WorkspaceRole.Viewer
        }));
        Assert.Contains("Read-only", viewerHtml, StringComparison.Ordinal);
        Assert.Contains("readonly=\"\"", viewerHtml, StringComparison.Ordinal);

        var sleepingHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneTerminalTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Terminal"] = detail.Terminal,
            ["SandboxState"] = SandboxState.Sleeping,
            ["Ticket"] = "should-not-appear"
        }));
        Assert.Contains("Sandbox is asleep", sleepingHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("<noe-terminal", sleepingHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("should-not-appear", sleepingHtml, StringComparison.Ordinal);

        var wakingHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneTerminalTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["ThreadId"] = SeededIds.ThreadNoeBot,
            ["Terminal"] = detail.Terminal,
            ["SandboxState"] = SandboxState.Waking,
            ["WakeStage"] = "StateSynchronized",
            ["WakeEtaSeconds"] = 6d
        }));
        Assert.Contains("noe-wake-banner", wakingHtml, StringComparison.Ordinal);
        Assert.Contains("StateSynchronized", wakingHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PaneDriveTabEnforcesVersionCasConflictBannerAndOwnerApproval()
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);
        var docs = detail.DriveDocs.Append(new SeededDriveDocument(
            "src/AGENTS.md",
            "Nested Agent Guide",
            Version: 3,
            Sha256Digest.Compute("agents-md-v3"),
            "elena",
            HasConflictCopy: true,
            DateTimeOffset.UtcNow,
            "Always run scoped tests.")).ToArray();

        var proposal = new PaneDriveProposalView(
            new DriveLearningProposal(
                ProposalId: "dlp-42",
                ProjectId: SeededIds.ProjectNoe,
                Path: "TEAM.md",
                BaseVersion: 12,
                Patch: "+ Prefer Utf8JsonWriter inside script tags",
                ProposedByUserId: SeededIds.UserElena,
                SourceThreadId: SeededIds.ThreadNoeBot,
                State: LearningProposalState.Open),
            ProposedByLabel: "elena",
            ProposedAt: DateTimeOffset.UtcNow);

        var ownerHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneDriveTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["Documents"] = docs,
            ["PrivateDocumentPaths"] = new HashSet<string>(StringComparer.Ordinal) { "NOTES.md" },
            ["LearningProposals"] = new[] { proposal },
            ["ViewerRole"] = WorkspaceRole.Owner,
            ["IsOwner"] = true
        }));

        Assert.Contains("BOT.md", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("TEAM.md", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("NOTES.md", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("DIGEST.md", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("src/AGENTS.md", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("Private notes", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("Conflict copy", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("v12", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("name=\"expectedVersion\" value=\"12\"", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/drive/noe/save', {contentType: 'form'})", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/drive/noe/proposals/dlp-42/approve')", ownerHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/drive/noe/proposals/dlp-42/reject')", ownerHtml, StringComparison.Ordinal);

        var collaboratorHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneDriveTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["Documents"] = docs,
            ["LearningProposals"] = new[] { proposal },
            ["ViewerRole"] = WorkspaceRole.Collaborator,
            ["IsOwner"] = false
        }));
        Assert.Contains("Owner approval required", collaboratorHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/proposals/dlp-42/approve", collaboratorHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/proposals/dlp-42/reject", collaboratorHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PaneLibraryPrsAndPreviewTabsRenderRequiredControlsAndGuards()
    {
        var detail = _reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);

        var libHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PaneLibraryTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["SeededPages"] = detail.LibraryPages
        }));
        Assert.Contains("Multiplexed SSE & Replay Contract", libHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/library/noe/pg-sse-spec/pin')", libHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/library/noe/pg-sse-spec/share')", libHtml, StringComparison.Ordinal);

        var prCheckDetail = new PanePrCheckDetail(
            PrNumber: 142,
            HeadSha: "c4d8e2f1234567890",
            BaseSha: "9f1a2b3c456789012",
            PolicyDigest: "deadbeef11223344",
            MergeQueueEnabled: true,
            StrictUpToDate: true,
            ProtectedPathsTouched: true,
            Checks: [new("dotnet-test", NoeCheckOutcome.Passed, TimeSpan.FromSeconds(14), "aabbccdd1122")],
            CanRevert: true);

        var prsHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PanePrsTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["PullRequests"] = detail.PullRequests,
            ["CheckDetails"] = new[] { prCheckDetail }
        }));
        Assert.Contains("1/3", prsHtml, StringComparison.Ordinal);
        Assert.Contains("2/3", prsHtml, StringComparison.Ordinal);
        Assert.Contains("3/3", prsHtml, StringComparison.Ordinal);
        Assert.Contains("Merge Queue", prsHtml, StringComparison.Ordinal);
        Assert.Contains("Protected path", prsHtml, StringComparison.Ordinal);
        Assert.Contains("policy deadbeef", prsHtml, StringComparison.Ordinal);
        Assert.Contains("dotnet-test", prsHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/prs/142/merge')", prsHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/prs/142/update-branch')", prsHtml, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/prs/142/revert')", prsHtml, StringComparison.Ordinal);

        // Non-allowlisted preview: no iframe rendered.
        var unallowlistedHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PanePreviewTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["Previews"] = detail.Previews
        }));
        Assert.DoesNotContain("<iframe", unallowlistedHtml, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("not on the preview allowlist", unallowlistedHtml, StringComparison.Ordinal);

        // Allowlisted preview + safe image gallery filtering.
        var screenshots = new[]
        {
            new PanePreviewScreenshot("s1", "Desktop OLED", "/media/pr-142-oled.png", Viewport: "1440×900"),
            new PanePreviewScreenshot("s2", "Bad Scheme", "javascript:alert(1)")
        };

        var allowlistedHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PanePreviewTab>(new Dictionary<string, object?>
        {
            ["ProjectSlug"] = "noe",
            ["Previews"] = detail.Previews,
            ["Screenshots"] = screenshots,
            ["AllowlistedHosts"] = new[] { ".mesh.internal" }
        }));
        Assert.Contains("<iframe", allowlistedHtml, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("sandbox=\"allow-scripts allow-same-origin\"", allowlistedHtml, StringComparison.Ordinal);
        Assert.Contains("referrerpolicy=\"no-referrer\"", allowlistedHtml, StringComparison.Ordinal);
        Assert.Contains("src=\"/media/pr-142-oled.png\"", allowlistedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("javascript:", allowlistedHtml, StringComparison.OrdinalIgnoreCase);

        var emptyPreviewHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<PanePreviewTab>());
        Assert.Contains("No preview artifacts yet", emptyPreviewHtml, StringComparison.Ordinal);
    }

    [Fact]
    public void SidePaneTabs_Normalize_MapsInspectAliasToSubagents()
    {
        Assert.Equal(SidePaneTabs.Subagents, SidePaneTabs.Normalize("inspect"));
        Assert.Equal(SidePaneTabs.Subagents, SidePaneTabs.Normalize("  INSPECT "));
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
}
