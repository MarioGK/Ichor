using System.Net;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using NSubstitute;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

/// <summary>
/// Render tests for the Blazor Interactive Server UI (W1-BLAZOR-MONACO-UI) through ASP.NET Core's
/// <see cref="HtmlRenderer"/>: zero Datastar markup, Monaco / JetBrains Mono hooks, the Live Mission Checklist (zero
/// Kanban), the 3-tier voice composer, Bot Soul, team switching and the Settings Hub.
/// </summary>
public sealed partial class BlazorUiComponentsTests
{
    private static readonly DateTimeOffset Now = new(2026, 12, 19, 12, 0, 0, TimeSpan.Zero);
    private static readonly ViewerContext Viewer = new(SeededIds.UserMario, "Mario Karaziaki", "mario", SeededIds.Workspace, WorkspaceRole.Owner);
    private static readonly WorkspaceId SecondTeam = new("ws-homelab");

    // ------------------------------------------------------------------ fixtures

    private static WorkboardSnapshot Workboard(ProjectId? projectId = null)
    {
        var pid = projectId ?? SeededIds.ProjectNoe;
        WorkItemSummary Item(string id, string title, WorkItemStatus status, string? mission, int step, string? line = null,
            ThreadId? worker = null, string? reason = null) =>
            new(id, pid, title, title, status, ["api", "web"], [], worker, null, status == WorkItemStatus.NeedsYou, reason,
                status == WorkItemStatus.Done ? "PR #42 merged · 18/18 checks" : null, 3, Now.AddHours(-2), Now.AddMinutes(-step),
                mission, mission is null ? null : "Ship passkey login", step, line, line is null ? null : Now.AddSeconds(-20));

        return new WorkboardSnapshot(pid, "noe", SeededIds.ThreadNoeBot,
            [
                new ProjectRepoSummary("repo-api", pid, "api", "/srv/git/api", null, "main", true, Now.AddDays(-3)),
                new ProjectRepoSummary("repo-web", pid, "web", "/srv/git/web", null, "develop", false, Now.AddDays(-3))
            ],
            [
                Item("wi-1", "Design WebAuthn schema", WorkItemStatus.Done, "m-passkey", 1),
                Item("wi-2", "Implement passkey endpoints", WorkItemStatus.Running, "m-passkey", 2, "dotnet test · 142/180 passing", new ThreadId("thr-worker-2")),
                Item("wi-3", "Approve DB migration", WorkItemStatus.NeedsYou, "m-passkey", 3, reason: "Migration drops a column on prod"),
                Item("wi-4", "Write release notes", WorkItemStatus.Inbox, null, 0),
                Item("wi-5", "Bump Monaco to 0.58", WorkItemStatus.Done, null, 0),
                Item("wi-6", "Old archived idea", WorkItemStatus.Archived, null, 0)
            ],
            12, Now.AddMinutes(-30));
    }

    private static BotSoulSnapshot Soul() => new(SeededIds.ProjectNoe,
        "# Noe Bot\n\nCalm, precise, ships small PRs.",
        "## Instructions\n\n- Prefer `dotnet test` before PRs.",
        [
            new BotSoulRule("rule-1", SeededIds.ProjectNoe, "always", "always run the tests before opening a PR", BotRuleSource.AutoCaptured, true, true, Now, Now),
            new BotSoulRule("rule-2", SeededIds.ProjectNoe, "when", "when a migration drops data, ask me first", BotRuleSource.Manual, false, true, Now, Now)
        ],
        4, Now);

    private static IReadOnlyList<BotRoutineSummary> Routines() =>
    [
        new BotRoutineSummary("rt-1", SeededIds.ProjectNoe, "Nightly dependency audit", "Checks NuGet + npm advisories", RoutineTriggerKind.Cron,
            "0 3 * * *", "# Audit\n\nRun `dotnet list package --vulnerable`.", true, true, Now.AddHours(-9), "2 advisories", 2, Now, Now)
    ];

    private static IReadOnlyList<LearnedSkillSummary> Skills() =>
    [
        new LearnedSkillSummary("sk-1", SeededIds.ProjectNoe, "flaky-test-triage", "Flaky test triage", "Re-run, bisect and quarantine flaky tests",
            "# SKILL.md\n\n1. Re-run 3×", "rt-1", true, true, 1, Now, Now)
    ];

    private static TeamModelCatalogSnapshot Catalog() => new(SeededIds.Workspace, "Karaziaki Lab", "openai", "gpt-5.5-audio", "claude-opus-5-5", "gpt-5.5-mini",
        [
            new TeamSubscriptionSummaryDto("sub-1", SeededIds.Workspace, "openai", "openai-responses", "OpenAI (team key)", TeamSubscriptionKind.ApiKey,
                null, "gpt-5.5-audio", true, "sk-…9f2c", true,
                [new TeamModelOptionDto("openai", "gpt-5.5-audio", "GPT-5.5 Audio", true, true, true)], 1, Now, Now),
            new TeamSubscriptionSummaryDto("sub-2", SeededIds.Workspace, "homelab", "openai-compatible", "HomeLab vLLM", TeamSubscriptionKind.OpenAiCompatibleEndpoint,
                "https://llm.homelab/v1", "qwen3-coder", true, "••••", true, [], 1, Now, Now),
            new TeamSubscriptionSummaryDto("sub-3", SeededIds.Workspace, "anthropic", "claude-code", "Claude Code CLI", TeamSubscriptionKind.ClaudeCodeCli,
                null, "claude-opus-5-5", false, null, true, [], 1, Now, Now)
        ],
        [
            new TeamModelOptionDto("openai", "gpt-5.5-audio", "GPT-5.5 Audio", true, true, true),
            new TeamModelOptionDto("anthropic", "claude-opus-5-5", "Claude Opus 5.5", true, false, false, IsCodingDefault: true),
            new TeamModelOptionDto("openai", "gpt-5.5-mini", "GPT-5.5 mini", true, false, false, IsCompactionDefault: true)
        ],
        7);

    private static IReadOnlyList<TeamSummaryDto> Teams() =>
    [
        new TeamSummaryDto(SeededIds.Workspace, "Karaziaki Lab", WorkspaceRole.Owner, 3, 3, 3, "openai", "gpt-5.5-audio", true),
        new TeamSummaryDto(SecondTeam, "HomeLab Ops", WorkspaceRole.Collaborator, 2, 1, 1, "homelab", "qwen3-coder", false)
    ];

    private sealed class FixedViewer(ViewerContext? viewer) : INoeBlazorViewerAccessor
    {
        public ValueTask<ViewerContext?> GetViewerAsync(CancellationToken ct = default) => ValueTask.FromResult(viewer);
    }

    private sealed class TestNavigationManager : NavigationManager
    {
        public TestNavigationManager(string relative) => Initialize("http://localhost/", "http://localhost/" + relative.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options) => Uri = ToAbsoluteUri(uri).ToString();
    }

    private sealed record Harness(ServiceProvider Provider, INoeWorkboardService Workboard, INoeBotIntelligenceService Intel,
        INoeTeamSubscriptionService Teams, INoeVoiceCapabilityService Voice) : IAsyncDisposable
    {
        public ValueTask DisposeAsync() => Provider.DisposeAsync();
    }

    private static Harness CreateHarness(bool withViewer = true, string route = "/")
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeRichProjectionReader>(sp => sp.GetRequiredService<SeededNoeProjectionReader>());
        services.AddSingleton<INoeBlazorViewerAccessor>(new FixedViewer(withViewer ? Viewer : null));
        services.AddSingleton<NavigationManager>(new TestNavigationManager(route));
        services.AddNoeBlazorUi().AddBlueprintTestServices();

        var workboard = Substitute.For<INoeWorkboardService>();
        workboard.GetWorkboardAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ci => Workboard(ci.ArgAt<ProjectId>(1)));
        workboard.BuildBotDigestAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>())
            .Returns(ci => new ProjectBotDigest(ci.ArgAt<ProjectId>(1), "**Ship passkey login** — step 2/3 running.", 2, 3, 1, 1, 5));
        var intel = Substitute.For<INoeBotIntelligenceService>();
        intel.GetSoulAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>()).Returns(Soul());
        intel.ListRoutinesAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>()).Returns(Routines());
        intel.ListSkillsAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<CancellationToken>()).Returns(Skills());
        intel.InspectAndCaptureFromMessageAsync(Arg.Any<ViewerContext>(), Arg.Any<ProjectId>(), Arg.Any<string>(), Arg.Any<CancellationToken>())
            .Returns(new AutoCaptureResult([Soul().Rules[0]], [], []));
        var teams = Substitute.For<INoeTeamSubscriptionService>();
        teams.ListMyTeamsAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>()).Returns(Teams());
        teams.GetTeamCatalogAsync(Arg.Any<ViewerContext>(), Arg.Any<CancellationToken>()).Returns(Catalog());
        var voice = Substitute.For<INoeVoiceCapabilityService>();
        voice.GetCapabilitiesAsync(Arg.Any<ViewerContext>(), Arg.Any<ThreadId?>(), Arg.Any<CancellationToken>())
            .Returns(new VoiceCapabilitiesDto(true, "openai", "gpt-5.5-audio", true, "whisper-large-v3", 10 * 1024 * 1024,
                ["audio/webm", "audio/ogg"], VoiceInputTier.ModelAudio));
        voice.TestHomeLabProxyAsync(Arg.Any<CancellationToken>())
            .Returns(new VoiceProxyStatusDto(true, true, "stt-proxy.homelab:8080", "whisper-large-v3", 84, null));

        services.AddSingleton(workboard);
        services.AddSingleton(intel);
        services.AddSingleton(teams);
        services.AddSingleton(voice);
        return new Harness(services.BuildServiceProvider(), workboard, intel, teams, voice);
    }

    private static async Task<string> RenderAsync<TComponent>(IServiceProvider services, IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var loggerFactory = services.GetRequiredService<ILoggerFactory>();
        await using var renderer = new HtmlRenderer(services, loggerFactory);
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null ? ParameterView.Empty : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<TComponent>(view);
            return root.ToHtmlString();
        });
    }

    private static async Task<string> RenderIsolatedAsync<TComponent>(IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        return await RenderAsync<TComponent>(provider, parameters);
    }

    [Fact]
    public async Task SharedLimitsWithoutProviderDataDoesNotSuggestZeroUsage()
    {
        var html = await RenderIsolatedAsync<SharedLimits>(
            new Dictionary<string, object?> { [nameof(SharedLimits.Workspace)] = new WorkspaceId("team-a") });

        Assert.Contains("Shared account limits", html, StringComparison.Ordinal);
        Assert.Contains("Limit data unavailable", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<progress", html, StringComparison.Ordinal);
        Assert.DoesNotContain("0% used", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SharedLimitsDemoShowsPacingRecommendationsAndShift()
    {
        var html = Text(await RenderIsolatedAsync<SharedLimits>(new Dictionary<string, object?>
        {
            [nameof(SharedLimits.Workspace)] = new WorkspaceId("demo"),
            [nameof(SharedLimits.Demo)] = true
        }));

        Assert.Contains("4 active", html, StringComparison.Ordinal);
        Assert.Contains("Antigravity", html, StringComparison.Ordinal);
        Assert.Contains("1 reset grant", html, StringComparison.Ordinal);
        Assert.Contains("2 reset credits", html, StringComparison.Ordinal);
        Assert.Contains("Renews ", html, StringComparison.Ordinal);
        Assert.Contains("Use next", html, StringComparison.Ordinal);
        Assert.Contains("Shift suggested", html, StringComparison.Ordinal);
        Assert.Contains("+7.4%/d headroom", html, StringComparison.Ordinal);
        Assert.Contains("USE LESS", html, StringComparison.Ordinal);
        Assert.Contains("USE MORE", html, StringComparison.Ordinal);
        Assert.Contains("Hits 100% 1.5d early", html, StringComparison.Ordinal);
        Assert.Contains("noe-quota__tick", html, StringComparison.Ordinal);
        Assert.Contains("Next reset:", html, StringComparison.Ordinal);
        Assert.Contains("Demo data.", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Limit data unavailable", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<a ", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<input", html, StringComparison.Ordinal);
    }

    [GeneratedRegex(@"data-on[:-]|data-bind|data-signals|datastar|/sse/app", RegexOptions.IgnoreCase)]
    private static partial Regex DatastarPattern();

    [GeneratedRegex(@"kanban|board__column|noe-column|data-column", RegexOptions.IgnoreCase)]
    private static partial Regex KanbanPattern();

    private static void AssertBlazorClean(string html)
    {
        Assert.DoesNotMatch(DatastarPattern(), html);
        Assert.DoesNotMatch(KanbanPattern(), html);
    }

    private static string Text(string html) => WebUtility.HtmlDecode(html);

    private static string RepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null && !File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            dir = dir.Parent;
        Assert.NotNull(dir);
        return dir.FullName;
    }

    // ------------------------------------------------------------------ pages

    [Fact]
    public async Task Home_RendersProjectBotsActiveMissionsNeedsYouAndCreateProject()
    {
        await using var h = CreateHarness();
        var html = await RenderAsync<Home>(h.Provider);
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("Inbox</h1>", text, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe\"", html, StringComparison.Ordinal);
        Assert.Contains("Noe Bot", text, StringComparison.Ordinal);
        Assert.Contains("New multi-repo project", text, StringComparison.Ordinal);
        Assert.Contains("Active missions", text, StringComparison.Ordinal);
        Assert.Contains("<strong>Ship passkey login</strong>", html, StringComparison.Ordinal);
        Assert.Contains("id=\"needs-you\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-needscard", html, StringComparison.Ordinal);
        // Layout system: page gutters, section rhythm and Bb cards for the bot list.
        Assert.Contains("class=\"noe-page noe-home__page\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-home__columns", html, StringComparison.Ordinal);
        Assert.Contains("noe-bbcard noe-home__botcard", html, StringComparison.Ordinal);
        // Icon-led inbox: a title tile, summary chips, section icons, and bot rows with a status icon and a chevron.
        Assert.Contains("data-icon=\"inbox\"", html, StringComparison.Ordinal);
        Assert.Contains("noe-home__chips", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"list-checks\"", html, StringComparison.Ordinal);
        Assert.Matches(@"(?s)class=""noe-homebot""[^>]*>.*?class=""noe-homebot__status"" data-status=""(working|waiting|failed|idle)"".*?data-icon=""chevron-right""", html);
        Assert.Equal("loader-circle", Home.StatusIcon(ThreadStatus.Working));
        Assert.Equal("circle-alert", Home.StatusIcon(ThreadStatus.Waiting));
        Assert.Equal("moon", Home.StatusIcon(ThreadStatus.Idle));
    }

    [Fact]
    public async Task NeedsYouPanel_RendersBbActionsLabelledAnswerAndEmptyState()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        var created = new DateTimeOffset(2026, 1, 1, 0, 0, 0, TimeSpan.Zero);
        NeedsYouSummary Request(string id, NeedsYouKind kind, bool urgent = false) =>
            new(new(id), new ProjectId("noe"), "noe", null, kind, NeedsYouState.Open, $"Title {id}", "Summary", urgent, null, created, Revision: 1);

        var html = await RenderAsync<NeedsYouPanel>(h.Provider, new Dictionary<string, object?>
        {
            [nameof(NeedsYouPanel.Requests)] = new[] { Request("req-a", NeedsYouKind.Approval, urgent: true), Request("req-d", NeedsYouKind.Decision) },
        });
        var text = Text(html);

        Assert.Contains("data-kind=\"approval\"", html, StringComparison.Ordinal);
        Assert.Contains(">Approve</button>", html, StringComparison.Ordinal);
        Assert.Contains(">Deny</button>", html, StringComparison.Ordinal);
        Assert.Contains("Urgent", text, StringComparison.Ordinal);
        // The decision answer stays collapsed, labelled, and its send button starts disabled.
        Assert.Matches(@"<label class=""noe-sr-only"" for=""(ny-a-[0-9a-f]{8})"">Your answer</label>\s*<textarea id=""\1""", html);
        Assert.Matches(@"class=""noe-needscard__reply-panel"" hidden", html);
        Assert.Matches(@"(?s)type=""submit""[^>]*disabled[^>]*>\s*<svg\b.*?</svg>\s*Send answer</button>", html);
        // Each card leads with its kind icon; urgency and actions carry icons too.
        Assert.Contains("data-icon=\"badge-check\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"message-circle-question-mark\"", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"flame\"", html, StringComparison.Ordinal);
        Assert.Contains("#icon-folder", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"reply\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-expanded=\"false\"", html, StringComparison.Ordinal);

        var empty = await RenderAsync<NeedsYouPanel>(h.Provider, new Dictionary<string, object?>
        {
            [nameof(NeedsYouPanel.Requests)] = Array.Empty<NeedsYouSummary>(),
        });
        Assert.Contains("You're all caught up", Text(empty), StringComparison.Ordinal);
        Assert.DoesNotContain("noe-needscard", empty, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectBot_LandsInBotWithStickyChecklistStreamAndVoiceComposer()
    {
        await using var h = CreateHarness(route: "/p/noe");
        var html = await RenderAsync<ProjectBot>(h.Provider, new Dictionary<string, object?> { ["Slug"] = "noe" });
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("Noe Bot</h1>", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-checklist", html, StringComparison.Ordinal);
        Assert.Contains("2/5 done · 1 worker active · 1 needs you", text, StringComparison.Ordinal);
        Assert.Contains("role=\"progressbar\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-valuenow=\"40\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-stream\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"log\"", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-composer", html, StringComparison.Ordinal);
        Assert.Contains("2 repos", text, StringComparison.Ordinal);
        // Icon + label header actions: Panels (panel-right) and Views (layers) both end in a chevron-down menu caret.
        Assert.Contains("#icon-panel-right", html, StringComparison.Ordinal);
        Assert.Equal(2, Regex.Matches(html, "noe-botpage__caret\"[^>]*data-icon=\"chevron-down\"").Count);
        // One eternal Project Bot: no multi-bot creation affordance on the project screen.
        Assert.DoesNotContain("New bot", text, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Add bot", text, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ProjectBot_UnknownSlug_ShowsFriendlyEmptyState()
    {
        await using var h = CreateHarness();
        var html = await RenderAsync<ProjectBot>(h.Provider, new Dictionary<string, object?> { ["Slug"] = "nope" });

        AssertBlazorClean(html);
        Assert.Contains("No project “nope”", Text(html), StringComparison.Ordinal);
        Assert.Contains("href=\"/\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectBot_WorkerRoute_OpensWorkersPaneWithDrillDown()
    {
        await using var h = CreateHarness();
        var html = await RenderAsync<ProjectBot>(h.Provider, new Dictionary<string, object?>
        {
            ["Slug"] = "noe",
            ["WorkerThreadId"] = "agt-02"
        });

        AssertBlazorClean(html);
        Assert.Contains("data-tab=\"workers\"", html, StringComparison.Ordinal);
        // The open agent with its transcript and reply box, plus the running agents above the bot's composer.
        Assert.Contains("aria-label=\"Agent: CursorRetentionPruner\" data-thread-id=\"agt-02\" data-state=\"running\"", html, StringComparison.Ordinal);
        Assert.Contains("Adding expiry boundary assertions.", Text(html), StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Message CursorRetentionPruner\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-agentstrip\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ProjectBot_WorkerRoute_ReportsUnavailableThread()
    {
        await using var h = CreateHarness();
        var html = await RenderAsync<ProjectBot>(h.Provider, new Dictionary<string, object?>
        {
            ["Slug"] = "noe",
            ["WorkerThreadId"] = "thr-unavailable"
        });

        AssertBlazorClean(html);
        Assert.Contains("This agent is no longer available", Text(html), StringComparison.Ordinal);
        Assert.DoesNotContain("class=\"noe-agent\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MainLayout_RendersInboxProjectRailSettingsGearAndMobileDrawer()
    {
        await using var h = CreateHarness(route: "/p/noe");
        var html = await RenderAsync<MainLayout>(h.Provider, new Dictionary<string, object?>
        {
            ["Body"] = (RenderFragment)(b => b.AddMarkupContent(0, "<p>body</p>"))
        });
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("aria-controls=\"noe-app-nav\"", html, StringComparison.Ordinal);
        Assert.Contains("Open navigation", text, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-team\"", html, StringComparison.Ordinal);
        Assert.Contains("Karaziaki Lab", text, StringComparison.Ordinal);
        Assert.Contains("gpt-5.5-audio", text, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe\"", html, StringComparison.Ordinal);
        Assert.Contains("Noe threads", html, StringComparison.Ordinal);
        Assert.Contains("New multi-repo project", html, StringComparison.Ordinal);
        foreach (var link in new[] { "/sandboxes", "/events", "/analytics", "/audit", "/fleet" })
            Assert.DoesNotContain($"href=\"{link}\"", html, StringComparison.Ordinal);
        Assert.Contains("Ctrl K", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Switch to light theme", text, StringComparison.Ordinal);
        Assert.DoesNotContain("noe-app__brand", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Settings\"", html, StringComparison.Ordinal);
        Assert.Contains("<p>body</p>", html, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ Live Mission Checklist

    [Fact]
    public async Task MissionChecklistDrawer_RendersMissionsHeartbeatsUpNextAndCompleted_WithoutRepositories()
    {
        var html = await RenderIsolatedAsync<MissionChecklistDrawer>(new Dictionary<string, object?>
        {
            ["Snapshot"] = Workboard(),
            ["Expanded"] = true,
            ["Clock"] = Now
        });
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("2/5 done · 1 worker active · 1 needs you", text, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-mission\"", html, StringComparison.Ordinal);
        Assert.Contains("Ship passkey login", text, StringComparison.Ordinal);
        // Numbered steps with status icons (spinning loader-circle / circle-alert); the done step collapses into "1 step done".
        Assert.Contains(">2.</span>", text, StringComparison.Ordinal);
        Assert.Contains(">3.</span>", text, StringComparison.Ordinal);
        Assert.Contains("data-state=\"running\"", html, StringComparison.Ordinal);
        Assert.Contains("data-state=\"needs-you\"", html, StringComparison.Ordinal);
        Assert.Matches("""noe-mstep__icon" data-state="running"[^>]*>\s*<svg class="[^"]*noe-sp-spin"[^>]*data-icon="loader-circle""", html);
        Assert.Matches("""noe-mstep__icon" data-state="needs-you"[^>]*>\s*<svg[^>]*data-icon="circle-alert""", html);
        // Worker heartbeat rows lead with cpu; the mission badge carries its status icon.
        Assert.Matches("""data-noe-heartbeat[^>]*>\s*<svg[^>]*><use href="[^"]*#icon-cpu""", html);
        Assert.Matches("""noe-mission__status"[^>]*>\s*<svg[^>]*data-icon="circle-alert""", html);
        Assert.Contains("1 step done", text, StringComparison.Ordinal);
        // Live 1-line worker heartbeat + jump to the worker thread + approve Needs You.
        Assert.Contains("data-noe-heartbeat", html, StringComparison.Ordinal);
        Assert.Contains("dotnet test · 142/180 passing", text, StringComparison.Ordinal);
        Assert.Contains("href=\"/p/noe/t/thr-worker-2\"", html, StringComparison.Ordinal);
        Assert.Contains("Migration drops a column on prod", text, StringComparison.Ordinal);
        Assert.Contains(">Approve</button>", html, StringComparison.Ordinal);
        // Flat Up Next and collapsed Completed.
        Assert.Contains("Up next", text, StringComparison.Ordinal);
        Assert.Contains("Write release notes", text, StringComparison.Ordinal);
        Assert.Contains("Show completed (2)", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Bump Monaco to 0.58", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Old archived idea", text, StringComparison.Ordinal);
        Assert.DoesNotContain("+ Attach repo", text, StringComparison.Ordinal);
        Assert.DoesNotContain("Project repositories", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissionChecklistDrawer_ShowcaseDisplaysStatusesWithoutLiveActions()
    {
        var html = await RenderIsolatedAsync<MissionChecklistDrawer>(new Dictionary<string, object?>
        {
            ["Snapshot"] = Workboard(),
            ["Expanded"] = true,
            ["Showcase"] = true,
            ["Clock"] = Now
        });

        // Every status is a BbBadge carrying its state token, so Done / Running / Needs you / To do read at a glance.
        foreach (var (state, status) in new[] { ("running", "Running"), ("needs-you", "Needs you"), ("done", "Done"), ("todo", "To do") })
            Assert.Contains($"noe-mstep__status\" data-state=\"{state}\">{status}</div>", html, StringComparison.Ordinal);
        Assert.DoesNotContain(">Approve</button>", html, StringComparison.Ordinal);
        Assert.DoesNotContain("href=\"/p/noe/t/", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task MissionChecklistDrawer_Collapsed_RendersOnlySlimProgressHeader()
    {
        var html = await RenderIsolatedAsync<MissionChecklistDrawer>(new Dictionary<string, object?> { ["Snapshot"] = Workboard() });

        AssertBlazorClean(html);
        Assert.Contains("aria-expanded=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("2/5 done", Text(html), StringComparison.Ordinal);
        Assert.DoesNotContain("noe-checklist__panel", html, StringComparison.Ordinal);
        // The header never truncates its summary: workers and needs-you are separate chips that wrap.
        Assert.Contains("noe-checklist__chip noe-num\" data-state=\"running\">", html, StringComparison.Ordinal);
        Assert.Matches("""noe-checklist__chip noe-num" data-state="needs-you">\s*<svg[^>]*data-icon="circle-alert"[^>]*>.*?</svg>1 needs you</div>""", html);
        Assert.Matches("""noe-checklist__chip noe-num" data-state="running">\s*<svg[^>]*><use href="[^"]*#icon-cpu""", html);
        Assert.Contains("aria-valuetext=\"2/5 done · 1 worker active · 1 needs you\"", Text(html), StringComparison.Ordinal);
    }

    [Fact]
    public void MissionChecklist_GroupsMissionsOrdersStepsAndSkipsArchived()
    {
        var view = NoeMissionChecklist.Build(Workboard());

        var mission = Assert.Single(view.Missions);
        Assert.Equal("Ship passkey login", mission.Title);
        Assert.Equal(["wi-1", "wi-2", "wi-3"], mission.Steps.Select(static s => s.WorkItemId));
        Assert.Equal(33, mission.ProgressPercent);
        Assert.Equal(["wi-4"], view.UpNext.Select(static s => s.WorkItemId));
        Assert.Equal(2, view.Completed.Count);
        Assert.Equal(5, view.TotalCount);
        Assert.Equal("2/5 done · 1 worker active · 1 needs you", view.Summary);
        Assert.Equal("✓", NoeMissionChecklist.Marker(WorkItemStatus.Done));
        Assert.Equal("▶", NoeMissionChecklist.Marker(WorkItemStatus.Running));
        Assert.Equal("!", NoeMissionChecklist.Marker(WorkItemStatus.NeedsYou));
        Assert.Equal(" ", NoeMissionChecklist.Marker(WorkItemStatus.Inbox));
        Assert.Equal("0/0 done · 0 workers active", NoeChecklistView.Empty.Summary);
    }

    // ------------------------------------------------------------------ voice composer

    [Fact]
    public async Task VoiceComposer_RendersThreeTiersInStrictOrder_WithModelAudioActive()
    {
        var html = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?>
        {
            ["Capabilities"] = new VoiceCapabilitiesDto(true, "openai", "gpt-5.5-audio", true, "whisper", 1_000_000, ["audio/webm"], VoiceInputTier.ModelAudio),
            ["BrowserSttAvailable"] = true
        });
        var text = Text(html);

        AssertBlazorClean(html);
        var model = text.IndexOf("Model Audio", StringComparison.Ordinal);
        var browser = text.IndexOf("Browser STT", StringComparison.Ordinal);
        var proxy = text.IndexOf("HomeLab Proxy", StringComparison.Ordinal);
        Assert.True(model >= 0 && model < browser && browser < proxy, "Tiers must render 1 → 2 → 3.");
        Assert.Contains("data-tier=\"model-audio\" data-active=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("data-tier=\"browser-stt\" data-active=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("role=\"switch\"", html, StringComparison.Ordinal);
        Assert.Contains("Auto-send voice", text, StringComparison.Ordinal);
        Assert.Matches(new Regex("class=\"[^\"]*\\bnoe-voice__mic\\b"), html);
        Assert.Contains("tap or hold", text, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-voice__meter\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-voice__timer noe-blz-mono\"", html, StringComparison.Ordinal);
        Assert.Contains(">Stop</button>", html.Replace("\n", string.Empty, StringComparison.Ordinal).Replace(" ", string.Empty, StringComparison.Ordinal)
            .Replace("<svg", " <svg", StringComparison.Ordinal), StringComparison.Ordinal);
        Assert.Contains("Steer", text, StringComparison.Ordinal);
        Assert.Contains("Compact", text, StringComparison.Ordinal);
        Assert.Contains("Enter</kbd> send", text, StringComparison.Ordinal);
        Assert.Contains("gpt-5.5-audio", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task VoiceComposer_FallsBackToBrowserSttThenHomeLabProxy()
    {
        var textOnly = new VoiceCapabilitiesDto(false, "anthropic", "claude-opus-5-5", true, "whisper", 1_000_000, ["audio/webm"], VoiceInputTier.HomeLabSttProxy);

        var browser = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?> { ["Capabilities"] = textOnly, ["BrowserSttAvailable"] = true });
        Assert.Contains("data-tier=\"browser-stt\" data-active=\"true\"", browser, StringComparison.Ordinal);

        var proxy = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?> { ["Capabilities"] = textOnly, ["BrowserSttAvailable"] = false });
        Assert.Contains("data-tier=\"homelab-proxy\" data-active=\"true\"", proxy, StringComparison.Ordinal);
        Assert.Contains("data-tier=\"model-audio\" data-active=\"false\" data-available=\"false\"", proxy, StringComparison.Ordinal);
        AssertBlazorClean(proxy);
    }

    [Fact]
    public async Task VoiceComposer_WithoutAnyTier_DisablesMicButStillRendersTextComposer()
    {
        var none = new VoiceCapabilitiesDto(false, null, null, false, null, 0, [], VoiceInputTier.Unavailable);
        var html = await RenderIsolatedAsync<VoiceComposer>(new Dictionary<string, object?> { ["Capabilities"] = none, ["BrowserSttAvailable"] = false });

        Assert.Contains("data-tier=\"unavailable\"", html, StringComparison.Ordinal);
        Assert.Contains("<textarea", html, StringComparison.Ordinal);
        Assert.Matches(new Regex("class=\"[^\"]*\\bnoe-voice__mic\\b[^\"]*\"[^>]*\\sdisabled"), html);
        Assert.Contains("data-icon=\"mic-off\"", html, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ Monaco

    [Fact]
    public async Task NoeMonacoEditor_RendersSelfHostedMonacoHostToolbarAndJetBrainsMonoFallback()
    {
        const string code = "public sealed record Passkey(string Id);";
        var html = await RenderIsolatedAsync<NoeMonacoEditor>(new Dictionary<string, object?>
        {
            ["Value"] = code,
            ["Language"] = "csharp",
            ["Path"] = "src/Auth/Passkey.cs"
        });

        AssertBlazorClean(html);
        Assert.Contains("data-noe-monaco=\"editor\"", html, StringComparison.Ordinal);
        Assert.Contains("data-language=\"csharp\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-monaco__host\"", html, StringComparison.Ordinal);
        Assert.Contains("src/Auth/Passkey.cs", html, StringComparison.Ordinal);
        Assert.Contains("<option value=\"csharp\" selected>C#</option>", Text(html), StringComparison.Ordinal);
        Assert.Contains("<option value=\"markdown\">Markdown</option>", html, StringComparison.Ordinal);
        Assert.Contains("<option value=\"razor\">Razor</option>", html, StringComparison.Ordinal);
        Assert.Contains("<option value=\"dockerfile\">Dockerfile</option>", html, StringComparison.Ordinal);
        Assert.Contains("Wrap", html, StringComparison.Ordinal);
        Assert.Contains("Ctrl S", html, StringComparison.Ordinal);
        Assert.Contains("data-dirty=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"language-csharp\"", html, StringComparison.Ordinal);
        Assert.Contains(code, Text(html), StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeMonacoDiffEditor_RendersSideBySideInlineToggleAndDiffStat()
    {
        var html = await RenderIsolatedAsync<NoeMonacoDiffEditor>(new Dictionary<string, object?>
        {
            ["Original"] = "# Title\nold",
            ["Modified"] = "# Title\nnew",
            ["Language"] = "markdown",
            ["Path"] = "README.md",
            ["Additions"] = 1,
            ["Deletions"] = 1
        });

        AssertBlazorClean(html);
        Assert.Contains("data-noe-monaco=\"diff\"", html, StringComparison.Ordinal);
        Assert.Contains("data-layout=\"side-by-side\"", html, StringComparison.Ordinal);
        Assert.Contains(">Side by side</button>", html, StringComparison.Ordinal);
        Assert.Contains(">Inline</button>", html, StringComparison.Ordinal);
        Assert.Contains("+1", Text(html), StringComparison.Ordinal);
        Assert.Contains("class=\"language-markdown\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task NoeMarkdownCodeView_HighlightsFencedCSharpAndMarkdownWithCopyAndOpenInMonaco()
    {
        const string markdown = "Here is the fix:\n\n```csharp\nvar x = 42;\n```\n\nAnd docs:\n\n```md\n# Heading\n```\n\n<script>alert(1)</script>";
        var html = await RenderIsolatedAsync<NoeMarkdownCodeView>(new Dictionary<string, object?> { ["Markdown"] = markdown });

        AssertBlazorClean(html);
        Assert.Contains("data-noe-colorize=\"csharp\"", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-colorize=\"markdown\"", html, StringComparison.Ordinal);
        Assert.Contains("var x = 42;", Text(html), StringComparison.Ordinal);
        Assert.Contains("Copy C# code", html, StringComparison.Ordinal);
        Assert.Contains("Open in Monaco", html, StringComparison.Ordinal);
        Assert.Contains("<p>Here is the fix:</p>", html, StringComparison.Ordinal);
        Assert.DoesNotContain("<script>", html, StringComparison.Ordinal);
    }

    [Fact]
    public void MarkdownSegments_SplitTopLevelFencesAndMapLanguages()
    {
        var segments = NoeMarkdownSegments.Split("intro\n\n```cs\nclass A {}\n```\n\n```bash\nls\n```\noutro");

        Assert.Equal(4, segments.Count);
        Assert.False(segments[0].IsCode);
        Assert.Equal(("csharp", "class A {}"), (segments[1].Language, segments[1].Code));
        Assert.Equal("shell", segments[2].Language);
        Assert.Contains("outro", segments[3].Html, StringComparison.Ordinal);
        Assert.Equal("dockerfile", NoeLanguages.FromPath("deploy/Dockerfile"));
        Assert.Equal("razor", NoeLanguages.FromPath("Pages/Home.razor"));
        Assert.Equal("markdown", NoeLanguages.FromPath("SKILL.md"));
    }

    // ------------------------------------------------------------------ soul, routines, skills

    /// <summary>Isolated render for components built from BbTabs / BbInput / BbAlertDialog, which need the Bb services.</summary>
    private static async Task<string> RenderIsolatedBlueprintAsync<TComponent>(IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        return await RenderAsync<TComponent>(provider, parameters);
    }

    [Fact]
    public async Task SoulRoutinesPanel_SoulSection_RendersMonacoMarkdownEditorsAndCapturedRulePills()
    {
        var html = await RenderIsolatedBlueprintAsync<SoulRoutinesPanel>(new Dictionary<string, object?>
        {
            ["Section"] = "soul",
            ["SoulSnapshot"] = Soul()
        });
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("SOUL.md", html, StringComparison.Ordinal);
        Assert.Contains("INSTRUCTIONS.md", html, StringComparison.Ordinal);
        Assert.Contains("data-language=\"markdown\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-soulpill\" data-trigger=\"always\"", html, StringComparison.Ordinal);
        Assert.Contains("class=\"noe-soulpill\" data-trigger=\"when\"", html, StringComparison.Ordinal);
        Assert.Contains("always run the tests before opening a PR", text, StringComparison.Ordinal);
        Assert.Contains("auto-captured", text, StringComparison.Ordinal);
        // Pin is an icon toggle (bookmark / bookmark-check) with aria-pressed and a name that says what it does.
        Assert.Matches("""aria-label="Unpin rule: [^"]+"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*aria-label="Unpin rule: """, html);
        Assert.Matches("""aria-label="Pin rule: [^"]+"[^>]*aria-pressed="false"|aria-pressed="false"[^>]*aria-label="Pin rule: """, html);
        Assert.Contains("data-icon=\"bookmark-check\"", html, StringComparison.Ordinal);
        Assert.Contains("Delete rule:", html, StringComparison.Ordinal);
        Assert.Contains("Add rule", text, StringComparison.Ordinal);
        // Rule toggles are BbSwitch controls; Soul / Instructions are BbTabs that keep both Monaco editors mounted.
        Assert.Matches("""role="switch" aria-checked="(true|false)"[^>]*aria-label="Enable rule: """, html);
        Assert.Contains("id=\"noe-soul-tab\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"noe-instructions-content\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SoulRoutinesPanel_RoutinesSection_RendersRunNowScheduleAndLearnedSkills()
    {
        var html = await RenderIsolatedBlueprintAsync<SoulRoutinesPanel>(new Dictionary<string, object?>
        {
            ["Section"] = "routines",
            ["RoutineItems"] = Routines(),
            ["SkillItems"] = Skills()
        });
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("Nightly dependency audit", text, StringComparison.Ordinal);
        Assert.Matches("""<code\b[^>]*\bclass="noe-blz-mono"[^>]*>0 3 \* \* \*</code>""", html);
        Assert.Contains("Run now", text, StringComparison.Ordinal);
        Assert.Contains("learns skills", text, StringComparison.Ordinal);
        Assert.Contains("flaky-test-triage", text, StringComparison.Ordinal);
        Assert.Contains("auto-learned", text, StringComparison.Ordinal);
        Assert.Contains("Edit SKILL.md", text, StringComparison.Ordinal);
    }

    // ------------------------------------------------------------------ teams & settings

    [Fact]
    public async Task TeamSwitcher_RendersCurrentTeamDefaultModelTeamListAndCreate()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        var html = await RenderAsync<TeamSwitcher>(h.Provider, new Dictionary<string, object?> { ["InitiallyOpen"] = true });
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("Karaziaki Lab", text, StringComparison.Ordinal);
        Assert.Contains("openai", text, StringComparison.Ordinal);
        Assert.Contains("gpt-5.5-audio", text, StringComparison.Ordinal);
        Assert.Contains("HomeLab Ops", text, StringComparison.Ordinal);
        Assert.Contains("aria-selected=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("New team name", html, StringComparison.Ordinal);
        Assert.Contains("href=\"/settings/team\"", html, StringComparison.Ordinal);
        // Icon-led panel: switch heading, settings row with a chevron, and sign-out outside the demo.
        Assert.Matches($"class=\"noe-team__heading\">{SvgIcon("arrow-left-right")}", html);
        Assert.Matches($"class=\"noe-team__menuitem\" href=\"/settings/team\"[^>]*>{SvgIcon("settings")}", html);
        Assert.Equal(!state.IsDemo, html.Contains("noe-team__signout", StringComparison.Ordinal));
    }

    [Fact]
    public async Task TeamSwitcher_Closed_RendersLabelledTriggerWithoutPanel()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        var html = await RenderAsync<TeamSwitcher>(h.Provider);

        AssertBlazorClean(html);
        Assert.Contains("aria-label=\"Team: Karaziaki Lab. Switch team\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-haspopup=\"true\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-expanded=\"false\"", html, StringComparison.Ordinal);
        Assert.Contains("data-open=\"false\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("New team name", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task ToastRegion_RendersToastsAsAlertsInsideOnePoliteLiveRegion()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        state.ShowToast("success", "Attached", "Repository api attached.", () => Task.CompletedTask);
        var html = await RenderAsync<NoeToastRegion>(h.Provider);
        var text = Text(html);

        AssertBlazorClean(html);
        Assert.Contains("role=\"status\" aria-live=\"polite\"", html, StringComparison.Ordinal);
        // The region announces; each toast must not add a second, assertive announcement.
        Assert.DoesNotContain("role=\"alert\"", html, StringComparison.Ordinal);
        Assert.Contains("data-kind=\"success\"", html, StringComparison.Ordinal);
        Assert.Contains("Attached", text, StringComparison.Ordinal);
        Assert.Contains("Repository api attached.", text, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Undo bot model change\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Dismiss\"", html, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("success", "circle-check")]
    [InlineData("warning", "triangle-alert")]
    [InlineData("error", "circle-x")]
    [InlineData("info", "info")]
    public async Task ToastRegion_LeadsEachToastWithItsStatusIconAndIconLedUndo(string kind, string icon)
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();
        state.ShowToast(kind, "Title", null, () => Task.CompletedTask);
        var html = await RenderAsync<NoeToastRegion>(h.Provider);

        Assert.Equal(icon, NoeToastRegion.IconFor(kind));
        Assert.Matches($"class=\"noe-blz-toast__icon\" aria-hidden=\"true\">{SvgIcon(icon)}", html);
        Assert.Matches($"noe-blz-toast__action[^>]*>[\\s\\S]*?{Icon("undo-2")}", html);
    }

    /// <summary>Matches a NoeIcon by name whether it renders from the sprite (<c>#icon-x</c>) or inline (<c>data-icon</c>).</summary>
    private static string Icon(string name) => $"(?:data-icon=\"{Regex.Escape(name)}\"|#icon-{Regex.Escape(name)}\")";

    /// <summary>An <c>&lt;svg&gt;</c> start tag that draws <paramref name="name"/> (inline attribute or sprite <c>&lt;use&gt;</c>).</summary>
    private static string SvgIcon(string name) => $"<svg [^>]*(?:>\\s*<use [^>]*)?{Icon(name)}";

    [Fact]
    public void InboxProject_StatusAndThreadIconsFollowAppConventions()
    {
        Assert.Equal(new InboxProject.RailStatus("working", "loader-circle", "Working"), InboxProject.StatusIcon(ThreadStatus.Working));
        Assert.Equal(new InboxProject.RailStatus("waiting", "circle-alert", "Waiting"), InboxProject.StatusIcon(ThreadStatus.Waiting));
        Assert.Equal(new InboxProject.RailStatus("failed", "circle-x", "Failed"), InboxProject.StatusIcon(ThreadStatus.Failed));
        static ProjectThreadTreeNode Node(ThreadKind kind) =>
            new(new ThreadId("thr-x"), null, "x", kind, ThreadStatus.Idle, 1, null, null, [], 0, DateTimeOffset.UnixEpoch, []);
        Assert.Equal("message-square", InboxProject.ThreadIcon(Node(ThreadKind.Side)));
        foreach (var kind in new[] { ThreadKind.Specialist, ThreadKind.Subagent, ThreadKind.Fork })
            Assert.Equal("git-branch", InboxProject.ThreadIcon(Node(kind)));
    }

    [Fact]
    public async Task MainLayout_RailRowsAndTeamSwitcherAreIconLed()
    {
        await using var h = CreateHarness(route: "/p/noe");
        var html = await RenderAsync<MainLayout>(h.Provider, new Dictionary<string, object?>
        {
            ["Body"] = (RenderFragment)(b => b.AddMarkupContent(0, "<p>body</p>"))
        });

        // Inbox is one icon row that carries the open-request count; the "+ New" project action keeps a visible label.
        Assert.Matches($"class=\"noe-rail-row noe-rail-inbox[^\"]*\"[^>]*>{SvgIcon("inbox")}", html);
        Assert.Matches("noe-rail-inbox[\\s\\S]*?noe-inbox-count[\\s\\S]*?requests? needs? you", html);
        Assert.DoesNotContain("noe-rail-needs", html, StringComparison.Ordinal);
        Assert.Matches("aria-label=\"New multi-repo project\"[^>]*>[\\s\\S]*?<span class=\"noe-rail-add__label\">New</span>", html);
        // Project rows expand with a chevron icon; the team switcher uses chevrons-up-down.
        Assert.Contains("noe-rail-chevron", html, StringComparison.Ordinal);
        Assert.Contains("data-icon=\"chevron-right\"", html, StringComparison.Ordinal);
        Assert.Matches($"noe-team__current[^>]*>[\\s\\S]*?{Icon("chevrons-up-down")}", html);
        // Mobile bar icon buttons carry tooltips as well as labels.
        Assert.Contains("Search and commands", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SettingsHub_TeamTab_RendersIsolatedSubscriptionsModelsAndDefaults()
    {
        await using var h = CreateHarness(route: "/settings/team");
        var html = await RenderAsync<SettingsHub>(h.Provider, new Dictionary<string, object?> { ["Tab"] = "team" });
        var text = Text(html);

        AssertBlazorClean(html);
        foreach (var tab in new[] { "Models", "Voice", "Repositories", "Vault", "Preferences", "Skills", "MCP", "Members & Shares" })
            Assert.Contains(tab, text, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Codex CLI\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Claude Code CLI\"", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Antigravity CLI\"", html, StringComparison.Ordinal);
        Assert.Contains("Sign in with Google", text, StringComparison.Ordinal);
        Assert.Contains("OpenAI (team key)", text, StringComparison.Ordinal);
        Assert.Contains("API key", text, StringComparison.Ordinal);
        Assert.Contains("OpenAI-compatible URL", text, StringComparison.Ordinal);
        Assert.Contains("https://llm.homelab/v1", text, StringComparison.Ordinal);
        Assert.Contains("Claude Code CLI", text, StringComparison.Ordinal);
        Assert.Contains("sk-…9f2c", text, StringComparison.Ordinal);
        Assert.Contains("audio input", text, StringComparison.Ordinal);
        Assert.Contains("Bot default", text, StringComparison.Ordinal);
        Assert.Contains("Coding default", text, StringComparison.Ordinal);
        Assert.Contains("Compaction default", text, StringComparison.Ordinal);
        Assert.Contains("Create team", text, StringComparison.Ordinal);
        Assert.DoesNotContain("DecryptedSecret", html, StringComparison.Ordinal);
        Assert.Contains("Applies to everyone in Karaziaki Lab.", text, StringComparison.Ordinal);
        Assert.Contains("Karaziaki Lab</span>", text, StringComparison.Ordinal);
        Assert.Contains("data-role=\"owner\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-empty=", html, StringComparison.Ordinal);
        Assert.Contains("Save defaults", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SettingsHub_VoiceTab_RendersOneTwoThreeOrderAndProxyTest()
    {
        await using var h = CreateHarness(route: "/settings/voice");
        var html = await RenderAsync<SettingsHub>(h.Provider, new Dictionary<string, object?> { ["Tab"] = "voice" });
        var text = Text(html);

        AssertBlazorClean(html);
        var model = text.IndexOf("Model audio", StringComparison.Ordinal);
        var browser = text.IndexOf("Browser speech recognition", StringComparison.Ordinal);
        var proxy = text.IndexOf("HomeLab speech proxy", StringComparison.Ordinal);
        Assert.True(model >= 0 && model < browser && browser < proxy);
        Assert.Contains("Test connection", text, StringComparison.Ordinal);
        Assert.Contains("whisper-large-v3", text, StringComparison.Ordinal);
        Assert.Contains("data-tier=\"model-audio\" data-available=\"true\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task SettingsHub_MembersAndVaultTabs_RenderFromLiveProjections()
    {
        await using var h = CreateHarness();
        var members = await RenderAsync<SettingsHub>(h.Provider, new Dictionary<string, object?> { ["Tab"] = "members" });
        var vault = await RenderAsync<SettingsHub>(h.Provider, new Dictionary<string, object?> { ["Tab"] = "vault" });

        AssertBlazorClean(members);
        AssertBlazorClean(vault);
        Assert.Contains("Shares", Text(members), StringComparison.Ordinal);
        Assert.Contains("Secret values are never displayed", Text(vault), StringComparison.Ordinal);
    }

    [Fact]
    public async Task OperationalPages_RenderSandboxesAndAuditWithoutDatastar()
    {
        await using var h = CreateHarness();
        var sandboxes = await RenderAsync<OperationalPages>(h.Provider, new Dictionary<string, object?> { ["Section"] = "sandboxes" });
        var audit = await RenderAsync<OperationalPages>(h.Provider, new Dictionary<string, object?> { ["Section"] = "audit" });
        var onboarding = await RenderAsync<OperationalPages>(h.Provider, new Dictionary<string, object?> { ["Section"] = "onboarding" });

        AssertBlazorClean(sandboxes);
        AssertBlazorClean(audit);
        AssertBlazorClean(onboarding);
        Assert.Contains("<h2 class=\"noe-section__title\">Sandboxes</h2>", sandboxes, StringComparison.Ordinal);
        Assert.Contains("<table", sandboxes, StringComparison.Ordinal);
        Assert.Contains("<h2 class=\"noe-section__title\">Audit</h2>", audit, StringComparison.Ordinal);
        Assert.Contains("Golden sandbox image", Text(onboarding), StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("/analytics", "Analytics", "Estimated cost")]
    [InlineData("/events", "Events", "Recent events")]
    [InlineData("/audit", "Audit", "Outcome")]
    [InlineData("/recoverability", "Recoverability", "Backups")]
    [InlineData("/sandboxes", "Sandboxes", "Readiness")]
    [InlineData("/onboarding", "Onboarding", "Golden sandbox image")]
    public async Task OperationalPages_RenderLegacyRouteAndEmbeddedSettingsSection(string route, string title, string content)
    {
        await using var h = CreateHarness(route: route);
        var page = await RenderAsync<OperationalPages>(h.Provider);
        var section = await RenderAsync<OperationalPages>(h.Provider,
            new Dictionary<string, object?> { ["Section"] = route[1..] });

        Assert.Contains($"<h1 class=\"noe-page__title\">{title}</h1>", page, StringComparison.Ordinal);
        Assert.Contains($"<h2 class=\"noe-section__title\">{title}</h2>", section, StringComparison.Ordinal);
        Assert.DoesNotContain("<h1", section, StringComparison.Ordinal);
        Assert.Contains(content, Text(page), StringComparison.Ordinal);
        Assert.Contains(content, Text(section), StringComparison.Ordinal);
    }

    [Fact]
    public async Task OperationalPages_DemoAnalyticsHasRefreshChartAndOnboardingProgress()
    {
        await using var h = CreateHarness(route: "/analytics");
        var analytics = await RenderAsync<OperationalPages>(h.Provider);

        // Demo analytics cover a fixed sample window, so the usage period filter is hidden.
        Assert.Contains("aria-busy=\"false\"", analytics, StringComparison.Ordinal);
        Assert.Contains("Demo data", analytics, StringComparison.Ordinal);
        Assert.DoesNotContain("aria-label=\"Usage period\"", analytics, StringComparison.Ordinal);
        Assert.Matches(@"<button[^>]*noe-ops__refresh[^>]*>", analytics);
        Assert.Contains("class=\"noe-cost\"", analytics, StringComparison.Ordinal);

        var onboarding = await RenderAsync<OperationalPages>(h.Provider,
            new Dictionary<string, object?> { ["Section"] = "onboarding" });
        Assert.Contains("aria-label=\"Onboarding progress\"", onboarding, StringComparison.Ordinal);
        Assert.Equal(6, Regex.Count(onboarding, "class=\"noe-ops__step\""));
    }

    [Fact]
    public async Task OperationalPages_AwaitsLiveOnboardingReadiness()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddSingleton<INoeRuntimeReadinessProvider>(new AsyncReadinessProvider());
        services.AddBlueprintTestServices();
        await using var provider = services.BuildServiceProvider();
        var html = await RenderAsync<OperationalPages>(provider,
            new Dictionary<string, object?> { ["Section"] = "onboarding" });

        Assert.Contains("Golden sandbox image</strong><span class=\"noe-ops__hint\">Ready", html, StringComparison.Ordinal);
    }

    private sealed class AsyncReadinessProvider : INoeRuntimeReadinessProvider
    {
        public async Task<LiveRuntimeReadiness> CheckAsync(CancellationToken ct)
        {
            await Task.Yield();
            ct.ThrowIfCancellationRequested();
            return new(new(GoldenImage: true), false, "");
        }
    }

    // ------------------------------------------------------------------ state & realtime

    [Fact]
    public async Task NoeAppState_AppliesRealtimeEventsAndRaisesChanges()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));
        var changes = new List<NoeStateChange>();
        state.Changed += changes.Add;

        NoeRealtimeEvent Evt(long seq, string name, string json) =>
            new(seq, name, SeededIds.Workspace, SeededIds.ProjectNoe, SeededIds.ThreadNoeBot, json, Now);

        state.ApplyRealtimeEvent(Evt(1, "token.delta", """{"blockId":"blk-live","delta":"Hello "}"""));
        state.ApplyRealtimeEvent(Evt(2, "token.delta", """{"blockId":"blk-live","delta":"world"}"""));
        var live = Assert.Single(state.Stream, e => e.EntryId == "blk-live");
        Assert.Equal("Hello world", live.ContentMarkdown);
        Assert.True(live.IsStreaming);

        state.ApplyRealtimeEvent(Evt(3, "message.completed", """{"blockId":"blk-live","contentMarkdown":"Hello world!"}"""));
        Assert.False(state.Stream.Single(e => e.EntryId == "blk-live").IsStreaming);

        state.ApplyRealtimeEvent(Evt(4, "work_item.heartbeat", """{"workItemId":"wi-2","line":"dotnet test · 179/180 passing"}"""));
        Assert.Equal("dotnet test · 179/180 passing", state.Workboard!.Items.Single(i => i.WorkItemId == "wi-2").LiveStatusLine);

        state.ApplyRealtimeEvent(Evt(5, "work_item.updated", """{"workItemId":"wi-2","status":"done"}"""));
        Assert.Equal(WorkItemStatus.Done, state.Workboard!.Items.Single(i => i.WorkItemId == "wi-2").Status);
        Assert.Contains(state.Stream, e => e.Kind == NoeStreamEntryKind.WorkerPulse);
        Assert.Equal(3, state.Checklist.DoneCount);

        state.ApplyRealtimeEvent(Evt(6, "bot.soul.captured", """{"ruleId":"rule-9","ruleText":"sempre rode os testes","triggerPhrase":"sempre"}"""));
        Assert.Contains(state.Stream, e => e.Kind == NoeStreamEntryKind.SoulCapture && e.Rule!.RuleId == "rule-9");

        state.ApplyRealtimeEvent(Evt(7, "needs_you", """{"count":4}"""));
        Assert.Equal(4, state.NeedsYouCount);

        // Events for another workspace are ignored.
        state.ApplyRealtimeEvent(new NoeRealtimeEvent(8, "needs_you", SecondTeam, null, null, """{"count":99}""", Now));
        Assert.Equal(4, state.NeedsYouCount);

        Assert.Contains(changes, c => c.Area == NoeStateArea.Stream);
        Assert.Contains(changes, c => c.Area == NoeStateArea.Workboard);
        Assert.Contains(changes, c => c.Area == NoeStateArea.NeedsYou);
    }

    [Fact]
    public async Task NoeAppState_SendMessage_AppendsUserMessageAndCapturesSoulRule()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.FocusProjectAsync("noe");

        var result = await state.SendMessageAsync("always run the tests before opening a PR", voiceTier: "Browser STT");

        Assert.True(result.Accepted);
        Assert.Contains(state.Stream, e => e.IsUser && e.ContentMarkdown == "always run the tests before opening a PR" && e.VoiceTier == "Browser STT");
        Assert.Contains(state.Stream, e => e.Kind == NoeStreamEntryKind.SoulCapture && e.Rule!.RuleId == "rule-1");
        await h.Intel.Received(1).InspectAndCaptureFromMessageAsync(Viewer, SeededIds.ProjectNoe, "always run the tests before opening a PR", Arg.Any<CancellationToken>());
    }

    [Fact]
    public async Task NoeAppState_DegradesGracefullyWithoutAnyServices()
    {
        var services = new ServiceCollection().BuildServiceProvider();
        await using var state = new NoeAppState(services);

        await state.EnsureInitializedAsync();

        Assert.Null(state.Viewer);
        Assert.Empty(state.Projects);
        Assert.False(await state.FocusProjectAsync("noe"));
        Assert.False((await state.SendMessageAsync("hi")).Accepted);
        Assert.Same(NoeChecklistView.Empty, state.Checklist);
    }

    [Fact]
    public async Task NoeAppState_SwitchTeam_ChangesViewerWorkspaceAndCurrentTeam()
    {
        await using var h = CreateHarness();
        var state = h.Provider.GetRequiredService<NoeAppState>();
        await state.EnsureInitializedAsync();

        await state.SwitchTeamAsync(SecondTeam);

        Assert.Equal(SecondTeam, state.Viewer!.WorkspaceId);
        Assert.Equal(WorkspaceRole.Collaborator, state.Viewer.Role);
        Assert.Equal(SecondTeam, state.CurrentTeam!.TeamId);
    }

    // ------------------------------------------------------------------ static assets & host document

    [Fact]
    public void AppDocument_LoadsBlazorFontsStylesManifestModulesAndReconnectModal_ZeroDatastar()
    {
        var app = File.ReadAllText(Path.Combine(RepoRoot(), "src", "Noe.Web", "Blazor", "App.razor"));

        Assert.DoesNotMatch(DatastarPattern(), app);
        Assert.Contains("data-theme=\"oled\"", app, StringComparison.Ordinal);
        Assert.Contains("instrument-sans-latin-wght-normal.woff2\" as=\"font\"", app, StringComparison.Ordinal);
        Assert.Contains("jetbrains-mono-latin-wght-normal.woff2\" as=\"font\"", app, StringComparison.Ordinal);
        Assert.Contains("<Noe.Web.Assets.NoeStylesheets />", app, StringComparison.Ordinal);
        Assert.Contains("<link rel=\"manifest\" href=\"/manifest.webmanifest\" />", app, StringComparison.Ordinal);
        Assert.Contains("<link rel=\"apple-touch-icon\" sizes=\"180x180\" href=\"/icons/apple-touch-icon.png\" />", app, StringComparison.Ordinal);
        Assert.Contains("<meta name=\"apple-mobile-web-app-capable\" content=\"yes\" />", app, StringComparison.Ordinal);
        Assert.Contains("<meta name=\"mobile-web-app-capable\" content=\"yes\" />", app, StringComparison.Ordinal);
        Assert.Contains("href=\"/favicon.ico\"", app, StringComparison.Ordinal);
        Assert.Contains("<meta name=\"noe-build-version\" content=\"@BuildVersion\" />", app, StringComparison.Ordinal);
        Assert.Contains("<script src=\"_framework/blazor.web.js\" autostart=\"false\"></script>", app, StringComparison.Ordinal);
        foreach (var module in new[] { "noe-ui", "noe-monaco", "noe-voice", "noe-terminal" })
            Assert.Contains($"<script type=\"module\" src=\"/js/{module}.js\"></script>", app, StringComparison.Ordinal);
        Assert.Contains("@rendermode=\"InteractiveServer\"", app, StringComparison.Ordinal);
        Assert.Contains("id=\"components-reconnect-modal\"", app, StringComparison.Ordinal);
        Assert.Contains("Updating to new version…", app, StringComparison.Ordinal);
        Assert.False(string.IsNullOrWhiteSpace(NoeBuildInfo.Version));
    }

    [Fact]
    public void JsModules_SelfHostMonacoThemesTerminalAndVersionWatcher_ZeroDatastar()
    {
        var js = Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "js");
        var monaco = File.ReadAllText(Path.Combine(js, "noe-monaco.js"));
        var ui = File.ReadAllText(Path.Combine(js, "noe-ui.js"));
        var terminal = File.ReadAllText(Path.Combine(js, "noe-terminal.js"));

        foreach (var source in new[] { monaco, ui, terminal })
        {
            Assert.DoesNotMatch(DatastarPattern(), source);
            Assert.DoesNotContain("cdn.", source, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("unpkg", source, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("jsdelivr", source, StringComparison.OrdinalIgnoreCase);
        }

        Assert.Contains("const VS_BASE = \"/vendor/monaco/vs\";", monaco, StringComparison.Ordinal);
        Assert.Contains("amdRequire.config({ paths: { vs: VS_BASE } })", monaco, StringComparison.Ordinal);
        Assert.Contains("window.MonacoEnvironment", monaco, StringComparison.Ordinal);
        Assert.Contains("\"noe-oled\"", monaco, StringComparison.Ordinal);
        Assert.DoesNotContain("\"noe-light\"", monaco, StringComparison.Ordinal);
        Assert.Contains("JetBrains Mono", monaco, StringComparison.Ordinal);
        Assert.Contains("createDiffEditor", monaco, StringComparison.Ordinal);
        Assert.Contains("colorize(", monaco, StringComparison.Ordinal);
        Assert.Contains("KeyCode.KeyS", monaco, StringComparison.Ordinal);
        Assert.Contains("ResizeObserver", monaco, StringComparison.Ordinal);
        Assert.True(File.Exists(Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "vendor", "monaco", "vs", "loader.js")));

        Assert.Contains("\"/cmd/pty/tickets\"", terminal, StringComparison.Ordinal);
        Assert.Contains("/ws/pty/", terminal, StringComparison.Ordinal);
        Assert.Contains("type: \"resize\"", terminal, StringComparison.Ordinal);

        Assert.Contains("\"/_noe/version\"", ui, StringComparison.Ordinal);
        Assert.Contains("cache: \"no-store\"", ui, StringComparison.Ordinal);
        Assert.Contains("visibilitychange", ui, StringComparison.Ordinal);
        Assert.Contains("VERSION_POLL_MS = 60_000", ui, StringComparison.Ordinal);
        Assert.Contains("sessionStorage", ui, StringComparison.Ordinal);
        Assert.Contains("location.reload()", ui, StringComparison.Ordinal);
        Assert.Contains("serviceWorker.register(\"/sw.js\"", ui, StringComparison.Ordinal);
        Assert.Contains("controllerchange", ui, StringComparison.Ordinal);
        Assert.Contains("components-reconnect-state-changed", ui, StringComparison.Ordinal);
        Assert.Contains("\"/js/noe-voice.js\"", ui, StringComparison.Ordinal);
    }

    [Fact]
    public void BlazorCss_ExtendsTokensWithJetBrainsMonoTouchTargetsAndNoViolet()
    {
        var css = File.ReadAllText(Path.Combine(RepoRoot(), "src", "Noe.Web", "wwwroot", "css", "blazor-app.css"));

        Assert.Contains("var(--noe-font-mono)", css, StringComparison.Ordinal);
        Assert.Contains("min-height: 44px", css, StringComparison.Ordinal);
        Assert.Contains("#components-reconnect-modal", css, StringComparison.Ordinal);
        Assert.DoesNotContain("[data-theme=\"light\"]", css, StringComparison.Ordinal);
        Assert.DoesNotContain("kanban", css, StringComparison.OrdinalIgnoreCase);
        foreach (Match match in Regex.Matches(css, "#([0-9a-fA-F]{6})\\b"))
            Assert.False(NoeUiFormat.IsBannedViolet(match.Groups[1].Value), $"Violet color #{match.Groups[1].Value} is banned.");

        Assert.Equal("var(--noe-accent)", NoeUiFormat.SafeAccent("#7c5cff"));
        Assert.Equal("var(--noe-accent)", NoeUiFormat.SafeAccent("#e879f9"));
        Assert.Equal("var(--noe-accent)", NoeUiFormat.SafeAccent("#8b5cf6"));
        Assert.Equal("#22d3ee", NoeUiFormat.SafeAccent("#22D3EE"));
        Assert.Equal("#3d9cff", NoeUiFormat.SafeAccent("#3d9cff"));
        Assert.Equal("#0960bd", NoeUiFormat.SafeAccent("#0960bd"));
        Assert.Equal("#888888", NoeUiFormat.SafeAccent("#888888"));
        Assert.Equal("var(--noe-accent)", NoeUiFormat.SafeAccent("red;background:url(x)"));
    }

    [Fact]
    public void SoulTriggers_DetectEnglishAndPortugueseRulePhrases()
    {
        Assert.Equal("always", NoeSoulTriggers.Detect("Always run the tests."));
        Assert.Equal("when", NoeSoulTriggers.Detect("Nice work. When a migration drops data, ask me first"));
        Assert.Equal("sempre", NoeSoulTriggers.Detect("sempre rode os testes"));
        Assert.Equal("quando", NoeSoulTriggers.Detect("Quando falhar, me avise"));
        Assert.Null(NoeSoulTriggers.Detect("Please fix the login bug"));
    }
}
