using System.Net;
using Microsoft.AspNetCore.Components;
using Microsoft.AspNetCore.Components.Web;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor;
using Noe.Web.Blazor.Components;
using Noe.Web.Blazor.Pages;
using Noe.Web.Blazor.State;
using Noe.Web.Projections;

namespace Noe.Web.Tests.Blazor;

public sealed class ProjectGitPanelRenderTests
{
    private sealed class TestNavigationManager : NavigationManager
    {
        public TestNavigationManager(string relativeUri) =>
            Initialize("http://localhost/", "http://localhost/" + relativeUri.TrimStart('/'));

        protected override void NavigateToCore(string uri, NavigationOptions options) => Uri = ToAbsoluteUri(uri).ToString();
    }

    private sealed class FakeGit : INoeProjectGitService
    {
        public List<string> Calls { get; } = [];

        public NoeGitStatus Status { get; set; } = new("api", null, "feature/panel", "0123456789abcdef", "main", "origin/feature/panel", 2, 0, true,
        [
            new NoeGitChange("src/App.cs", null, NoeGitChangeKind.Modified, '.', 'M', 3, 1),
            new NoeGitChange("docs/new.md", null, NoeGitChangeKind.Untracked, '?', '?')
        ]);

        public Task<IReadOnlyList<NoeGitRepository>> ListRepositoriesAsync(ViewerContext viewer, ProjectId projectId, CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<NoeGitRepository>>([new("api", "main", true, true), new("web", "main", false, true)]);

        public Task<NoeGitStatus?> GetStatusAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, CancellationToken ct = default)
        {
            Calls.Add($"status:{target.Repo}");
            return Task.FromResult<NoeGitStatus?>(Status);
        }

        public Task<NoeGitFileDiff?> GetFileDiffAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, string path,
            CancellationToken ct = default)
        {
            Calls.Add($"diff:{path}");
            return Task.FromResult<NoeGitFileDiff?>(new(path, "class App {}\n", "class App { int X; }\n", "@@ -1 +1 @@\n-class App {}\n+class App { int X; }\n"));
        }

        public Task<IReadOnlyList<NoeGitBranch>> ListBranchesAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target,
            CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<NoeGitBranch>>([new("feature/panel", "origin/feature/panel", true, false), new("main", "origin/main", false, true)]);

        public Task<IReadOnlyList<NoeGitWorktree>> ListWorktreesAsync(ViewerContext viewer, ProjectId projectId, string repo,
            CancellationToken ct = default) =>
            Task.FromResult<IReadOnlyList<NoeGitWorktree>>([new("wt-main", "api", "feature/panel", "0123456", true, false), new("wt-1", "fix-it", "noe/fix-it", "0123456", false, true)]);

        public Task<NoeGitActionResult> RunAsync(ViewerContext viewer, ProjectId projectId, NoeGitActionRequest request, CancellationToken ct = default)
        {
            Calls.Add($"run:{request.Action}");
            return Task.FromResult(NoeGitActionResult.Success("ok"));
        }
    }

    private static ServiceProvider CreateServices(FakeGit? git)
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.AddNoeWebCore(o =>
        {
            o.AllowAnonymousLocalViewer = true;
            o.LocalWorkspaceId = SeededIds.Workspace.Value;
            o.LocalUserId = SeededIds.UserMario.Value;
        });
        services.AddNoeSeededProjections();
        services.AddSingleton<INoeRichProjectionReader>(static sp => sp.GetRequiredService<SeededNoeProjectionReader>());
        services.AddSingleton<NavigationManager>(new TestNavigationManager("/p/noe"));
        services.AddNoeBlazorUi().AddBlueprintTestServices();
        if (git is not null)
            services.AddSingleton<INoeProjectGitService>(git);
        return services.BuildServiceProvider();
    }

    private static async Task<string> RenderAsync<TComponent>(IServiceProvider services, IReadOnlyDictionary<string, object?>? parameters = null)
        where TComponent : IComponent
    {
        await using var renderer = new HtmlRenderer(services, services.GetRequiredService<ILoggerFactory>());
        return await renderer.Dispatcher.InvokeAsync(async () =>
        {
            var view = parameters is null ? ParameterView.Empty : ParameterView.FromDictionary(new Dictionary<string, object?>(parameters));
            var root = await renderer.RenderComponentAsync<TComponent>(view);
            return root.ToHtmlString();
        });
    }

    [Fact]
    public async Task DiffsTab_WithGitService_RendersRealGitPanelAboveSeededReviewDiffs()
    {
        var git = new FakeGit();
        await using var services = CreateServices(git);
        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));
        state.OpenSidePane(NoeSidePaneTab.Diffs);

        var html = await RenderAsync<ProjectBot>(services, new Dictionary<string, object?> { ["Slug"] = "noe" });
        var text = WebUtility.HtmlDecode(html);

        Assert.Contains("data-noe-git-panel", html, StringComparison.Ordinal);
        Assert.Contains("data-tab=\"diffs\"", html, StringComparison.Ordinal);
        // Toolbar: repo picker, current branch, tracking info and sync actions.
        Assert.Contains("aria-label=\"Repository\"", html, StringComparison.Ordinal);
        Assert.Contains("origin/feature/panel", text, StringComparison.Ordinal);
        // Ahead count: a badge that carries the arrow-up icon and names the count for screen readers.
        Assert.Matches(@"aria-label=""2 ahead""[^>]*>\s*<svg[^>]*>\s*<use href=""[^""]*#icon-arrow-up""></use></svg>2", html);
        Assert.Contains("data-noe-git-action=\"push\"", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-git-action=\"pull\"", html, StringComparison.Ordinal);
        // Changed files with stage toggles; first file's patch-backed diff loads automatically.
        Assert.Contains("App.cs", text, StringComparison.Ordinal);
        Assert.Contains("new.md", text, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Stage src/App.cs\"", html, StringComparison.Ordinal);
        Assert.Contains("data-noe-git-diff", html, StringComparison.Ordinal);
        Assert.Contains("diff:src/App.cs", git.Calls);
        // Nothing staged: commit is disabled with a reason; branches and worktrees sections exist.
        Assert.Contains("Stage changes before committing.", text, StringComparison.Ordinal);
        Assert.Contains("data-noe-git-branches", html, StringComparison.Ordinal);
        Assert.Contains("fix-it", text, StringComparison.Ordinal);
        Assert.DoesNotContain(git.Calls, static c => c.StartsWith("run:", StringComparison.Ordinal));
        // The existing seeded review diff editor still renders below.
        Assert.Contains("Review diffs", text, StringComparison.Ordinal);
        Assert.Contains("TopicConnectionManager.cs", text, StringComparison.Ordinal);
    }

    [Fact]
    public async Task DiffsTab_WithoutGitService_KeepsSeededDiffEditorOnly()
    {
        await using var services = CreateServices(git: null);
        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));
        state.OpenSidePane(NoeSidePaneTab.Diffs);

        var html = await RenderAsync<ProjectBot>(services, new Dictionary<string, object?> { ["Slug"] = "noe" });

        Assert.DoesNotContain("data-noe-git-panel", html, StringComparison.Ordinal);
        Assert.DoesNotContain("Review diffs", html, StringComparison.Ordinal);
        Assert.Contains("TopicConnectionManager.cs", WebUtility.HtmlDecode(html), StringComparison.Ordinal);
    }

    [Fact]
    public async Task GitPanel_UsesTheDevtoolsIconConventions()
    {
        var git = new FakeGit();
        git.Status = git.Status with { Behind = 1 };
        await using var services = CreateServices(git);
        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));

        var html = await RenderAsync<ProjectGitPanel>(services);

        // Branch header: git-branch tile, ahead/behind arrows.
        Assert.Contains("data-noe-git-head", html, StringComparison.Ordinal);
        Assert.Matches(@"aria-label=""1 behind""[^>]*>\s*<svg[^>]*data-icon=""arrow-down""", html);
        // File rows lead with their status icon in the diff colours and end with a + (stage) icon button.
        Assert.Matches(@"class=""noe-dt-marker noe-git__kind"" data-kind=""modified""[^>]*>\s*<svg[^>]*data-icon=""file-pen""", html);
        Assert.Matches(@"class=""noe-dt-marker noe-git__kind"" data-kind=""untracked""[^>]*>\s*<svg[^>]*data-icon=""file-plus""", html);
        Assert.Matches(@"aria-label=""Stage src/App.cs""[^>]*>\s*<svg[^>]*><use href=""[^""]*#icon-plus""", html);
        // Sync and commit actions carry their icons.
        Assert.Matches(@"data-noe-git-action=""fetch""[^>]*>\s*<svg[^>]*><use href=""[^""]*#icon-refresh-cw""", html);
        Assert.Matches(@"data-noe-git-action=""pull""[^>]*>\s*<svg[^>]*data-icon=""download""", html);
        Assert.Matches(@"data-noe-git-action=""push""[^>]*>\s*<svg[^>]*data-icon=""upload""", html);
        Assert.Matches(@"data-noe-git-action=""stageall""[^>]*>\s*<svg[^>]*><use href=""[^""]*#icon-plus""", html);
        Assert.Contains("data-icon=\"git-commit-horizontal\"", html, StringComparison.Ordinal);
        // Branch and worktree lists: icon rows, a switch action per branch, whole-row worktree buttons with a chevron.
        Assert.Contains("data-noe-git-branchlist", html, StringComparison.Ordinal);
        Assert.Contains("aria-label=\"Switch to main\"", html, StringComparison.Ordinal);
        Assert.Matches(@"aria-label=""Open worktree fix-it""[\s\S]*?data-icon=""chevron-right""", html);
    }

    [Theory]
    [InlineData(NoeGitChangeKind.Modified, "file-pen")]
    [InlineData(NoeGitChangeKind.Added, "file-plus")]
    [InlineData(NoeGitChangeKind.Untracked, "file-plus")]
    [InlineData(NoeGitChangeKind.Deleted, "file-minus")]
    [InlineData(NoeGitChangeKind.Renamed, "file-symlink")]
    [InlineData(NoeGitChangeKind.Conflicted, "file-warning")]
    public void ChangeKinds_MapToOneFileStatusIcon(NoeGitChangeKind kind, string icon) =>
        Assert.Equal(icon, DevtoolsIcons.ForChange(kind));

    [Fact]
    public async Task CleanTreeShowsCleanStateAndExplainsDisabledPush()
    {
        var git = new FakeGit();
        git.Status = git.Status with { Changes = [], Ahead = 0 };
        await using var services = CreateServices(git);
        var state = services.GetRequiredService<NoeAppState>();
        Assert.True(await state.FocusProjectAsync("noe"));

        var html = await RenderAsync<ProjectGitPanel>(services);
        Assert.Contains("data-noe-git-clean", html, StringComparison.Ordinal);
        Assert.Contains("No local commits to push.", WebUtility.HtmlDecode(html), StringComparison.Ordinal);
    }
}
