using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Components.Models;
using Noe.Web.Pages.Chat;
using Noe.Web.Projections;
using Noe.Web.Tests.Components;

namespace Noe.Web.Tests.Pages;

public sealed partial class ChatPagesTests
{
    private static readonly ViewerContext MarioViewer = new(
        SeededIds.UserMario,
        "Mario Karaziaki",
        "mario",
        SeededIds.Workspace,
        WorkspaceRole.Owner);

    private static readonly ViewerContext KaiViewer = new(
        SeededIds.UserKai,
        "@ops",
        "kai",
        SeededIds.Workspace,
        WorkspaceRole.Collaborator);

    [Fact]
    public async Task HomeCreationForms_UseProjectSlugsAndRespectViewerAccess()
    {
        var reader = new SeededNoeProjectionReader();
        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        var parameters = new Dictionary<string, object?>
        {
            ["Shell"] = shell with { Sidebar = shell.Sidebar with { Projects = [], NeedsYou = [] } },
            ["Viewer"] = MarioViewer
        };
        var empty = await RazorTestHarness.RenderAsync<HomeView>(parameters);
        Assert.Contains("method=\"post\" action=\"/cmd/projects\"", empty, StringComparison.Ordinal);
        Assert.Contains("name=\"repoPath\"", empty, StringComparison.Ordinal);
        Assert.Contains("Create project", empty, StringComparison.Ordinal);
        Assert.DoesNotContain("/threads\"", empty, StringComparison.Ordinal);
        parameters["Shell"] = shell;
        var populated = await RazorTestHarness.RenderAsync<HomeView>(parameters);
        Assert.Contains("method=\"post\" action=\"/cmd/projects/noe/threads\"", populated, StringComparison.Ordinal);
        parameters["Viewer"] = MarioViewer with { Role = WorkspaceRole.Viewer };
        Assert.DoesNotContain("data-create-form", await RazorTestHarness.RenderAsync<HomeView>(parameters), StringComparison.Ordinal);
    }

    [Fact]
    public async Task SidebarFragment_RendersRailListNavLinksNeedsYouAndFooterControls()
    {
        var reader = new SeededNoeProjectionReader();
        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        var threads = reader.GetThreadNavItems();

        var html = await RazorTestHarness.RenderAsync<SidebarFragment>(new Dictionary<string, object?>
        {
            ["Shell"] = shell,
            ["ActivePath"] = "/sandboxes",
            ["ActiveProjectSlug"] = "noe",
            ["ActiveThreadId"] = SeededIds.ThreadNoeBot.Value,
            ["Threads"] = threads,
            ["Viewer"] = MarioViewer
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        Assert.Contains("method=\"post\" action=\"/auth/logout\"", html, StringComparison.Ordinal);
        Assert.Contains("data-project-rail", html, StringComparison.Ordinal);
        Assert.Contains("noe-list", html, StringComparison.Ordinal);
        Assert.Contains("karaziaki-lab", decoded, StringComparison.Ordinal);
        Assert.Contains("popovertarget=\"needs-you-drawer\"", html, StringComparison.Ordinal);
        Assert.Contains("data-on:click=\"@get('/frag/needs-you')\"", decoded, StringComparison.Ordinal);
        Assert.Contains("href=\"/sandboxes\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/events\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/analytics\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/settings\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/onboarding\"", html, StringComparison.Ordinal);
        Assert.Contains("data-connection-status=\"live\"", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-theme-toggle", html, StringComparison.Ordinal);
        Assert.Contains("⌘K", decoded, StringComparison.Ordinal);
        Assert.Contains("aria-current=\"page\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NeedsYouDrawerFragment_RendersGroupsFiltersActionsAndEmptyState()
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
            ["Items"] = shell.Sidebar.NeedsYou,
            ["MetaByRequest"] = metas,
            ["AccentByProjectSlug"] = accents,
            ["Filter"] = "all",
            ["Viewer"] = MarioViewer,
            ["Open"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        Assert.Contains("id=\"needs-you-drawer\"", html, StringComparison.Ordinal);
        Assert.Contains("All", decoded, StringComparison.Ordinal);
        Assert.Contains("Unclaimed", decoded, StringComparison.Ordinal);
        Assert.Contains("Mine", decoded, StringComparison.Ordinal);
        Assert.Contains("Resolved", decoded, StringComparison.Ordinal);
        Assert.Contains("Urgent", decoded, StringComparison.Ordinal);
        Assert.Contains("terrascale-core", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/needs-you/req-noe-auth-freeze/claim')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/needs-you/req-noe-protected-path/release')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/needs-you/req-noe-protected-path/approve')", decoded, StringComparison.Ordinal);

        var emptyHtml = await RazorTestHarness.RenderAsync<NeedsYouDrawerFragment>(new Dictionary<string, object?>
        {
            ["Items"] = shell.Sidebar.NeedsYou,
            ["Filter"] = "resolved",
            ["Viewer"] = MarioViewer
        });
        Assert.Contains("noe-empty", emptyHtml, StringComparison.Ordinal);
        Assert.Contains("No resolved items yet", emptyHtml, StringComparison.Ordinal);
    }

    [Fact]
    public async Task HomeView_RendersGreetingTriageStripSwarmPulseAndProjectBotsGrid()
    {
        var reader = new SeededNoeProjectionReader();
        var shell = await reader.GetShellAsync(SeededIds.Workspace);
        var noeChat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        Assert.NotNull(noeChat);

        var html = await RazorTestHarness.RenderAsync<HomeView>(new Dictionary<string, object?>
        {
            ["Shell"] = shell,
            ["Viewer"] = MarioViewer,
            ["ActiveSwarms"] = noeChat.Swarms,
            ["CrewCountByProject"] = new Dictionary<ProjectId, int> { [SeededIds.ProjectNoe] = noeChat.Crew.Count },
            ["StackLabelByProject"] = new Dictionary<ProjectId, string> { [SeededIds.ProjectNoe] = "2/3" },
            ["CostUsdByProject"] = new Dictionary<ProjectId, decimal> { [SeededIds.ProjectNoe] = 0.041m },
            ["TokensByProject"] = new Dictionary<ProjectId, long> { [SeededIds.ProjectNoe] = 183_402 }
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        Assert.Contains("Workspace overview", decoded, StringComparison.Ordinal);
        Assert.Contains("Needs you triage strip", html, StringComparison.Ordinal);
        Assert.Contains("Flash swarm", decoded, StringComparison.Ordinal);
        Assert.Contains("$_swarm", decoded, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe\"", html, StringComparison.Ordinal);
        Assert.Contains("--noe-accent:var(--noe-accent-blue, #3d9cff)", html, StringComparison.Ordinal);
        Assert.Contains("2/3", decoded, StringComparison.Ordinal);
        Assert.Contains("$0.041", decoded, StringComparison.Ordinal);
        Assert.Contains("href=\"/sandboxes\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/events\"", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/sandboxes?tab=recoverability#recoverability\"", html, StringComparison.Ordinal);
        Assert.Contains("data-frag=\"/frag/sandboxes?tab=recoverability\"", html, StringComparison.Ordinal);
        Assert.Contains("data-scroll-target=\"recoverability\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectChatView_RendersHeroScreenWithCrewAsideCardsStreamAndComposer()
    {
        var reader = new SeededNoeProjectionReader();
        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        Assert.NotNull(chat);
        var enrichment = reader.GetChatEnrichment(SeededIds.ThreadNoeBot);
        Assert.NotNull(enrichment);
        var presence = await reader.GetPresenceAsync(SeededIds.Workspace, SeededIds.ProjectNoe);
        var sidePane = reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);

        var html = await RazorTestHarness.RenderAsync<ProjectChatView>(new Dictionary<string, object?>
        {
            ["Chat"] = chat,
            ["Enrichment"] = enrichment,
            ["WorkspaceSlug"] = "karaziaki-lab",
            ["ProjectName"] = "Noe",
            ["RepoName"] = "MarioGK/Noe",
            ["Presence"] = presence,
            ["DriveDocs"] = sidePane.DriveDocs,
            ["LibraryPages"] = sidePane.LibraryPages,
            ["Viewer"] = MarioViewer,
            ["OpenNeedsYouCount"] = 2,
            ["SandboxSleeping"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        Assert.Contains("--noe-accent:var(--noe-accent-blue, #3d9cff)", html, StringComparison.Ordinal);
        Assert.Contains("MarioGK/Noe", decoded, StringComparison.Ordinal);
        Assert.Contains("2/3", decoded, StringComparison.Ordinal);
        Assert.Contains("noe-presence", html, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/thread?threadId=thr-crew-coding')", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/inspect?threadId=thr-noe-bot')", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/diffs?threadId=thr-noe-bot')", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/drive?threadId=thr-noe-bot')", decoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/terminal?threadId=thr-noe-bot')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/share/create?threadId=thr-noe-bot&project=noe')", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-bot/settle')", decoded, StringComparison.Ordinal);
        Assert.Contains("Wake sandbox", decoded, StringComparison.Ordinal);
        Assert.Contains("/cmd/sandboxes/sbx-us-01/wake", decoded, StringComparison.Ordinal);
        Assert.Contains("<noe-stream-scroll", html, StringComparison.Ordinal);
        Assert.Contains("data-ignore-morph", html, StringComparison.Ordinal);
        Assert.Contains("id=\"messages\"", html, StringComparison.Ordinal);
        Assert.Contains("data-role=\"user\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-msg--aside", html, StringComparison.Ordinal);
        Assert.Contains("runAs merge-executor", decoded, StringComparison.Ordinal);
        Assert.Contains("noe-md", html, StringComparison.Ordinal);
        Assert.Contains("id=\"blk-thr-noe-bot-tail\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-stream-tail", html, StringComparison.Ordinal);
        Assert.Contains("white-space: pre-wrap", html, StringComparison.Ordinal);

        // A waking sandbox exposes progress without another wake command.
        var customWakeEnrichment = enrichment with
        {
            Wake = new SeededWakeMeta("Display Sandbox Name", "ExecutionReady", MedianWakeSeconds: 4, ElapsedSeconds: 1, IsWaking: true, SandboxId: new SandboxId("sbx-real-id"))
        };
        var wakeHtml = RazorTestHarness.Decode(await RazorTestHarness.RenderAsync<ProjectChatView>(new Dictionary<string, object?>
        {
            ["Chat"] = chat,
            ["Enrichment"] = customWakeEnrichment,
            ["WorkspaceSlug"] = "karaziaki-lab",
            ["ProjectName"] = "Noe",
            ["RepoName"] = "MarioGK/Noe",
            ["Viewer"] = MarioViewer,
            ["SandboxSleeping"] = true
        }));
        Assert.Contains("noe-wake-banner__progress", wakeHtml, StringComparison.Ordinal);
        Assert.Contains("~3s", wakeHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/cmd/sandboxes/sbx-real-id/wake", wakeHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("Display%20Sandbox%20Name/wake", wakeHtml, StringComparison.Ordinal);

        // Verify canonical command palette routes and dynamic theme toggle target.
        var paletteOled = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "Actions");
        Assert.Contains(paletteOled, p => p.Id == "act-toggle-theme" && p.CommandEndpoint == "/cmd/settings/theme?theme=light");
        Assert.Contains(paletteOled, p => p.Id == "act-share-thread" && p.CommandEndpoint == "/cmd/share/create");
        reader.SetDefaultTheme("light");
        var paletteLight = await reader.SearchCommandPaletteAsync(SeededIds.Workspace, "Actions");
        Assert.Contains(paletteLight, p => p.Id == "act-toggle-theme" && p.CommandEndpoint == "/cmd/settings/theme?theme=oled");
        Assert.Contains("noe-typing", html, StringComparison.Ordinal);
        Assert.Contains("@reviewer is typing", decoded, StringComparison.Ordinal);
        Assert.Contains("<noe-composer", html, StringComparison.Ordinal);
        Assert.Contains("thread-id=\"thr-noe-bot\"", html, StringComparison.Ordinal);
        Assert.Contains("workspace-id=\"karaziaki-lab\"", html, StringComparison.Ordinal);
        Assert.Contains("data-section=\"facts\"", html, StringComparison.Ordinal);
        Assert.Contains("data-section=\"claims\"", html, StringComparison.Ordinal);
        Assert.Contains("data-preserve-attr=\"open\"", html, StringComparison.Ordinal);
        Assert.Contains("Open page", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ThreadView_RendersBackBreadcrumbAndTakeoverToggle()
    {
        var reader = new SeededNoeProjectionReader();
        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeSettled);
        Assert.NotNull(chat);

        var html = await RazorTestHarness.RenderAsync<ThreadView>(new Dictionary<string, object?>
        {
            ["Chat"] = chat,
            ["ProjectName"] = "Noe",
            ["ParentBotName"] = "Noe",
            ["SpecialistRole"] = NoeSpecialistRole.Qa,
            ["ModelLabel"] = "Meta Muse Ember 1.1",
            ["ViewerHasTakenOver"] = true
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        Assert.Contains("Back to Noe", decoded, StringComparison.Ordinal);
        Assert.Contains("Hand back", decoded, StringComparison.Ordinal);
        Assert.Contains("Human takeover active", decoded, StringComparison.Ordinal);
        Assert.Contains("@post('/cmd/threads/thr-noe-settled-01/handback')", decoded, StringComparison.Ordinal);
        Assert.DoesNotContain("@post('/cmd/threads/thr-noe-settled-01/takeover')", decoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task RichCards_RenderSwarmPowNeedsYouSecretAndPageArtifacts()
    {
        var reader = new SeededNoeProjectionReader();
        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        Assert.NotNull(chat);
        var enrichment = reader.GetChatEnrichment(SeededIds.ThreadNoeBot)!;
        var sidePane = reader.GetSidePaneDetail(SeededIds.ThreadNoeBot);

        var swarmHtml = await RazorTestHarness.RenderAsync<SwarmSummaryCard>(new Dictionary<string, object?>
        {
            ["Swarm"] = chat.Swarms[0],
            ["Detail"] = enrichment.SwarmDetails[chat.Swarms[0].SwarmId],
            ["ProjectSlug"] = "noe"
        });
        AssertCleanStaticSsr(swarmHtml, RazorTestHarness.Decode(swarmHtml));
        Assert.Contains("data-preserve-attr=\"open\"", swarmHtml, StringComparison.Ordinal);
        Assert.Contains("$_swarm", RazorTestHarness.Decode(swarmHtml), StringComparison.Ordinal);
        Assert.Contains("TopicConnectionManager", swarmHtml, StringComparison.Ordinal);

        var powWithProtected = chat.LatestPow! with { ProtectedPathsTouched = true };
        var powHtml = await RazorTestHarness.RenderAsync<PowSummaryCard>(new Dictionary<string, object?>
        {
            ["Pow"] = powWithProtected,
            ["Detail"] = enrichment.PowDetail,
            ["ProjectSlug"] = "noe",
            ["AccentHex"] = SeededNoeProjectionReader.NoeAccentBlue
        });
        var powDecoded = RazorTestHarness.Decode(powHtml);
        AssertCleanStaticSsr(powHtml, powDecoded);
        Assert.Contains("data-section=\"facts\"", powHtml, StringComparison.Ordinal);
        Assert.Contains("data-section=\"claims\"", powHtml, StringComparison.Ordinal);
        Assert.Contains("exit 0", powDecoded, StringComparison.Ordinal);
        Assert.Contains("Protected path", powDecoded, StringComparison.Ordinal);
        Assert.Contains("Open diff", powDecoded, StringComparison.Ordinal);
        Assert.Contains("@get('/frag/p/noe/pane/diffs?round=pow-noe-142-r3')", powDecoded, StringComparison.Ordinal);

        var secretRequest = new NeedsYouSummary(
            new RequestId("req-secret-api"),
            SeededIds.ProjectNoe,
            "noe",
            SeededIds.ThreadNoeBot,
            NeedsYouKind.Secret,
            NeedsYouState.Open,
            "Provide webhook signing token",
            "Used to validate incoming webhook HMAC signatures.",
            Urgent: true,
            ClaimedByUserId: null,
            DateTimeOffset.UtcNow);
        var secretHtml = await RazorTestHarness.RenderAsync<NeedsYouInlineCard>(new Dictionary<string, object?>
        {
            ["Item"] = secretRequest,
            ["Viewer"] = MarioViewer
        });
        var secretDecoded = RazorTestHarness.Decode(secretHtml);
        AssertCleanStaticSsr(secretHtml, secretDecoded);
        AssertNoForbiddenSecretPrefixes(secretDecoded);
        Assert.Contains("type=\"password\"", secretHtml, StringComparison.Ordinal);
        Assert.Contains("/cmd/secrets/request-fulfill?requestId=req-secret-api", secretDecoded, StringComparison.Ordinal);

        var claimedByElena = enrichment.NeedsYouItems.First(n => n.RequestId == SeededIds.NeedsYouClaimedElena);
        var collabHtml = await RazorTestHarness.RenderAsync<NeedsYouInlineCard>(new Dictionary<string, object?>
        {
            ["Item"] = claimedByElena,
            ["Meta"] = reader.GetNeedsYouMeta(SeededIds.NeedsYouClaimedElena),
            ["Viewer"] = KaiViewer
        });
        var collabDecoded = RazorTestHarness.Decode(collabHtml);
        Assert.Contains("data-claimed-by=\"other\"", collabHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("/release')", collabDecoded, StringComparison.Ordinal);

        var docHtml = await RazorTestHarness.RenderAsync<PageArtifactCard>(new Dictionary<string, object?>
        {
            ["Document"] = sidePane.DriveDocs[0],
            ["ProjectSlug"] = "noe"
        });
        var docDecoded = RazorTestHarness.Decode(docHtml);
        AssertCleanStaticSsr(docHtml, docDecoded);
        Assert.Contains("@get('/frag/p/noe/pane/drive?path=BOT.md')", docDecoded, StringComparison.Ordinal);

        var pageHtml = await RazorTestHarness.RenderAsync<PageArtifactCard>(new Dictionary<string, object?>
        {
            ["Page"] = sidePane.LibraryPages[0],
            ["ProjectSlug"] = "noe"
        });
        var pageDecoded = RazorTestHarness.Decode(pageHtml);
        AssertCleanStaticSsr(pageHtml, pageDecoded);
        Assert.Contains("@get('/frag/p/noe/pane/library?page=pg-sse-spec')", pageDecoded, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SharedSnapshotView_ExcludesAsideComposerAndAllMutationActions()
    {
        var reader = new SeededNoeProjectionReader();
        var baseSnapshot = await reader.GetShareSnapshotAsync(SeededIds.DemoShareSnapshot);
        Assert.NotNull(baseSnapshot);
        var chat = await reader.GetChatPageAsync(SeededIds.ProjectNoe, SeededIds.ThreadNoeBot);
        Assert.NotNull(chat);
        var enrichment = reader.GetChatEnrichment(SeededIds.ThreadNoeBot)!;

        // Intentionally inject an aside block to verify defense-in-depth exclusion.
        var asideSecretText = "INTERNAL-ASIDE-MARKER-DO-NOT-LEAK";
        var injectedAside = new MessageBlockProjection(
            "blk-aside-leak",
            999,
            "user",
            "@reviewer",
            asideSecretText,
            null,
            IsStreaming: false,
            IsAside: true,
            IsImmutable: true,
            DateTimeOffset.UtcNow,
            Revision: 99);
        var snapshotWithAside = baseSnapshot with { Blocks = [.. baseSnapshot.Blocks, injectedAside] };

        var html = await RazorTestHarness.RenderAsync<SharedSnapshotView>(new Dictionary<string, object?>
        {
            ["Snapshot"] = snapshotWithAside,
            ["ProjectSlug"] = "noe",
            ["AccentHex"] = SeededNoeProjectionReader.NoeAccentBlue,
            ["Pow"] = chat.LatestPow,
            ["PowDetail"] = enrichment.PowDetail
        });
        var decoded = RazorTestHarness.Decode(html);

        AssertCleanStaticSsr(html, decoded);
        AssertNoForbiddenSecretPrefixes(decoded);
        Assert.Contains("Read-only snapshot", decoded, StringComparison.Ordinal);
        Assert.Contains("aside & private notes excluded", decoded, StringComparison.Ordinal);
        Assert.DoesNotContain(asideSecretText, decoded, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-msg--aside", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<noe-composer", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("data-on:click", html, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@post(", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@patch(", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@delete(", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@get(", decoded, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("data-section=\"facts\"", html, StringComparison.Ordinal);
        Assert.Contains("data-section=\"claims\"", html, StringComparison.Ordinal);

        var revokedHtml = await RazorTestHarness.RenderAsync<SharedSnapshotView>(new Dictionary<string, object?>
        {
            ["Snapshot"] = snapshotWithAside with { Revoked = true }
        });
        Assert.Contains("revoked", revokedHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("blk-noe-101", revokedHtml, StringComparison.Ordinal);
    }

    [Fact]
    public void ChatPagesSource_ContainsNoForbiddenDirectivesOrInteractiveBlazorArtifacts()
    {
        var dir = Path.Combine(FindRepoRoot(), "src", "Noe.Web", "Pages", "Chat");
        Assert.True(Directory.Exists(dir));
        var files = Directory.EnumerateFiles(dir, "*.razor", SearchOption.AllDirectories).ToArray();
        Assert.True(files.Length >= 10);

        foreach (var file in files)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("@page ", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@page\n", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@page\r", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@rendermode", text, StringComparison.Ordinal);
            Assert.DoesNotContain("@onclick", text, StringComparison.Ordinal);
            Assert.DoesNotContain("blazor.web.js", text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("SignalR", text, StringComparison.OrdinalIgnoreCase);
            AssertNoForbiddenSecretPrefixes(text);
        }
    }

    private static void AssertCleanStaticSsr(string rawHtml, string decodedHtml)
    {
        Assert.DoesNotContain("blazor.web.js", rawHtml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("@rendermode", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@onclick", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@get(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@post(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@patch(", decodedHtml, StringComparison.Ordinal);
        Assert.DoesNotContain("@@delete(", decodedHtml, StringComparison.Ordinal);
    }

    private static void AssertNoForbiddenSecretPrefixes(string text)
    {
        string[] prefixes =
        [
            string.Concat("sk", "-ant-"),
            string.Concat("sk", "-proj-"),
            string.Concat("gh", "p_"),
            string.Concat("github", "_pat_"),
            string.Concat("xox", "b-"),
            string.Concat("AK", "IA")
        ];

        foreach (var prefix in prefixes)
        {
            Assert.DoesNotContain(prefix, text, StringComparison.Ordinal);
        }

        Assert.False(OpenAiStyleKeyRegex().IsMatch(text), "Output matched forbidden token prefix pattern.");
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

    [GeneratedRegex(@"\bsk-[A-Za-z0-9]{16,}\b")]
    private static partial Regex OpenAiStyleKeyRegex();
}
