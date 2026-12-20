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
        Assert.Matches(@"role=""progressbar""[^>]*aria-valuenow=""38""[^>]*>\s*<span[^>]*style=""width:38%""", html);
        var missions = Regex.Matches(html, @"<article\b.*?</article>", RegexOptions.Singleline);
        Assert.Equal(2, missions.Count);
        var release = missions[0].Value;
        Assert.Contains("data-mission-id=\"release\"", release);
        Assert.Contains(">1/3</span>", release);
        Assert.Contains("style=\"width:33%\"", release);
        Assert.Contains("<ol ", release);
        Assert.Equal(["review", "deploy"], RowIds(release));
        Assert.Equal(["2", "3"], StepNumbers(release));
        var docs = missions[1].Value;
        Assert.Contains("data-mission-id=\"docs\"", docs);
        Assert.Contains(">1/2</span>", docs);
        Assert.Contains("style=\"width:50%\"", docs);
        Assert.Equal(["publish"], RowIds(docs));
        Assert.Equal(["2"], StepNumbers(docs));
    }

    [Fact]
    public async Task Drawer_ListsStandaloneTodosInOneFlatUpNextListAndCollapsesCompletedRows()
    {
        var html = await RenderDrawerAsync(ReleasePlan());
        var upNext = Regex.Match(html, """<section class="noe-upnext".*?</section>""", RegexOptions.Singleline).Value;

        Assert.Contains(">Up next</h3>", upNext);
        Assert.Single(Regex.Matches(upNext, @"<ul\b"));
        Assert.Equal(["notify", "announce"], RowIds(upNext));
        Assert.Empty(StepNumbers(upNext));
        Assert.DoesNotContain("<ol", upNext);
        Assert.DoesNotContain("<form", upNext);
        Assert.Contains("aria-current=\"step\"", html);
        Assert.Equal(2, Regex.Matches(html, "1 step done").Count);
        Assert.Matches("""noe-checklist__completed[^>]*aria-expanded="false"[^>]*>\s*Show completed \(3\)""", html);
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
            Assert.Matches("""<span class="noe-mstep__box"[^>]*data-state="running"[^>]*>▶</span>""", initial);
            Assert.Contains("class=\"noe-mstep__status\">Running</span>", initial);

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
    public async Task Drawer_SeparatesTargetPillsFromAttachedRepositoriesAndMarksOnlyPrimary()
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

        Assert.Equal(["web", "api"], Regex.Matches(html, """noe-mstep__repo[^>]*>([^<]+)</span>""")
            .Select(m => m.Groups[1].Value));
        var chips = Regex.Matches(html, """<li class="noe-repos__chip".*?</li>""", RegexOptions.Singleline);
        Assert.Equal(3, chips.Count);
        Assert.Contains("title=\"/git/api\"", chips[0].Value);
        Assert.Contains(">main</span>", chips[0].Value);
        Assert.Contains(">primary</span>", chips[0].Value);
        Assert.Single(Regex.Matches(html, "noe-repos__primary"));
        Assert.Contains(">web</span>", chips[1].Value);
        Assert.Contains(">develop</span>", chips[1].Value);
        Assert.Contains(">docs</span>", chips[2].Value);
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
        Assert.Contains("class=\"noe-mstep__status\">Needs you</span>", html);
        Assert.Contains(">!</span>", html);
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
