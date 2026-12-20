using Microsoft.AspNetCore.Components;
using Noe.Web.Components.Models;
using Noe.Web.Components.Primitives;

namespace Noe.Web.Tests.Components;

public sealed class PrimitivesSnapshotTests
{
    private sealed record SampleRow(string Name, int Count, string Digest);

    [Fact]
    public async Task NoeIcon_RendersSpriteReferenceAndAccessibility()
    {
        var decorative = await RazorTestHarness.RenderAsync<NoeIcon>(new Dictionary<string, object?>
        {
            ["Name"] = "bot",
            ["Size"] = NoeSize.Sm
        });

        Assert.Contains("class=\"noe-icon noe-icon--sm\"", decorative, StringComparison.Ordinal);
        Assert.Contains("href=\"/icons/sprite.svg#icon-bot\"", decorative, StringComparison.Ordinal);
        Assert.Contains("aria-hidden=\"true\"", decorative, StringComparison.Ordinal);
        Assert.DoesNotContain("role=\"img\"", decorative, StringComparison.Ordinal);

        var labelled = await RazorTestHarness.RenderAsync<NoeIcon>(new Dictionary<string, object?>
        {
            ["Name"] = "shield",
            ["AriaLabel"] = "Verified evidence"
        });

        Assert.Contains("role=\"img\"", labelled, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Verified evidence\"", labelled, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeCard_RendersVariantsStructureAndSafeAccentStyle()
    {
        var html = await RazorTestHarness.RenderAsync<NoeCard>(new Dictionary<string, object?>
        {
            ["Id"] = "card-1",
            ["Title"] = "Worker Pool",
            ["Subtitle"] = "Active sandboxes",
            ["Elevated"] = true,
            ["Interactive"] = true,
            ["AccentHex"] = "#22d3ee",
            ["HeaderActions"] = RazorTestHarness.TextFragment("Actions"),
            ["ChildContent"] = RazorTestHarness.TextFragment("Body text"),
            ["Footer"] = RazorTestHarness.TextFragment("Footer text")
        });

        Assert.Contains("noe-card noe-card--elevated noe-card--interactive noe-card--accent", html, StringComparison.Ordinal);
        Assert.Contains("style=\"--noe-accent:#22d3ee;--noe-accent-contrast:#000000\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-labelledby=\"card-1-title\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"card-1-title\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-card__header", html, StringComparison.Ordinal);
        Assert.Contains("noe-card__body", html, StringComparison.Ordinal);
        Assert.Contains("noe-card__footer", html, StringComparison.Ordinal);

        var injected = await RazorTestHarness.RenderAsync<NoeCard>(new Dictionary<string, object?>
        {
            ["AccentHex"] = "red;background:url(x)"
        });
        Assert.DoesNotContain("background:url", injected, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task NoeBadge_RendersVariantIconOutlineAndMono()
    {
        var html = await RazorTestHarness.RenderAsync<NoeBadge>(new Dictionary<string, object?>
        {
            ["Variant"] = NoeBadgeVariant.Swarm,
            ["Icon"] = "zap",
            ["Outline"] = true,
            ["Mono"] = true,
            ["Text"] = "18 agents"
        });

        Assert.Contains("noe-badge noe-badge--swarm noe-badge--outline noe-badge--mono", html, StringComparison.Ordinal);
        Assert.Contains("#icon-zap", html, StringComparison.Ordinal);
        Assert.Contains("18 agents", html, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(NoeBadgeVariant.Working, "data-icon=\"loader-circle\"")]
    [InlineData(NoeBadgeVariant.Waiting, "data-icon=\"circle-alert\"")]
    [InlineData(NoeBadgeVariant.Failed, "data-icon=\"circle-x\"")]
    [InlineData(NoeBadgeVariant.Idle, "#icon-moon")]
    [InlineData(NoeBadgeVariant.NeedsYou, "data-icon=\"hand\"")]
    [InlineData(NoeBadgeVariant.Verified, "data-icon=\"shield-check\"")]
    public async Task NoeBadge_StatusVariantsCarryTheirStatusIcon(NoeBadgeVariant variant, string expectedIcon)
    {
        var html = await RazorTestHarness.RenderAsync<NoeBadge>(new Dictionary<string, object?>
        {
            ["Variant"] = variant,
            ["Text"] = "Status"
        });
        Assert.Contains(expectedIcon, html, StringComparison.Ordinal);

        // An explicit icon wins, and an empty icon opts out.
        var custom = await RazorTestHarness.RenderAsync<NoeBadge>(new Dictionary<string, object?>
        {
            ["Variant"] = variant,
            ["Icon"] = "zap",
            ["Text"] = "Status"
        });
        Assert.Contains("#icon-zap", custom, StringComparison.Ordinal);
        Assert.DoesNotContain(expectedIcon, custom, StringComparison.Ordinal);
        var none = await RazorTestHarness.RenderAsync<NoeBadge>(new Dictionary<string, object?>
        {
            ["Variant"] = variant,
            ["Icon"] = "",
            ["Text"] = "Status"
        });
        Assert.DoesNotContain("noe-icon", none, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData(NoeBotStatus.Working, false, "working", "Working")]
    [InlineData(NoeBotStatus.Waiting, false, "waiting", "Waiting")]
    [InlineData(NoeBotStatus.Failed, false, "failed", "Failed")]
    [InlineData(NoeBotStatus.Idle, false, "idle", "Idle")]
    [InlineData(NoeBotStatus.Idle, true, "needs-you", "Needs you")]
    public async Task NoeStatusDot_RendersDistinctStatusShapesAndLabels(
        NoeBotStatus status,
        bool needsYou,
        string expectedKey,
        string expectedLabel)
    {
        var html = await RazorTestHarness.RenderAsync<NoeStatusDot>(new Dictionary<string, object?>
        {
            ["Status"] = status,
            ["NeedsYou"] = needsYou,
            ["Cutout"] = true,
            ["Size"] = NoeSize.Sm
        });

        Assert.Contains($"noe-status-dot--{expectedKey}", html, StringComparison.Ordinal);
        Assert.Contains($"data-status=\"{expectedKey}\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-status-dot--sm", html, StringComparison.Ordinal);
        Assert.Contains("noe-status-dot--cutout", html, StringComparison.Ordinal);
        Assert.Contains("role=\"img\"", html, StringComparison.Ordinal);
        Assert.Contains($"aria-label=\"{expectedLabel}\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeDialog_RendersNativeDialogWithFormCloseAndAria()
    {
        var html = await RazorTestHarness.RenderAsync<NoeDialog>(new Dictionary<string, object?>
        {
            ["Id"] = "dlg-confirm",
            ["Title"] = "Transfer authority",
            ["Size"] = NoeSize.Lg,
            ["Open"] = true,
            ["ChildContent"] = RazorTestHarness.TextFragment("Confirm handover"),
            ["Footer"] = RazorTestHarness.TextFragment("Footer controls")
        });

        Assert.Contains("<dialog id=\"dlg-confirm\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-dialog noe-dialog--lg", html, StringComparison.Ordinal);
        Assert.Contains("aria-modal=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-labelledby=\"dlg-confirm-title\"", html, StringComparison.Ordinal);
        Assert.Contains("<form method=\"dialog\">", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Close dialog\"", html, StringComparison.Ordinal);
        Assert.Contains("open", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeDrawer_RendersPopoverApiWithPlacementAndCloseTarget()
    {
        var html = await RazorTestHarness.RenderAsync<NoeDrawer>(new Dictionary<string, object?>
        {
            ["Id"] = "pane-diff",
            ["Title"] = "Diff inspector",
            ["Placement"] = NoeDrawerPlacement.Bottom,
            ["PopoverMode"] = "manual",
            ["Open"] = true,
            ["ChildContent"] = RazorTestHarness.TextFragment("Diff body")
        });

        Assert.Contains("<aside id=\"pane-diff\"", html, StringComparison.Ordinal);
        Assert.Contains("popover=\"manual\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-drawer noe-drawer--bottom is-open", html, StringComparison.Ordinal);
        Assert.Contains("data-drawer=\"pane-diff\"", html, StringComparison.Ordinal);
        Assert.Contains("popovertarget=\"pane-diff\"", html, StringComparison.Ordinal);
        Assert.Contains("popovertargetaction=\"hide\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Close Diff inspector\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeToast_RendersPoliteAndAssertiveRolesWithBlazorActions()
    {
        var err = await RazorTestHarness.RenderAsync<NoeToast>(new Dictionary<string, object?>
        {
            ["Title"] = "Merge failed",
            ["Message"] = "Head changed upstream",
            ["Variant"] = NoeToastVariant.Error,
            ["ActionLabel"] = "Retry",
            ["ActionPostUrl"] = "/cmd/merge/retry",
            ["DismissActionUrl"] = "/cmd/toasts/1/dismiss"
        });

        Assert.Contains("noe-toast noe-toast--error", err, StringComparison.Ordinal);
        Assert.Contains("role=\"alert\"", err, StringComparison.Ordinal);
        Assert.Contains("aria-live=\"assertive\"", err, StringComparison.Ordinal);
        Assert.Contains("noe-toast__action", err, StringComparison.Ordinal);
        Assert.Contains("Retry", err, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Dismiss notification\"", err, StringComparison.Ordinal);
        AssertNoDatastarAttributes(err);

        var ok = await RazorTestHarness.RenderAsync<NoeToast>(new Dictionary<string, object?>
        {
            ["Title"] = "Verified",
            ["Variant"] = NoeToastVariant.Success
        });

        Assert.Contains("role=\"status\"", ok, StringComparison.Ordinal);
        Assert.Contains("aria-live=\"polite\"", ok, StringComparison.Ordinal);
        AssertNoDatastarAttributes(ok);
    }

    [Fact]
    public async Task NoeTabs_RendersAccessibleTablistLinksWithPureBlazorMarkup()
    {
        IReadOnlyList<NoeTabItem> items =
        [
            new("chat", "Chat", Href: "/p/noe", FragUrl: "/frag/p/noe", PanelId: "panel-chat", Icon: "bot", Active: true),
            new("prs", "PRs", Href: "/p/noe/prs", FragUrl: "/frag/p/noe/prs", PanelId: "panel-prs", Count: 3),
            new("logs", "Logs", Disabled: true)
        ];

        var html = await RazorTestHarness.RenderAsync<NoeTabs>(new Dictionary<string, object?>
        {
            ["Items"] = items,
            ["Pill"] = true,
            ["PanelId"] = "panel-chat",
            ["AriaLabel"] = "Project views",
            ["ChildContent"] = RazorTestHarness.TextFragment("Chat content")
        });

        Assert.Contains("noe-tabs noe-tabs--pill", html, StringComparison.Ordinal);
        Assert.Contains("role=\"tablist\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-selected=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-selected=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("tabindex=\"0\"", html, StringComparison.Ordinal);
        Assert.Contains("tabindex=\"-1\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"tabpanel\"", html, StringComparison.Ordinal);
        Assert.Contains("disabled", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeTable_RendersTypedColumnsAndEmptyState()
    {
        IReadOnlyList<NoeTableColumn<SampleRow>> cols =
        [
            new("Name", r => r.Name),
            new("Count", r => r.Count, IsNumeric: true),
            new("Digest", r => r.Digest, IsMono: true, Template: r => (RenderFragment)(b => b.AddContent(0, $"sha:{r.Digest}")))
        ];

        IReadOnlyList<SampleRow> rows =
        [
            new("alpha", 12, "abcd1234"),
            new("beta", 3, "ef567890")
        ];

        var populated = await RazorTestHarness.RenderAsync<NoeTable<SampleRow>>(new Dictionary<string, object?>
        {
            ["Items"] = rows,
            ["Columns"] = cols,
            ["Caption"] = "Sandboxes",
            ["Compact"] = true,
            ["StickyHeader"] = true
        });

        Assert.Contains("noe-table-wrap", populated, StringComparison.Ordinal);
        Assert.Contains("noe-table noe-table--compact noe-table--sticky", populated, StringComparison.Ordinal);
        Assert.Contains("<caption class=\"noe-sr-only\">Sandboxes</caption>", populated, StringComparison.Ordinal);
        Assert.Contains("<th scope=\"col\" class=\"is-num\">Count</th>", populated, StringComparison.Ordinal);
        Assert.Contains("<td class=\"is-mono\">sha:abcd1234</td>", populated, StringComparison.Ordinal);

        var empty = await RazorTestHarness.RenderAsync<NoeTable<SampleRow>>(new Dictionary<string, object?>
        {
            ["Items"] = Array.Empty<SampleRow>(),
            ["Columns"] = cols,
            ["EmptyTitle"] = "Nothing queued"
        });

        Assert.Contains("colspan=\"3\"", empty, StringComparison.Ordinal);
        Assert.Contains("Nothing queued", empty, StringComparison.Ordinal);
        Assert.Contains("noe-empty", empty, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeKbd_RendersSingleAndGroupedShortcuts()
    {
        var single = await RazorTestHarness.RenderAsync<NoeKbd>(new Dictionary<string, object?>
        {
            ["Key"] = "Esc",
            ["AriaLabel"] = "Escape"
        });
        Assert.Contains("<kbd class=\"noe-kbd\" aria-label=\"Escape\">Esc</kbd>", single, StringComparison.Ordinal);

        var group = await RazorTestHarness.RenderAsync<NoeKbd>(new Dictionary<string, object?>
        {
            ["Keys"] = new[] { "Ctrl", "K" }
        });
        Assert.Contains("noe-kbd-group", group, StringComparison.Ordinal);
        Assert.Contains("<kbd class=\"noe-kbd\">Ctrl</kbd>", group, StringComparison.Ordinal);
        Assert.Contains("<kbd class=\"noe-kbd\">K</kbd>", group, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeEmptyState_RendersIconCopyAndActionButton()
    {
        var html = await RazorTestHarness.RenderAsync<NoeEmptyState>(new Dictionary<string, object?>
        {
            ["Title"] = "No threads yet",
            ["Body"] = "Start a task with the Project Bot.",
            ["Icon"] = "bot",
            ["ActionLabel"] = "New thread",
            ["ActionPostUrl"] = "/cmd/threads/new"
        });

        Assert.Contains("noe-empty", html, StringComparison.Ordinal);
        Assert.Contains("role=\"status\"", html, StringComparison.Ordinal);
        Assert.Contains("#icon-bot", html, StringComparison.Ordinal);
        Assert.Contains("<button type=\"button\" class=\"noe-btn noe-btn--secondary\">New thread</button>", html, StringComparison.Ordinal);
        AssertNoDatastarAttributes(html);
    }

    [Fact]
    public async Task NoeAvatar_RendersInitialsBotPresenceAndBlocksUnsafeImageUrl()
    {
        var person = await RazorTestHarness.RenderAsync<NoeAvatar>(new Dictionary<string, object?>
        {
            ["Label"] = "Mario Gabriell",
            ["Presence"] = NoePresenceState.Online,
            ["Size"] = NoeSize.Lg
        });

        Assert.Contains("noe-avatar noe-avatar--lg noe-avatar--online", person, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Mario Gabriell (online)\"", person, StringComparison.Ordinal);
        Assert.Contains(">MG", person, StringComparison.Ordinal);

        var unsafeImg = await RazorTestHarness.RenderAsync<NoeAvatar>(new Dictionary<string, object?>
        {
            ["Label"] = "Bot",
            ["IsBot"] = true,
            ["ImageUrl"] = "javascript:alert(1)"
        });

        Assert.DoesNotContain("<img", unsafeImg, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("noe-avatar--bot", unsafeImg, StringComparison.Ordinal);
        Assert.Contains("#icon-bot", unsafeImg, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeAvatarStack_RendersOverflowBadgeAndCount()
    {
        IReadOnlyList<NoeAvatarItem> viewers =
        [
            new("Alice"),
            new("Bob"),
            new("Carol"),
            new("Dave")
        ];

        var html = await RazorTestHarness.RenderAsync<NoeAvatarStack>(new Dictionary<string, object?>
        {
            ["Items"] = viewers,
            ["MaxVisible"] = 2
        });

        var decoded = RazorTestHarness.Decode(html);
        Assert.Contains("noe-avatar-stack", html, StringComparison.Ordinal);
        Assert.Contains("role=\"group\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"4 people\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-avatar-stack__overflow", html, StringComparison.Ordinal);
        Assert.Contains("+2", decoded, StringComparison.Ordinal);
        Assert.Contains("title=\"Carol, Dave\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeTooltip_RendersFallbackAndCssAnchorMode()
    {
        var fallback = await RazorTestHarness.RenderAsync<NoeTooltip>(new Dictionary<string, object?>
        {
            ["Id"] = "tip1",
            ["Text"] = "Toggle sidebar",
            ["Focusable"] = true,
            ["ChildContent"] = RazorTestHarness.TextFragment("Button")
        });

        Assert.Contains("data-tooltip=\"Toggle sidebar\"", fallback, StringComparison.Ordinal);
        Assert.Contains("aria-describedby=\"tip1-tip\"", fallback, StringComparison.Ordinal);
        Assert.Contains("role=\"tooltip\"", fallback, StringComparison.Ordinal);

        var anchored = await RazorTestHarness.RenderAsync<NoeTooltip>(new Dictionary<string, object?>
        {
            ["Id"] = "tip2",
            ["AnchorName"] = "rail-btn",
            ["Anchored"] = true,
            ["Text"] = "Projects",
            ["ChildContent"] = RazorTestHarness.TextFragment("Icon")
        });

        Assert.Contains("anchor-name:--rail-btn;", anchored, StringComparison.Ordinal);
        Assert.Contains("position-anchor:--rail-btn;", anchored, StringComparison.Ordinal);
        Assert.Contains("data-anchored", anchored, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-tooltip\"", anchored, StringComparison.Ordinal);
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
