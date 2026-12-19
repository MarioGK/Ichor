using Noe.Web.Components.Domain;
using Noe.Web.Components.Models;

namespace Noe.Web.Tests.Components;

public sealed class DomainSnapshotTests
{
    [Fact]
    public async Task NoeSidebar_RendersRailKeyboardAttributesAndBlazorNavigation()
    {
        var model = new NoeSidebarModel(
            Title: "Noe Workspace",
            Projects:
            [
                new("noe", "Noe", "NO", "#22d3ee", "/p/noe", "/frag/p/noe", NoeBotStatus.Working, NeedsYouCount: 2, IsActive: true),
                new("docs", "Docs", "DO", "#3d9cff", "/p/docs", "/frag/p/docs", NoeBotStatus.Idle)
            ],
            Bots:
            [
                new("noe", "Noe Bot", "NO", "#22d3ee", "/p/noe", "/frag/p/noe", NoeBotStatus.Working, StatusDetail: "Swarm 18/24", ActiveSwarmCount: 18, NeedsYouCount: 2, IsActive: true)
            ],
            Threads:
            [
                new("t42", "Implement UI primitives", "/p/noe/t/t42", "/frag/p/noe/t/t42", NoeBotStatus.Working, IsActive: true, UnreadCount: 3)
            ],
            OperationsLinks:
            [
                new("Recoverability", "/ops/recoverability", "/frag/ops/recoverability", "shield", Count: 1)
            ],
            GlobalNeedsYouCount: 2,
            AddProjectHref: "/projects/new",
            AddProjectFragUrl: "/frag/projects/new",
            FooterLabel: "Anchor online",
            FooterMeta: "Mode A");

        var html = await RazorTestHarness.RenderAsync<NoeSidebar>(new Dictionary<string, object?>
        {
            ["Model"] = model
        });

        Assert.Contains("data-project-rail", html, StringComparison.Ordinal);
        Assert.Contains("data-kbd-list", html, StringComparison.Ordinal);
        Assert.Contains("data-kbd-item", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/needs-you\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe/t/t42\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Open command palette\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Toggle sidebar\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-current=\"page\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-needs-you-pill__count", html, StringComparison.Ordinal);
        Assert.Contains("Anchor online", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeProjectBotRow_RendersStatusSwarmAndNeedsYouDiamond()
    {
        var model = new NoeProjectBotRowModel(
            Slug: "core",
            Name: "Core Engine",
            Monogram: "CE",
            AccentHex: "#2ee59d",
            Href: "/p/core",
            FragUrl: "/frag/p/core",
            Status: NoeBotStatus.Waiting,
            StatusDetail: "Sandbox wake",
            NeedsYouCount: 1,
            ActiveSwarmCount: 6,
            IsActive: true);

        var html = await RazorTestHarness.RenderAsync<NoeProjectBotRow>(new Dictionary<string, object?>
        {
            ["Model"] = model
        });

        Assert.Contains("noe-bot-row is-active", html, StringComparison.Ordinal);
        Assert.Contains("data-kbd-item", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/core\"", html, StringComparison.Ordinal);
        Assert.Contains("Sandbox wake", html, StringComparison.Ordinal);
        Assert.Contains("noe-bot-row__needs-you", html, StringComparison.Ordinal);
        Assert.Contains("1 needs you", html, StringComparison.Ordinal);
        Assert.Contains("6 active swarm agents", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeMessageRow_RendersAsideRunAsBlockIdAndStreamingTail()
    {
        var aside = new NoeMessageModel(
            Id: "m12",
            BlockId: "blk-t42-12",
            Kind: NoeMessageKind.Aside,
            AuthorLabel: "Alice",
            RunAs: "user:alice",
            TimestampLabel: "16:40",
            Timestamp: new DateTimeOffset(2026, 12, 18, 16, 40, 0, TimeSpan.Zero),
            BodyText: "Let's double-check the migration order.",
            DeliveryState: "Synced",
            ReplyHref: "/p/noe/t/t42?reply=m12",
            ReplyFragUrl: "/frag/reply/m12",
            ReplyCount: 2);

        var asideHtml = await RazorTestHarness.RenderAsync<NoeMessageRow>(new Dictionary<string, object?>
        {
            ["Model"] = aside
        });

        Assert.Contains("noe-msg noe-msg--aside", asideHtml, StringComparison.Ordinal);
        Assert.Contains("data-kind=\"aside\"", asideHtml, StringComparison.Ordinal);
        Assert.Contains("data-block-id=\"blk-t42-12\"", asideHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"blk-t42-12\"", asideHtml, StringComparison.Ordinal);
        Assert.Contains("runAs user:alice", asideHtml, StringComparison.Ordinal);
        Assert.Contains("aside", asideHtml, StringComparison.Ordinal);
        Assert.Contains("2 replies", asideHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Aside from Alice\"", asideHtml, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe/t/t42?reply=m12\"", asideHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Copy message link\"", asideHtml, StringComparison.Ordinal);
        AssertNoDatastarAttributes(asideHtml);

        var streaming = new NoeMessageModel(
            Id: "m13",
            BlockId: "blk-t42-13",
            Kind: NoeMessageKind.Bot,
            AuthorLabel: "Noe Bot",
            Specialist: NoeSpecialistRole.Coding,
            Markdown: "Streaming **plan**:",
            IsStreaming: true,
            TailText: "updating queue engine");

        var streamHtml = await RazorTestHarness.RenderAsync<NoeMessageRow>(new Dictionary<string, object?>
        {
            ["Model"] = streaming
        });

        Assert.Contains("noe-msg--streaming", streamHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"blk-t42-13-tail\"", streamHtml, StringComparison.Ordinal);
        Assert.Contains("aria-live=\"polite\"", streamHtml, StringComparison.Ordinal);
        Assert.Contains("noe-specialist--coding", streamHtml, StringComparison.Ordinal);
        Assert.Contains("<strong>plan</strong>", streamHtml, StringComparison.Ordinal);
        AssertNoDatastarAttributes(streamHtml);
    }

    [Fact]
    public async Task NoeMarkdownBlock_EscapesRawHtmlAndBlocksDangerousSchemes()
    {
        const string markdown = """
            ## Summary

            Hello <script>alert(1)</script> world.

            <img src=x onerror=alert(1)>

            <svg onload=alert(1)></svg>

            [bad link](javascript:alert(1))
            ![bad img](javascript:alert(1))
            [bad data](data:text/html,<script>alert(1)</script>)
            [safe link](https://example.com/docs)

            | Check | Status |
            | --- | --- |
            | build | pass |

            ```csharp
            var x = 1;
            ```
            """;

        var html = await RazorTestHarness.RenderAsync<NoeMarkdownBlock>(new Dictionary<string, object?>
        {
            ["BlockId"] = "blk-t42-17",
            ["Markdown"] = markdown
        });

        Assert.Contains("id=\"blk-t42-17\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-md md\"", html, StringComparison.Ordinal);
        Assert.Contains("data-immutable-block=\"true\"", html, StringComparison.Ordinal);

        Assert.DoesNotContain("<script", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<svg", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<img src=x", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotMatch("(?i)<[^>]+\\bon[a-z]+\\s*=", html);
        Assert.DoesNotContain("href=\"javascript:", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("src=\"javascript:", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("href=\"data:", html, StringComparison.OrdinalIgnoreCase);

        Assert.Contains("&lt;script&gt;alert(1)&lt;/script&gt;", html, StringComparison.Ordinal);
        Assert.Contains("&lt;img src=x onerror=alert(1)&gt;", html, StringComparison.Ordinal);
        Assert.Contains("href=\"https://example.com/docs\" rel=\"noopener noreferrer\"", html, StringComparison.Ordinal);
        Assert.Contains("<table>", html, StringComparison.Ordinal);
        Assert.Contains("<code class=\"language-csharp\">", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeCrewStrip_RendersSpecialistChipsAndCosts()
    {
        IReadOnlyList<NoeCrewMember> members =
        [
            new("c1", "Planner", NoeSpecialistRole.Pm, NoeBotStatus.Idle),
            new("c2", "Flash coders", NoeSpecialistRole.Coding, NoeBotStatus.Working, ActiveCount: 6, CostUsd: 0.041m),
            new("c3", "Adversarial", NoeSpecialistRole.Review, NoeBotStatus.Waiting, CostUsd: 0.12m)
        ];

        var html = await RazorTestHarness.RenderAsync<NoeCrewStrip>(new Dictionary<string, object?>
        {
            ["Members"] = members
        });

        Assert.Contains("noe-crew-strip", html, StringComparison.Ordinal);
        Assert.Contains("noe-specialist--pm", html, StringComparison.Ordinal);
        Assert.Contains("noe-specialist--coding", html, StringComparison.Ordinal);
        Assert.Contains("noe-specialist--review", html, StringComparison.Ordinal);
        Assert.Contains("×6", html, StringComparison.Ordinal);
        Assert.Contains("$0.041", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeSwarmCard_RendersProgressMetricsAndInspectButton()
    {
        var model = new NoeSwarmModel(
            Id: "sw1",
            ThreadKey: "t42",
            Title: "Refactor tests",
            DoneCount: 14,
            RunningCount: 6,
            FailedCount: 0,
            QueuedCount: 4,
            TotalTokens: 183_402,
            CostUsd: 0.041m,
            ModelLabel: "DeepSeek-V4.1-Flash",
            Agents:
            [
                new("a1", "shard-1", NoeBotStatus.Working, Tokens: 12_400),
                new("a2", "shard-2", NoeBotStatus.Idle, Tokens: 9_100)
            ],
            InspectFragUrl: "/frag/swarm/sw1");

        var html = await RazorTestHarness.RenderAsync<NoeSwarmCard>(new Dictionary<string, object?>
        {
            ["Model"] = model
        });

        Assert.Contains("noe-swarm-card", html, StringComparison.Ordinal);
        Assert.Contains("data-swarm-key=\"t42\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"progressbar\"", html, StringComparison.Ordinal);
        Assert.Contains("<strong class=\"noe-num\">14</strong> done", html, StringComparison.Ordinal);
        Assert.Contains("<strong class=\"noe-num\">6</strong> running", html, StringComparison.Ordinal);
        Assert.Contains("<strong class=\"noe-num\">0</strong> failed", html, StringComparison.Ordinal);
        Assert.Contains("183.4k", html, StringComparison.Ordinal);
        Assert.Contains("$0.041", html, StringComparison.Ordinal);
        Assert.Contains("popovertarget=\"pane\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Inspect Refactor tests swarm\"", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoePowCard_StrictlySeparatesFactsFromClaims()
    {
        var model = new NoePowModel(
            RoundId: "r7",
            Title: "U01c components",
            State: NoeVerificationState.Verified,
            HeadSha: "abcdef1234567890",
            BaseSha: "1234567890abcdef",
            Facts:
            [
                new("dotnet build", NoeCheckOutcome.Passed, TimeSpan.FromSeconds(4.2), "99aa88bbccdd"),
                new("dotnet test Noe.Web.Tests", NoeCheckOutcome.Passed, TimeSpan.FromSeconds(1.8))
            ],
            Claims:
            [
                "All 31 components match noe.css tokens."
            ],
            FilesChanged: 34,
            Additions: 1800,
            Deletions: 0,
            EnvironmentDigest: "deadbeefcafe0000",
            DiffFragUrl: "/frag/diff/r7",
            PrUrl: "https://github.com/MarioGK/Noe/pull/42",
            MergeActionUrl: "/cmd/merge/r7",
            VerifiedAtLabel: "Verified · 16:45");

        var html = await RazorTestHarness.RenderAsync<NoePowCard>(new Dictionary<string, object?>
        {
            ["Model"] = model
        });

        var factsIdx = html.IndexOf("data-section=\"facts\"", StringComparison.Ordinal);
        var claimsIdx = html.IndexOf("data-section=\"claims\"", StringComparison.Ordinal);
        Assert.True(factsIdx >= 0, "Expected Facts section.");
        Assert.True(claimsIdx > factsIdx, "Expected distinct Claims section separated from Facts.");

        Assert.Contains("Runner evidence", html, StringComparison.Ordinal);
        Assert.Contains("Unverified", html, StringComparison.Ordinal);
        Assert.Contains("1234567", html, StringComparison.Ordinal);
        Assert.Contains("abcdef1", html, StringComparison.Ordinal);
        Assert.Contains("4.2s", html, StringComparison.Ordinal);
        Assert.Contains("rel=\"noopener noreferrer\"", html, StringComparison.Ordinal);
        Assert.Contains("View diff", html, StringComparison.Ordinal);
        Assert.Contains("<span>Merge</span>", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Theory]
    [InlineData(NoeVerificationState.Verified, "Verified", "noe-verified-chip")]
    [InlineData(NoeVerificationState.Pending, "Pending", "noe-verified-chip--pending")]
    [InlineData(NoeVerificationState.Stale, "Stale", "noe-verified-chip--stale")]
    [InlineData(NoeVerificationState.Failed, "Failed", "noe-verified-chip--failed")]
    public async Task NoeVerifiedChip_RendersAllStates(NoeVerificationState state, string label, string expectedClass)
    {
        var html = await RazorTestHarness.RenderAsync<NoeVerifiedChip>(new Dictionary<string, object?>
        {
            ["State"] = state
        });

        Assert.Contains(expectedClass, html, StringComparison.Ordinal);
        Assert.Contains($"Verification status: {label}", html, StringComparison.Ordinal);
        Assert.Contains("role=\"status\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeNeedsYouCard_RendersClaimReleaseTriageAndEmptySecretInput()
    {
        var openCard = new NoeNeedsYouModel(
            Id: "ny1",
            Kind: NoeNeedsYouKind.Approval,
            State: NoeNeedsYouState.Open,
            Title: "Allow protected path change",
            Summary: "Updates .noe/policy.toml check list.",
            ProjectLabel: "Noe",
            IsUrgent: true,
            ClaimActionUrl: "/cmd/ny/ny1/claim",
            AnswerActionUrl: "/cmd/ny/ny1/approve",
            TriageBar: true,
            TriageIndex: 1,
            TriageTotal: 3,
            TriagePrevFragUrl: "/frag/ny/prev",
            TriageNextFragUrl: "/frag/ny/next");

        var openHtml = await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            ["Model"] = openCard
        });

        Assert.Contains("data-urgent=\"true\"", openHtml, StringComparison.Ordinal);
        Assert.Contains("Urgent", openHtml, StringComparison.Ordinal);
        Assert.Contains("Unclaimed", openHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Claim Allow protected path change\"", openHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Answer Allow protected path change\"", openHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Next item\"", openHtml, StringComparison.Ordinal);
        Assert.Contains("1 / 3", openHtml, StringComparison.Ordinal);
        AssertNoDatastarAttributes(openHtml);

        var claimedCard = openCard with
        {
            State = NoeNeedsYouState.Claimed,
            ClaimantLabel = "Mario",
            ReleaseActionUrl = "/cmd/ny/ny1/release"
        };
        var claimedHtml = await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            ["Model"] = claimedCard
        });

        Assert.Contains("noe-needs-you-card--claimed", claimedHtml, StringComparison.Ordinal);
        Assert.Contains("Claimed by <strong>Mario</strong>", claimedHtml, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Release Allow protected path change\"", claimedHtml, StringComparison.Ordinal);
        AssertNoDatastarAttributes(claimedHtml);

        var secretCard = new NoeNeedsYouModel(
            Id: "ny2",
            Kind: NoeNeedsYouKind.SecretRequest,
            State: NoeNeedsYouState.Open,
            Title: "Provide API key",
            Summary: "Needed for sandbox verification.",
            SecretHint: "AGENT37_TOKEN",
            AnswerActionUrl: "/cmd/secrets/ny2");

        var secretHtml = await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            ["Model"] = secretCard
        });

        Assert.Contains("type=\"password\"", secretHtml, StringComparison.Ordinal);
        Assert.Contains("autocomplete=\"off\"", secretHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("value=\"", secretHtml, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("action=\"/cmd/secrets/ny2\"", secretHtml, StringComparison.Ordinal);
        AssertNoDatastarAttributes(secretHtml);
    }

    [Theory]
    [InlineData(NoeSpecialistRole.Pm, "pm", "PM")]
    [InlineData(NoeSpecialistRole.Coding, "coding", "Coding")]
    [InlineData(NoeSpecialistRole.Qa, "qa", "QA")]
    [InlineData(NoeSpecialistRole.Review, "review", "Review")]
    public async Task NoeSpecialistBadge_RendersAllRoles(NoeSpecialistRole role, string key, string label)
    {
        var html = await RazorTestHarness.RenderAsync<NoeSpecialistBadge>(new Dictionary<string, object?>
        {
            ["Role"] = role
        });

        Assert.Contains($"noe-specialist--{key}", html, StringComparison.Ordinal);
        Assert.Contains(label, html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeStackChip_RendersBarsCountAndOptionalLink()
    {
        var html = await RazorTestHarness.RenderAsync<NoeStackChip>(new Dictionary<string, object?>
        {
            ["Position"] = 2,
            ["Total"] = 3,
            ["Href"] = "/p/noe/stack/s1",
            ["FragUrl"] = "/frag/stack/s1"
        });

        Assert.Contains("2/3", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Stacked PR 2 of 3\"", html, StringComparison.Ordinal);
        Assert.Equal(2, CountOccurrences(html, "class=\"is-filled\""));
        Assert.Contains("href=\"/p/noe/stack/s1\"", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeWakeBanner_RendersEtaProgressAndAction()
    {
        var html = await RazorTestHarness.RenderAsync<NoeWakeBanner>(new Dictionary<string, object?>
        {
            ["SandboxName"] = "sandbox-a",
            ["Stage"] = "Restoring mesh",
            ["EtaSeconds"] = 14.2,
            ["ProgressPercent"] = 62,
            ["ActionLabel"] = "Cancel",
            ["ActionUrl"] = "/cmd/sandbox/a/cancel"
        });

        Assert.Contains("noe-wake-banner", html, StringComparison.Ordinal);
        Assert.Contains("Restoring mesh", html, StringComparison.Ordinal);
        Assert.Contains("~14s", html, StringComparison.Ordinal);
        Assert.Contains("aria-valuenow=\"62\"", html, StringComparison.Ordinal);
        Assert.Contains("Cancel", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeCostChip_RendersFormattedUsdTokensCacheHitAndState()
    {
        var html = await RazorTestHarness.RenderAsync<NoeCostChip>(new Dictionary<string, object?>
        {
            ["AmountUsd"] = 0.041m,
            ["Tokens"] = 183_402L,
            ["CacheHitPercent"] = 92.4,
            ["State"] = NoeCostState.Warn
        });

        Assert.Contains("noe-cost-chip noe-cost-chip--warn", html, StringComparison.Ordinal);
        Assert.Contains("$0.041", html, StringComparison.Ordinal);
        Assert.Contains("183.4k tok", html, StringComparison.Ordinal);
        Assert.Contains("92% hit", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoePresenceBar_RendersViewersAndCount()
    {
        var html = await RazorTestHarness.RenderAsync<NoePresenceBar>(new Dictionary<string, object?>
        {
            ["Model"] = new NoePresenceModel([new("Alice"), new("Bob"), new("Carol")], MaxVisible: 2)
        });

        var decoded = RazorTestHarness.Decode(html);
        Assert.Contains("noe-presence", html, StringComparison.Ordinal);
        Assert.Contains("3 viewing", html, StringComparison.Ordinal);
        Assert.Contains("+1", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeTypingIndicator_HandlesEmptySinglePairAndMany()
    {
        var empty = await RazorTestHarness.RenderAsync<NoeTypingIndicator>(new Dictionary<string, object?>
        {
            ["Names"] = Array.Empty<string>()
        });
        Assert.Equal(string.Empty, empty.Trim());

        var one = await RazorTestHarness.RenderAsync<NoeTypingIndicator>(new Dictionary<string, object?>
        {
            ["Names"] = new[] { "Alice" }
        });
        Assert.Contains("Alice is typing…", RazorTestHarness.Decode(one), StringComparison.Ordinal);
        Assert.Contains("role=\"status\"", one, StringComparison.Ordinal);

        var many = await RazorTestHarness.RenderAsync<NoeTypingIndicator>(new Dictionary<string, object?>
        {
            ["Names"] = new[] { "Alice", "Bob", "Carol", "Dave" }
        });
        Assert.Contains("Alice, Bob and 2 others are typing…", RazorTestHarness.Decode(many), StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeCommandPalette_RendersDialogSearchGroupsAndShortcuts()
    {
        IReadOnlyList<NoePaletteGroup> groups =
        [
            new("Navigation",
            [
                new("home", "Go to Needs you", Href: "/needs-you", FragUrl: "/frag/needs-you", Icon: "bell", ShortcutKeys: ["g", "n"], IsActive: true),
                new("wake", "Wake sandbox-a", ActionUrl: "/cmd/sandbox/a/wake", Icon: "server", Hint: "Action")
            ])
        ];

        var html = await RazorTestHarness.RenderAsync<NoeCommandPalette>(new Dictionary<string, object?>
        {
            ["Groups"] = groups,
            ["Open"] = true
        });

        Assert.Contains("<dialog id=\"noe-palette\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-modal=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("type=\"search\"", html, StringComparison.Ordinal);
        Assert.Contains("data-kbd-list", html, StringComparison.Ordinal);
        Assert.Contains("data-kbd-item", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/needs-you\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"pal-wake\"", html, StringComparison.Ordinal);
        Assert.Contains("Wake sandbox-a", html, StringComparison.Ordinal);
        Assert.Contains("noe-kbd-group", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeRecoverabilityTile_RendersStateBlockingReasonsActionsAndSparkline()
    {
        var model = new NoeRecoverabilityTileModel(
            Id: "effects",
            Title: "Uncertain external effects",
            Value: "2",
            State: NoeRecoverabilityState.Critical,
            Meta: "Oldest: 6m ago",
            BlockingReasons: ["GitHub merge #41 outcome unknown", "Agent 37 delete ack missing"],
            ReconcileActionUrl: "/cmd/ledger/reconcile",
            ResolveActionUrl: "/cmd/ledger/resolve",
            DetailsHref: "/ops/recoverability/effects",
            DetailsFragUrl: "/frag/ops/recoverability/effects",
            TrendPoints: [0, 1, 1, 2]);

        var html = await RazorTestHarness.RenderAsync<NoeRecoverabilityTile>(new Dictionary<string, object?>
        {
            ["Model"] = model
        });

        Assert.Contains("noe-rec-tile noe-rec-tile--critical", html, StringComparison.Ordinal);
        Assert.Contains("Critical", html, StringComparison.Ordinal);
        Assert.Contains("noe-rec-tile__reasons", html, StringComparison.Ordinal);
        Assert.Contains("GitHub merge #41 outcome unknown", html, StringComparison.Ordinal);
        Assert.Contains("<span>Reconcile</span>", html, StringComparison.Ordinal);
        Assert.Contains("<span>Mark resolved</span>", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/ops/recoverability/effects\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-sparkline", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Theory]
    [MemberData(nameof(SparklineEdgeCases))]
    public async Task NoeSparkline_HandlesEdgeCasesWithoutNaNOrInfinity(double[]? values, bool expectEmpty)
    {
        var html = await RazorTestHarness.RenderAsync<NoeSparkline>(new Dictionary<string, object?>
        {
            ["Values"] = values,
            ["AriaLabel"] = "Latency trend"
        });

        Assert.Contains("<svg class=\"noe-sparkline\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"img\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Latency trend\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("NaN", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Infinity", html, StringComparison.OrdinalIgnoreCase);

        if (expectEmpty)
        {
            Assert.Contains("data-empty=\"true\"", html, StringComparison.Ordinal);
            Assert.DoesNotContain("<polyline", html, StringComparison.Ordinal);
        }
        else
        {
            Assert.DoesNotContain("data-empty=\"true\"", html, StringComparison.Ordinal);
            Assert.Contains("<polyline class=\"noe-sparkline__path\"", html, StringComparison.Ordinal);
            Assert.Contains("<path class=\"noe-sparkline__area\"", html, StringComparison.Ordinal);
            Assert.Contains("<circle class=\"noe-sparkline__dot\"", html, StringComparison.Ordinal);
        }
    }

    [Fact]
    public async Task NoeSparkline_BlocksCssInjectionInStrokeColor()
    {
        var html = await RazorTestHarness.RenderAsync<NoeSparkline>(new Dictionary<string, object?>
        {
            ["Values"] = new[] { 1.0, 2.0, 3.0 },
            ["StrokeColor"] = "red;background:url(evil)"
        });

        Assert.DoesNotContain("background:url", html, StringComparison.OrdinalIgnoreCase);
    }

    public static TheoryData<double[]?, bool> SparklineEdgeCases => new()
    {
        { null, true },
        { [], true },
        { [double.NaN, double.PositiveInfinity, double.NegativeInfinity], true },
        { [42.0], false },
        { [0.0, 0.0, 0.0], false },
        { [-5.0, -5.0, -5.0], false },
        { [-25.0, 0.0, 10.0, -5.0, 30.0], false },
        { [1e12, 1.5e12, 2e12], false },
        { [-1e308, 1e308], false }
    };

    private static int CountOccurrences(string source, string value)
    {
        var count = 0;
        var idx = 0;
        while ((idx = source.IndexOf(value, idx, StringComparison.Ordinal)) >= 0)
        {
            count++;
            idx += value.Length;
        }

        return count;
    }

    private static void AssertNoDatastarAttributes(string html)
    {
        var decoded = RazorTestHarness.Decode(html);
        Assert.DoesNotContain("data-on:", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-bind", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-signals", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-text", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-class", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-show", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-effect", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-ignore-morph", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@get(", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@post(", decoded, StringComparison.OrdinalIgnoreCase);
    }
}
