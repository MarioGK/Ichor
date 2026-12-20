using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.AspNetCore.Components.Web.HtmlRendering;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.State;
using Noe.Web.Components.Primitives;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

public sealed class MissionChecklistBehaviorTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
    private static readonly ProjectId Project = SeededIds.ProjectNoe;

    private static WorkItemSummary Item(string id, WorkItemStatus status, string? mission = null, int order = 0) =>
        new(id, Project, id, id, status, [], [], null, null, status == WorkItemStatus.NeedsYou, null, null,
            7, Now.AddHours(-1), Now, mission, mission, order);

    private static WorkboardSnapshot Board(params WorkItemSummary[] items) =>
        new(Project, "noe", SeededIds.ThreadNoeBot, [], items, 10, null);

    private static WorkboardSnapshot ReleasePlan() => Board(
        Item("publish", WorkItemStatus.Running, "docs", 20),
        Item("deploy", WorkItemStatus.Queued, "release", 30),
        Item("draft", WorkItemStatus.Done, "docs", 10) with { UpdatedAt = Now.AddMinutes(-2) },
        Item("review", WorkItemStatus.NeedsYou, "release", 20),
        Item("build", WorkItemStatus.Done, "release", 10) with { UpdatedAt = Now.AddMinutes(-1) },
        Item("obsolete", WorkItemStatus.Archived, "release", 5),
        Item("announce", WorkItemStatus.Inbox),
        Item("notify", WorkItemStatus.Queued),
        Item("tag", WorkItemStatus.Done));

    [Fact]
    public void Build_PrioritizesBlockedMissionAndCountsEachVisibleItemOnce()
    {
        var view = NoeMissionChecklist.Build(ReleasePlan());

        Assert.Equal(["release", "docs"], view.Missions.Select(m => m.MissionId));
        var release = view.Missions[0];
        Assert.Equal(["build", "review", "deploy"], release.Steps.Select(s => s.WorkItemId));
        Assert.Equal((1, 3, 33, 1), (release.DoneCount, release.Total, release.ProgressPercent, release.NeedsYouCount));
        var docs = view.Missions[1];
        Assert.Equal(["draft", "publish"], docs.Steps.Select(s => s.WorkItemId));
        Assert.Equal((1, 2, 50, 1), (docs.DoneCount, docs.Total, docs.ProgressPercent, docs.RunningCount));
        Assert.Equal(["notify", "announce"], view.UpNext.Select(s => s.WorkItemId));
        Assert.Equal(["tag", "build", "draft"], view.Completed.Select(s => s.WorkItemId));
        Assert.Equal(38, view.ProgressPercent);
        Assert.Equal("3/8 done · 1 worker active · 1 needs you", view.Summary);
    }

    [Fact]
    public async Task Drawer_ShowsIndependentProgressBarsAndPreservesNumbersAcrossHiddenSteps()
    {
        var html = await RenderDrawerAsync(ReleasePlan());

        Assert.Contains("3/8 done · 1 worker active · 1 needs you", html);
        // BbProgress: the indicator is translated so exactly 38% of the bar shows.
        Assert.Matches(@"role=""progressbar""[^>]*aria-valuenow=""38""[^>]*>\s*<div[^>]*style=""transform: translateX\(-62%\)""", html);
        var missions = Regex.Matches(html, @"<article\b.*?</article>", RegexOptions.Singleline);
        Assert.Equal(2, missions.Count);
        var release = missions[0].Value;
        Assert.Contains("data-mission-id=\"release\"", release);
        Assert.Contains(">1/3</span>", release);
        Assert.Matches(@"class=""noe-mission__ring"" role=""progressbar""[^>]*aria-valuenow=""33""[^>]*aria-valuetext=""1 of 3 steps done""", release);
        Assert.Equal(["done", "needs-you", "queued"],
            Regex.Matches(release, @"noe-mission__seg"" data-state=""([^""]+)""").Select(m => m.Groups[1].Value));
        Assert.Contains("<ol ", release);
        Assert.Equal(["review", "deploy"], RowIds(release));
        Assert.Equal(["2", "3"], StepNumbers(release));
        var docs = missions[1].Value;
        Assert.Contains("data-mission-id=\"docs\"", docs);
        Assert.Contains(">1/2</span>", docs);
        Assert.Matches(@"class=""noe-mission__ring"" role=""progressbar""[^>]*aria-valuenow=""50""", docs);
        Assert.Equal(["publish"], RowIds(docs));
        Assert.Equal(["2"], StepNumbers(docs));
    }

    [Fact]
    public async Task Drawer_ListsStandaloneTodosInOneFlatUpNextListAndCollapsesCompletedRows()
    {
        var html = await RenderDrawerAsync(ReleasePlan());
        var upNext = Regex.Match(html, """<section class="noe-upnext".*?</section>""", RegexOptions.Singleline).Value;

        Assert.Matches("""<h3[^>]*noe-upnext__title[^>]*>(?:(?!</h3>).)*Up next""", upNext);
        Assert.Single(Regex.Matches(upNext, @"<ul\b"));
        Assert.Equal(["notify", "announce"], RowIds(upNext));
        Assert.Empty(StepNumbers(upNext));
        Assert.DoesNotContain("<ol", upNext);
        Assert.DoesNotContain("<form", upNext);
        Assert.Contains("aria-current=\"step\"", html);
        Assert.Equal(2, Regex.Matches(html, "1 step done").Count);
        Assert.Matches("""noe-checklist__completed[^>]*aria-expanded="false"[^>]*>\s*(?:<svg.*?</svg>)?Show completed \(3\)""", html);
        Assert.Equal(["review", "deploy", "publish", "notify", "announce"], RowIds(html));
        Assert.DoesNotContain("obsolete", html);
        Assert.DoesNotMatch("(?i)kanban|board__column|noe-column|data-(?:noe-)?column|role=\"columnheader\"", html);
    }

    [Fact]
    public async Task Drawer_ArchivedOnlyBoardShowsZeroProgressAndNoListsOfWork()
    {
        var html = await RenderDrawerAsync(Board(Item("old", WorkItemStatus.Archived, "old-plan")));

        Assert.Contains("No tasks yet", html);
        Assert.Contains("aria-valuenow=\"0\"", html);
        Assert.Contains("Nothing planned yet", html);
        Assert.DoesNotContain("data-mission-id", html);
        Assert.DoesNotContain("Show completed", html);
        Assert.Empty(RowIds(html));
    }

    [Fact]
    public async Task Drawer_ReplacesWorkerHeartbeatInPlaceThenUpdatesProgressOnCompletion()
    {
        await using var services = new ServiceCollection().AddLogging().AddSingleton<NoeAppState>().BuildServiceProvider();
        var state = services.GetRequiredService<NoeAppState>();
        state.ApplyWorkboard(Board(Item("test", WorkItemStatus.Running, "release", 1) with
        {
            WorkerThreadId = new ThreadId("thr-test")
        }));

        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var drawer = await renderer.RenderComponentAsync<MissionChecklistDrawer>(DrawerParameters());
            var initial = Html(drawer);
            Assert.Contains("Worker starting…", initial);
            Assert.Contains("href=\"/p/noe/t/thr-test\"", initial);
            // Running steps lead with a spinning loader-circle in the status colour.
            Assert.Matches("""<span class="noe-mstep__icon" data-state="running"[^>]*>\s*<svg class="noe-icon noe-icon--sm noe-sp-spin"[^>]*data-icon="loader-circle""", initial);
            Assert.Contains("noe-mstep__status\" data-state=\"running\">Running</div>", initial);

            state.ApplyRealtimeEvent(new NoeRealtimeEvent(1, "work_item.heartbeat", SeededIds.Workspace, null, null,
                """{"workItemId":"test","line":"Testing API"}""", Now.AddMinutes(-2)));
            var first = Html(drawer);
            Assert.Contains(">Testing API</span>", first);
            Assert.Contains(">2m ago</span>", first);
            Assert.DoesNotContain("Worker starting", first);

            state.ApplyRealtimeEvent(new NoeRealtimeEvent(2, "work_item.heartbeat", SeededIds.Workspace, null, null,
                """{"workItemId":"test","line":"Testing web"}""", Now.AddSeconds(-5)));
            var second = Html(drawer);
            Assert.Single(Regex.Matches(second, "data-noe-heartbeat"));
            Assert.Contains("class=\"noe-mstep__heartbeattext\">Testing web</span>", second);
            Assert.Contains(">just now</span>", second);
            Assert.DoesNotContain("Testing API", second);

            state.ApplyRealtimeEvent(new NoeRealtimeEvent(3, "work_item.updated", SeededIds.Workspace, null, null,
                """{"workItemId":"test","status":"done"}""", Now));
            var done = Html(drawer);
            Assert.DoesNotContain("data-noe-heartbeat", done);
            Assert.Contains("1/1 done · 0 workers active", done);
            Assert.Contains("aria-valuenow=\"100\"", done);
            Assert.Contains("Show completed (1)", done);
        });
    }

    [Fact]
    public async Task Drawer_ShowsBotTaskStatusWithoutRepositoryOrTaskCreationControls()
    {
        var snapshot = Board(Item("integrate", WorkItemStatus.Inbox) with { TargetRepoAliases = ["web", "api"] }) with
        {
            Repositories =
            [
                new("r-api", Project, "api", "/git/api", null, "main", true, Now),
                new("r-web", Project, "web", "/git/web", null, "develop", false, Now),
                new("r-docs", Project, "docs", "/git/docs", null, "trunk", false, Now)
            ]
        };
        var html = await RenderDrawerAsync(snapshot);

        Assert.DoesNotContain("Project repositories", html);
        Assert.DoesNotContain("+ Attach repo", html);
        Assert.DoesNotContain("noe-mstep__repo", html);
        Assert.DoesNotContain("<form", html);
        Assert.DoesNotContain("<input", html);
        Assert.DoesNotContain("type=\"submit\"", html);
        Assert.Contains("noe-mstep__status\" data-state=\"todo\">To do</div>", html);
    }

    [Theory]
    [InlineData(WorkItemStatus.Done, "circle-check")]
    [InlineData(WorkItemStatus.Running, "loader-circle")]
    [InlineData(WorkItemStatus.Queued, "circle-dashed")]
    [InlineData(WorkItemStatus.NeedsYou, "circle-alert")]
    [InlineData(WorkItemStatus.Failed, "circle-x")]
    [InlineData(WorkItemStatus.Inbox, "circle")]
    public void ChecklistStep_StatusIconsFollowTheNoeConventions(WorkItemStatus status, string icon) =>
        Assert.Equal(icon, ChecklistStep.StatusIcon(status));

    [Fact]
    public void SidePane_TabsFileTypesAndSeveritiesUseConventionIcons()
    {
        Assert.Equal(["list-checks", "file-code", "file-diff", "git-branch", "terminal", "brain", "calendar-clock"],
            SidePane.Tabs.Select(static t => t.Icon));
        Assert.Equal("list-checks", SidePane.TabIcon(NoeSidePaneTab.Checklist));
        Assert.Equal("file-text", SidePane.FileIcon("docs/NOTES.md"));
        Assert.Equal("file-json", SidePane.FileIcon("appsettings.json"));
        Assert.Equal("file-code", SidePane.FileIcon("src/Noe.Web/Program.cs"));
        Assert.Equal("file", SidePane.FileIcon("Dockerfile"));
        Assert.Equal("octagon-alert", SidePane.SeverityIcon("Critical"));
        Assert.Equal("triangle-alert", SidePane.SeverityIcon("medium"));
        Assert.Equal("info", SidePane.SeverityIcon("low"));
        // Every convention icon resolves (sprite or the inline Lucide set), so none renders as an empty box.
        foreach (var icon in SidePane.Tabs.Select(static t => t.Icon).Concat(Enum.GetValues<WorkItemStatus>().Select(ChecklistStep.StatusIcon)))
            Assert.True(NoeIcon.SpriteNames.Contains(icon) || BlazorBlueprint.Icons.Lucide.Data.LucideIconData.GetIcon(icon) is not null, icon);
    }

    [Fact]
    public void ContentSearch_HighlightSplitsCaseInsensitiveMatches()
    {
        Assert.Equal([("var ", false), ("Reg", true), (" = ", false), ("reg", true)],
            ProjectContentSearch.Highlight("var Reg = reg", "reg").ToArray());
        Assert.Equal([("plain", false)], ProjectContentSearch.Highlight("plain", "").ToArray());
    }

    [Fact]
    public async Task ChecklistStep_OnlyOffersApprovalWhenAnActionIsAvailable()
    {
        var item = Item("deploy", WorkItemStatus.NeedsYou) with { LiveStatusLine = "Confirm deployment" };
        await using var services = new ServiceCollection().AddLogging().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        var html = await renderer.Dispatcher.InvokeAsync(async () => Html(await renderer.RenderComponentAsync<ChecklistStep>(
            ParameterView.FromDictionary(new Dictionary<string, object?> { [nameof(ChecklistStep.Item)] = item }))));

        Assert.Contains("data-state=\"needs-you\"", html);
        Assert.Contains("noe-mstep__status\" data-state=\"needs-you\">Needs you</div>", html);
        Assert.Matches("""<span class="noe-mstep__icon" data-state="needs-you"[^>]*>\s*<svg[^>]*data-icon="circle-alert""", html);
        Assert.Contains(">Confirm deployment</span>", html);
        Assert.DoesNotContain(">Approve</button>", html);
        Assert.DoesNotContain("data-noe-heartbeat", html);
    }

    [Fact]
    public async Task Drawer_ApprovalQueuesTheDisplayedRevisionAndStartsItsWorker()
    {
        var gate = Item("deploy", WorkItemStatus.NeedsYou) with { ApprovalReason = "Approve production rollout" };
        var viewer = new ViewerContext(SeededIds.UserMario, "Mario", "mario", SeededIds.Workspace, WorkspaceRole.Owner);
        var workboard = Substitute.For<INoeWorkboardService>();
        var request = new UpdateWorkItemRequest(Status: WorkItemStatus.Queued, ExpectedRevision: gate.Revision);
        workboard.UpdateWorkItemAsync(viewer, gate.WorkItemId, request, Arg.Any<CancellationToken>())
            .Returns(gate with { Status = WorkItemStatus.Queued });
        var components = new StepActivator();
        await using var services = new ServiceCollection().AddLogging().AddSingleton(workboard)
            .AddSingleton<IComponentActivator>(components).AddSingleton<NoeAppState>().BuildServiceProvider();
        var state = services.GetRequiredService<NoeAppState>();
        state.UseViewer(viewer);
        state.ApplyWorkboard(Board(gate));

        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var drawer = await renderer.RenderComponentAsync<MissionChecklistDrawer>(DrawerParameters());
            var html = Html(drawer);
            Assert.Contains("0/1 done · 0 workers active · 1 needs you", html);
            Assert.Contains(">Approve production rollout</span>", html);
            Assert.Contains(">Approve</button>", html);
            var step = Assert.Single(components.Steps);
            await step.OnApprove.InvokeAsync(step.Item);
        });

        await workboard.Received(1).UpdateWorkItemAsync(viewer, gate.WorkItemId, request, Arg.Any<CancellationToken>());
        await workboard.Received(1).SpawnWorkerForWorkItemAsync(viewer, gate.WorkItemId, Arg.Any<CancellationToken>());
    }

    // HtmlRenderer omits DOM event handlers. Capture the actual child to exercise the drawer's callback.
    private sealed class StepActivator : IComponentActivator
    {
        public List<ChecklistStep> Steps { get; } = [];

        public IComponent CreateInstance(Type componentType)
        {
            var component = (IComponent)Activator.CreateInstance(componentType)!;
            if (component is ChecklistStep step)
                Steps.Add(step);
            return component;
        }
    }

    private static async Task<string> RenderDrawerAsync(WorkboardSnapshot snapshot)
    {
        await using var services = new ServiceCollection().AddLogging().BuildServiceProvider();
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
            Html(await renderer.RenderComponentAsync<MissionChecklistDrawer>(DrawerParameters(snapshot))));
    }

    private static ParameterView DrawerParameters(WorkboardSnapshot? snapshot = null) =>
        ParameterView.FromDictionary(new Dictionary<string, object?>
        {
            [nameof(MissionChecklistDrawer.Snapshot)] = snapshot,
            [nameof(MissionChecklistDrawer.Expanded)] = true,
            [nameof(MissionChecklistDrawer.Clock)] = Now
        });

    private static string Html(HtmlRootComponent root) => WebUtility.HtmlDecode(root.ToHtmlString());

    private static IEnumerable<string> RowIds(string html) =>
        Regex.Matches(html, @"data-work-item-id=""([^""]+)""").Select(m => m.Groups[1].Value);

    private static IEnumerable<string> StepNumbers(string html) =>
        Regex.Matches(html, """noe-mstep__num[^>]*>(\d+)\.</span>""").Select(m => m.Groups[1].Value);
}
