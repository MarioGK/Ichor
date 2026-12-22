using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.UnitTests.Host;

public sealed class BotAutoDeployTests
{
    [Fact]
    public async Task OwnerPublishesOnlyFilesWrittenByTheRunFromItsOwnWorktree()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        await using var publisher = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.NotEqual(fixture.Checkout, publisher.Root);

        await Write(publisher, "requested.txt", "bot edit");
        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt"), "local edit");

        Assert.StartsWith("Published ", await publisher.PublishAsync(default));
        Assert.Equal("bot edit", (await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt")).Trim());
        Assert.Equal("original", (await fixture.GitAsync(fixture.Origin, "show", "main:unrelated.txt")).Trim());
        // The checkout follows main and keeps the local edit nobody asked to publish.
        Assert.Equal("bot edit", await File.ReadAllTextAsync(Path.Combine(fixture.Checkout, "requested.txt")));
        Assert.Equal("local edit", await File.ReadAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt")));

        await publisher.DisposeAsync();
        Assert.False(Directory.Exists(publisher.Root));
    }

    private static async Task Write(BotAutoDeploy run, string path, string content)
    {
        await File.WriteAllTextAsync(Path.Combine(run.Root, path), content);
        run.Track(path, content);
    }

    [Fact]
    public async Task UnrelatedWorkspaceProjectAndNonOwnerCannotPublish()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();

        Assert.Null(await fixture.BeginAsync(workspace: "other"));
        Assert.Null(await fixture.BeginAsync(project: "other"));
        Assert.Null(await fixture.BeginAsync(role: WorkspaceRole.Collaborator));
        Assert.Null(await fixture.BeginAsync(allowWrites: false));
    }

    [Fact]
    public async Task DirtyCheckoutIsIneligibleAndEmptyRunDoesNotPublish()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        string before = await fixture.GitAsync(fixture.Origin, "rev-parse", "main");
        await using var publisher = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.Null(await publisher.PublishAsync(default));
        await publisher.DisposeAsync();
        Assert.False(Directory.Exists(publisher.Root));
        Assert.Equal(before, await fixture.GitAsync(fixture.Origin, "rev-parse", "main"));

        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt"), "already dirty");
        await using var paused = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.Equal(fixture.Checkout, paused.Root);
        await Write(paused, "requested.txt", "new");
        Assert.Contains("paused", await paused.PublishAsync(default));
        Assert.Equal(before, await fixture.GitAsync(fixture.Origin, "rev-parse", "main"));
    }

    [Fact]
    public async Task OwnerTurnsInDifferentThreadsRunTogetherAndAllPublish()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        string[] threads = ["one", "two", "three", "four"];
        // Every turn is open before the first one finishes.
        var runs = await Task.WhenAll(threads.Select(async thread =>
            Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: thread, ct: deadline.Token))));
        Assert.Equal(threads.Length, runs.Select(run => run.Root).Distinct().Count());
        await Task.WhenAll(runs.Select((run, index) => Write(run, threads[index] + ".txt", threads[index] + "\n")));

        var results = await Task.WhenAll(runs.Select(run => run.PublishAsync(deadline.Token)));

        Assert.All(results, result => Assert.StartsWith("Published ", result));
        foreach (var thread in threads)
        {
            Assert.Equal(thread, (await fixture.GitAsync(fixture.Origin, "show", $"main:{thread}.txt")).Trim());
            Assert.True(File.Exists(Path.Combine(fixture.Checkout, thread + ".txt")));
        }
        foreach (var run in runs)
        {
            await run.DisposeAsync();
            Assert.False(Directory.Exists(run.Root));
        }
    }

    [Fact]
    public async Task ConflictingTurnKeepsItsEditAndNeverOverwritesPublishedWork()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        await using var first = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: "first"));
        await using var second = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: "second"));
        await Write(first, "requested.txt", "first");
        await Write(second, "requested.txt", "second");

        Assert.StartsWith("Published ", await first.PublishAsync(default));
        var result = await second.PublishAsync(default);

        Assert.Contains("conflicts with newer changes", result);
        Assert.Equal("first", await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt"));
        await second.DisposeAsync();
        Assert.Contains(second.Root, result);
        Assert.Equal("second", await File.ReadAllTextAsync(Path.Combine(second.Root, "requested.txt")));
    }

    [Fact]
    public async Task UnpublishedTurnLeavesItsEditsForTheNextTurnOfTheSameThreadOnly()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        var interrupted = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        await Write(interrupted, "requested.txt", "unfinished");
        await interrupted.DisposeAsync();

        await using var next = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.Equal(interrupted.Root, next.Root);
        Assert.Equal("unfinished", await File.ReadAllTextAsync(Path.Combine(next.Root, "requested.txt")));
        await using var other = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: "other"));
        await Write(other, "other.txt", "done\n");
        Assert.StartsWith("Published ", await other.PublishAsync(default));
    }

    internal sealed class GitFixture : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory("noe-auto-publish-");
        public string Checkout => Path.Combine(_root.FullName, "checkout");
        public string Origin => Path.Combine(_root.FullName, "origin.git");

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
