using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.UnitTests.Host;

public sealed class BotAutoDeployTests
{
    private static readonly CancellationToken Ct = CancellationToken.None;

    [Fact]
    public async Task OwnerPublishesTheWorktreeAndNeverTouchesTheSharedCheckout()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        // Left behind by someone else. It used to block every later publication.
        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt"), "local edit");

        await using (var run = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync()))
        {
            Assert.NotEqual(fixture.Checkout, run.WorkDirectory);
            Assert.Equal("original", await File.ReadAllTextAsync(Path.Combine(run.WorkDirectory, "unrelated.txt")));
            await File.WriteAllTextAsync(Path.Combine(run.WorkDirectory, "requested.txt"), "bot edit");
            await File.WriteAllTextAsync(Path.Combine(run.WorkDirectory, "added.txt"), "new file");

            var result = await run.PublishAsync("Say what changed", [], Ct);
            Assert.False(result.IsError, result.Message);
            Assert.Equal((await fixture.GitAsync(fixture.Origin, "rev-parse", "main")).Trim(), result.Revision);
        }

        Assert.Equal("bot edit", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
        Assert.Equal("new file", await fixture.GitAsync(fixture.Origin, "show", "main:added.txt"));
        Assert.Equal("original", await fixture.GitAsync(fixture.Origin, "show", "main:unrelated.txt"));
        Assert.Equal("Say what changed", (await fixture.GitAsync(fixture.Origin, "log", "-1", "--format=%s", "main")).Trim());
        Assert.Equal("local edit", await File.ReadAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt")));
        Assert.False(Directory.Exists(fixture.Worktree("thread")), "A published worktree is removed.");
    }

    [Fact]
    public async Task OnlyAnOwnersBuildTurnInTheConfiguredProjectCanPublish()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();

        Assert.Null(await fixture.BeginAsync(workspace: "other"));
        Assert.Null(await fixture.BeginAsync(project: "other"));
        Assert.Null(await fixture.BeginAsync(role: WorkspaceRole.Collaborator));

        await using var plan = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(allowWrites: false));
        Assert.False(plan.CanPublish);
        await File.WriteAllTextAsync(Path.Combine(plan.WorkDirectory, "requested.txt"), "from a plan turn");
        Assert.True((await plan.PublishAsync("x", [], Ct)).IsError);
        Assert.Null(await plan.PublishRemainingAsync([], Ct));
        Assert.Equal("original", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
    }

    [Fact]
    public async Task ParallelThreadsPublishOnTopOfEachOther()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        await using var first = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: "one"));
        await using var second = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: "two"));
        await File.WriteAllTextAsync(Path.Combine(first.WorkDirectory, "requested.txt"), "one");
        await File.WriteAllTextAsync(Path.Combine(second.WorkDirectory, "unrelated.txt"), "two");

        var results = await Task.WhenAll(first.PublishAsync("One", [], Ct), second.PublishAsync("Two", [], Ct));

        Assert.All(results, r => Assert.False(r.IsError, r.Message));
        Assert.Equal("one", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
        Assert.Equal("two", await fixture.GitAsync(fixture.Origin, "show", "main:unrelated.txt"));
        Assert.Equal("3", (await fixture.GitAsync(fixture.Origin, "rev-list", "--count", "main")).Trim());
    }

    [Fact]
    public async Task ConflictLeavesMarkersOnTheLatestMainAndPublishesOnceResolved()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        await using var run = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        var file = Path.Combine(run.WorkDirectory, "requested.txt");
        await File.WriteAllTextAsync(file, "mine");
        await fixture.PushAsync("requested.txt", "theirs");

        var conflict = await run.PublishAsync("Mine", [], Ct);
        Assert.True(conflict.IsError);
        Assert.Contains("requested.txt", conflict.Message);
        var merged = await File.ReadAllTextAsync(file);
        Assert.Contains("mine", merged);
        Assert.Contains("theirs", merged);

        Assert.Contains("conflict markers", (await run.PublishAsync("Mine", [], Ct)).Message);
        Assert.Equal("theirs", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));

        await File.WriteAllTextAsync(file, "both");
        var resolved = await run.PublishAsync("Mine", [], Ct);
        Assert.False(resolved.IsError, resolved.Message);
        Assert.Equal("both", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
        Assert.Equal("Theirs", (await fixture.GitAsync(fixture.Origin, "log", "-1", "--format=%s", "main^")).Trim());
    }

    [Fact]
    public async Task UnfinishedWorkSurvivesTheTurnAndIsPublishedByTheNextOne()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        await using (var stopped = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync()))
            await File.WriteAllTextAsync(Path.Combine(stopped.WorkDirectory, "requested.txt"), "half done");
        await fixture.PushAsync("unrelated.txt", "newer");
        // The host was killed while Git was writing.
        await File.WriteAllTextAsync((await fixture.GitAsync(fixture.Worktree("thread"), "rev-parse", "--path-format=absolute",
            "--git-path", "index.lock")).Trim(), "");

        await using var next = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.Equal("half done", await File.ReadAllTextAsync(Path.Combine(next.WorkDirectory, "requested.txt")));
        Assert.StartsWith("Published ", await next.PublishRemainingAsync([], Ct));
        Assert.Null(await next.PublishRemainingAsync([], Ct));
        Assert.Equal("half done", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
        Assert.Equal("newer", await fixture.GitAsync(fixture.Origin, "show", "main:unrelated.txt"));
        Assert.Equal("Update requested.txt", (await fixture.GitAsync(fixture.Origin, "log", "-1", "--format=%s", "main")).Trim());
    }

    [Fact]
    public async Task ARefusedPushKeepsTheEditsAndCredentialsAndProtectedPathsNeverLeave()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        var before = await fixture.GitAsync(fixture.Origin, "rev-parse", "main");
        await using var run = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        var file = Path.Combine(run.WorkDirectory, "requested.txt");

        await File.WriteAllTextAsync(file, "key = sk-secret-value");
        Assert.Contains("credential", (await run.PublishAsync("x", ["sk-secret-value"], Ct)).Message);
        await File.WriteAllTextAsync(file, "fine");
        var workflow = Directory.CreateDirectory(Path.Combine(run.WorkDirectory, ".github", "workflows"));
        await File.WriteAllTextAsync(Path.Combine(workflow.FullName, "ci.yml"), "on: push");
        Assert.Contains("protected path", (await run.PublishAsync("x", [], Ct)).Message);
        Directory.Delete(Path.Combine(run.WorkDirectory, ".github"), true);

        var hook = Path.Combine(fixture.Origin, "hooks", "pre-receive");
        Directory.CreateDirectory(Path.GetDirectoryName(hook)!);
        await File.WriteAllTextAsync(hook, "#!/bin/sh\nexit 1\n");
        if (OperatingSystem.IsWindows()) return;
        File.SetUnixFileMode(hook, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        Assert.Contains("refused the push", (await run.PublishAsync("x", [], Ct)).Message);
        Assert.Equal(before, await fixture.GitAsync(fixture.Origin, "rev-parse", "main"));
        Assert.Equal("fine", await File.ReadAllTextAsync(file));

        File.Delete(hook);
        Assert.False((await run.PublishAsync("Works again", [], Ct)).IsError);
        Assert.Equal("2", (await fixture.GitAsync(fixture.Origin, "rev-list", "--count", "main")).Trim());
    }

    [Fact]
    public async Task StatusListsLocalEditsIncludingNewFiles()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        await using var run = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.Contains("\"localEdits\":\"none\"", JsonSerializer.Serialize(await run.StatusAsync(null, false, false, Ct)));
        await File.WriteAllTextAsync(Path.Combine(run.WorkDirectory, "added.txt"), "brand new");
        var status = JsonSerializer.Serialize(await run.StatusAsync(null, true, false, Ct));
        Assert.Contains("added.txt", status);
        Assert.Contains("brand new", status);
    }

    internal sealed class GitFixture : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-auto-publish-");
        public string Checkout => Path.Combine(_root.FullName, "checkout");
        public string Origin => Path.Combine(_root.FullName, "origin.git");
        public string Worktree(string thread) => Path.Combine(_root.FullName, "worktrees", "agents", thread);

        /// <summary>Another contributor changes main.</summary>
        public async Task PushAsync(string file, string content)
        {
            var other = Path.Combine(_root.FullName, "other-" + Guid.NewGuid().ToString("N"));
            await GitAsync(_root.FullName, "clone", "--quiet", Origin, other);
            await File.WriteAllTextAsync(Path.Combine(other, file), content);
            await GitAsync(other, "-c", "user.name=Other", "-c", "user.email=other@example.invalid", "-c", "commit.gpgsign=false",
                "commit", "--quiet", "--all", "-m", "Theirs");
            await GitAsync(other, "push", "--quiet", "origin", "main");
        }

        public async Task InitializeAsync()
        {
            Directory.CreateDirectory(Checkout);
            Directory.CreateDirectory(Origin);
            await GitAsync(Origin, "init", "--bare", "-b", "main");
            await GitAsync(Checkout, "init", "-b", "main");
            await GitAsync(Checkout, "config", "user.name", "Noe Test");
            await GitAsync(Checkout, "config", "user.email", "noe-test@example.invalid");
            await GitAsync(Checkout, "config", "commit.gpgsign", "false");
            await File.WriteAllTextAsync(Path.Combine(Checkout, "requested.txt"), "original");
            await File.WriteAllTextAsync(Path.Combine(Checkout, "unrelated.txt"), "original");
            await GitAsync(Checkout, "add", "--", "requested.txt", "unrelated.txt");
            await GitAsync(Checkout, "commit", "-m", "Initial fixture");
            await GitAsync(Checkout, "remote", "add", "origin", Origin);
            await GitAsync(Checkout, "push", "--set-upstream", "origin", "main");
            await File.WriteAllTextAsync(Path.Combine(_root.FullName, "auto-deploy.json"),
                JsonSerializer.Serialize(new { workspace = "ws", project = "proj", checkout = Checkout, origin = Origin }));
        }

        public Task<BotAutoDeploy?> BeginAsync(string workspace = "ws", string project = "proj",
            WorkspaceRole role = WorkspaceRole.Owner, bool allowWrites = true, string thread = "thread", CancellationToken ct = default)
        {
            var viewer = new ViewerContext(new("owner"), "Owner", "owner", new WorkspaceId(workspace), role);
            var context = new NoeToolContext(viewer.WorkspaceId, new ProjectId(project), new ThreadId(thread),
                allowWrites, _ => Task.FromResult<ViewerContext?>(viewer), _ => Task.CompletedTask);
            return BotAutoDeploy.BeginAsync(_root.FullName, context, Checkout, ct);
        }

        public async Task<string> GitAsync(string directory, params string[] arguments)
        {
            var result = await NoeGitCli.RunAsync(directory, arguments, TimeSpan.FromSeconds(15), default);
            Assert.True(result.Ok, $"Fixture git {arguments[0]} failed: {result.Stderr}");
            return result.Stdout;
        }

        public void Dispose() => _root.Delete(recursive: true);
    }
}
