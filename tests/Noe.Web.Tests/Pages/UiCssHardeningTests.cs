using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Domain;
using Noe.Web.Components.Models;
using Noe.Web.Components.Primitives;
using Noe.Web.Pages.Chat;
using Noe.Web.Pages.Host;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed class UiCssHardeningTests
{
    private static readonly ViewerContext MarioViewer = new(
        SeededIds.UserMario,
        "Mario Karaziaki",
        "mario",
        SeededIds.Workspace,
        WorkspaceRole.Owner);

    [Fact]
    public async Task NoeNeedsYouCard_DefaultIdsUnchanged_AndDomIdPrefixAppliesToAllIdsAndLabels()
    {
        var decisionModel = new NoeNeedsYouModel(
            "dec-1",
            NoeNeedsYouKind.Decision,
            NoeNeedsYouState.Open,
            "Choose transport",
            "Pick SSE or WebSocket",
            AnswerActionUrl: "/cmd/needs-you/dec-1/answer");

        var defaultDecisionHtml = await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            [nameof(NoeNeedsYouCard.Model)] = decisionModel
        });
        Assert.Contains("id=\"ny-dec-1\"", defaultDecisionHtml, StringComparison.Ordinal);
        Assert.Contains("for=\"answer-dec-1\"", defaultDecisionHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"answer-dec-1\"", defaultDecisionHtml, StringComparison.Ordinal);

        var prefixedDecisionHtml = await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            [nameof(NoeNeedsYouCard.Model)] = decisionModel,
            [nameof(NoeNeedsYouCard.DomIdPrefix)] = "drawer-"
        });
        Assert.Contains("id=\"drawer-ny-dec-1\"", prefixedDecisionHtml, StringComparison.Ordinal);
        Assert.Contains("for=\"drawer-answer-dec-1\"", prefixedDecisionHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"drawer-answer-dec-1\"", prefixedDecisionHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"ny-dec-1\"", prefixedDecisionHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"answer-dec-1\"", prefixedDecisionHtml, StringComparison.Ordinal);

        var secretModel = new NoeNeedsYouModel(
            "sec-1",
            NoeNeedsYouKind.SecretRequest,
            NoeNeedsYouState.Open,
            "API key",
            "Provide key",
            AnswerActionUrl: "/cmd/secrets/request-fulfill?requestId=sec-1");

        var prefixedSecretHtml = await RazorTestHarness.RenderAsync<NoeNeedsYouCard>(new Dictionary<string, object?>
        {
            [nameof(NoeNeedsYouCard.Model)] = secretModel,
            [nameof(NoeNeedsYouCard.DomIdPrefix)] = "drawer-"
        });
        Assert.Contains("id=\"drawer-ny-sec-1\"", prefixedSecretHtml, StringComparison.Ordinal);
        Assert.Contains("for=\"drawer-secret-sec-1\"", prefixedSecretHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"drawer-secret-sec-1\"", prefixedSecretHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"secret-sec-1\"", prefixedSecretHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NeedsYouDrawerFragment_PrefixesCardIdsWithDrawerPrefix()
    {
        var reader = new SeededNoeProjectionReader();
        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        var metas = shell.Sidebar.NeedsYou
            .Select(n => reader.GetNeedsYouMeta(n.RequestId))
            .Where(static m => m is not null)
            .ToDictionary(static m => m!.RequestId, static m => m!);
        var accents = shell.Sidebar.Projects.ToDictionary(static p => p.Slug, static p => p.AccentColor);

        var html = await RazorTestHarness.RenderAsync<NeedsYouDrawerFragment>(new Dictionary<string, object?>
        {
            [nameof(NeedsYouDrawerFragment.Items)] = shell.Sidebar.NeedsYou,
            [nameof(NeedsYouDrawerFragment.MetaByRequest)] = metas,
            [nameof(NeedsYouDrawerFragment.AccentByProjectSlug)] = accents,
            [nameof(NeedsYouDrawerFragment.Filter)] = "all",
            [nameof(NeedsYouDrawerFragment.Viewer)] = MarioViewer,
            [nameof(NeedsYouDrawerFragment.Open)] = true
        });

        Assert.Contains("id=\"drawer-ny-", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"ny-", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"answer-", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"secret-", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SharedSnapshotPage_InlinesHiddenSpriteWithoutXmlDeclOrInlineStyle_AndUsesInlineIconRefs()
    {
        var reader = new SeededNoeProjectionReader();
        var snapshot = await reader.GetShareSnapshotAsync(SeededIds.DemoShareSnapshot);
        Assert.NotNull(snapshot);

        var html = await RazorTestHarness.RenderAsync<SharedSnapshotPage>(new Dictionary<string, object?>
        {
            [nameof(SharedSnapshotPage.Snapshot)] = snapshot,
            [nameof(SharedSnapshotPage.ProjectSlug)] = "noe",
            [nameof(SharedSnapshotPage.AccentHex)] = SeededNoeProjectionReader.NoeAccentViolet
        });

        Assert.DoesNotContain("<?xml", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("style=\"display:none\"", html, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("<svg xmlns=\"http://www.w3.org/2000/svg\" class=\"noe-sr-only\" aria-hidden=\"true\" focusable=\"false\" width=\"0\" height=\"0\">", html, StringComparison.Ordinal);
        Assert.Contains("<symbol id=\"icon-eye\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"#icon-eye\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("href=\"/icons/sprite.svg#", html, StringComparison.Ordinal);

        var standaloneIconHtml = await RazorTestHarness.RenderAsync<NoeIcon>(new Dictionary<string, object?>
        {
            [nameof(NoeIcon.Name)] = "eye"
        });
        Assert.Contains("href=\"/icons/sprite.svg#icon-eye\"", standaloneIconHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeMessageRow_IdPrefixAndTailBlockIdPreventCollisionsWhileStreaming()
    {
        var bodyOnlyStreaming = new NoeMessageModel(
            "m1",
            "blk-1",
            NoeMessageKind.Bot,
            "Noe",
            BodyText: "Initial text",
            Markdown: null,
            IsStreaming: true,
            TailText: "more...");

        var defaultHtml = await RazorTestHarness.RenderAsync<NoeMessageRow>(new Dictionary<string, object?>
        {
            [nameof(NoeMessageRow.Model)] = bodyOnlyStreaming
        });
        Assert.Contains("id=\"msg-m1\"", defaultHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"blk-1\"", defaultHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"blk-1-tail\"", defaultHtml, StringComparison.Ordinal);

        var paneHtml = await RazorTestHarness.RenderAsync<NoeMessageRow>(new Dictionary<string, object?>
        {
            [nameof(NoeMessageRow.Model)] = bodyOnlyStreaming,
            [nameof(NoeMessageRow.IdPrefix)] = "pane-"
        });
        Assert.Contains("id=\"pane-msg-m1\"", paneHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"pane-blk-1\"", paneHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"pane-blk-1-tail\"", paneHtml, StringComparison.Ordinal);
        Assert.DoesNotContain(" id=\"msg-m1\"", paneHtml, StringComparison.Ordinal);
        Assert.DoesNotContain(" id=\"blk-1\"", paneHtml, StringComparison.Ordinal);
        Assert.Contains("data-block-id=\"blk-1\"", paneHtml, StringComparison.Ordinal);

        var markdownStreaming = bodyOnlyStreaming with { BodyText = null, Markdown = "**Hello**" };
        var paneMarkdownHtml = await RazorTestHarness.RenderAsync<NoeMessageRow>(new Dictionary<string, object?>
        {
            [nameof(NoeMessageRow.Model)] = markdownStreaming,
            [nameof(NoeMessageRow.IdPrefix)] = "pane-"
        });
        Assert.Contains("id=\"pane-blk-1\"", paneMarkdownHtml, StringComparison.Ordinal);
        Assert.Contains("id=\"pane-blk-1-tail\"", paneMarkdownHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeSidebar_UnsanitizableAddProjectHrefFallsBackToOnboarding()
    {
        var model = new NoeSidebarModel(
            "Noe",
            [],
            AddProjectHref: "javascript:alert(1)");

        var html = await RazorTestHarness.RenderAsync<NoeSidebar>(new Dictionary<string, object?>
        {
            [nameof(NoeSidebar.Model)] = model
        });

        Assert.Contains("href=\"/onboarding\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("/projects/new", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PageArtifactCard_PageRoutesToEscapedLibraryPaneUrl()
    {
        var page = new SeededLibraryPage(
            "pg-sse-spec",
            "SSE Spec",
            "Mario",
            DateTimeOffset.UtcNow,
            "Streaming protocol notes");

        var html = await RazorTestHarness.RenderAsync<PageArtifactCard>(new Dictionary<string, object?>
        {
            [nameof(PageArtifactCard.ProjectSlug)] = "my project",
            [nameof(PageArtifactCard.Page)] = page
        });
        var decoded = RazorTestHarness.Decode(html);

        Assert.Contains("@get('/frag/p/my%20project/pane/library?page=pg-sse-spec')", decoded, StringComparison.Ordinal);
        Assert.DoesNotContain("/pane/drive?page=", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task PageArtifactCard_DocumentRoutesToEscapedDrivePaneUrl()
    {
        var doc = new SeededDriveDocument(
            "docs/spec.md",
            "Spec Doc",
            1,
            Sha256Digest.Compute("spec"),
            "Mario",
            HasConflictCopy: false,
            DateTimeOffset.UtcNow,
            "Preview text");

        var html = await RazorTestHarness.RenderAsync<PageArtifactCard>(new Dictionary<string, object?>
        {
            [nameof(PageArtifactCard.ProjectSlug)] = "my project",
            [nameof(PageArtifactCard.Document)] = doc
        });
        var decoded = RazorTestHarness.Decode(html);

        Assert.Contains("@get('/frag/p/my%20project/pane/drive?path=docs%2Fspec.md')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ThreadView_RemovesDuplicateHeaderExtraTakeoverButtonWhileKeepingStatusBadge()
    {
        var reader = new SeededNoeProjectionReader();
        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled);
        Assert.NotNull(chat);

        var html = await RazorTestHarness.RenderAsync<ThreadView>(new Dictionary<string, object?>
        {
            [nameof(ThreadView.Chat)] = chat,
            [nameof(ThreadView.ProjectName)] = "Noe",
            [nameof(ThreadView.ParentBotName)] = "Noe",
            [nameof(ThreadView.SpecialistRole)] = NoeSpecialistRole.Qa,
            [nameof(ThreadView.ModelLabel)] = "Meta Muse Ember 1.1",
            [nameof(ThreadView.ViewerHasTakenOver)] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        Assert.Contains("Human takeover active", decoded, StringComparison.Ordinal);
        Assert.DoesNotContain("Hand back to bot", decoded, StringComparison.Ordinal);
        Assert.DoesNotContain("Take over thread", decoded, StringComparison.Ordinal);
        var handbackOccurrences = decoded.Split("/handback')", StringSplitOptions.None).Length - 1;
        Assert.Equal(1, handbackOccurrences);
    }
}
