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
    public async Task OwnerPublishesOnlyFilesWrittenByTheRun()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        using var publisher = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());

        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "requested.txt"), "bot edit");
        publisher.Track("requested.txt", "bot edit");
        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt"), "local edit");

        string? result = await publisher.PublishAsync(default);
        Assert.NotNull(result);
        Assert.Equal("bot edit", (await fixture.GitAsync(fixture.Origin, "show", "main:requested.txt")).Trim());
        Assert.Equal("original", (await fixture.GitAsync(fixture.Origin, "show", "main:unrelated.txt")).Trim());
        Assert.Equal("local edit", await File.ReadAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt")));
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
        using var publisher = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        Assert.Null(await publisher.PublishAsync(default));
        publisher.Dispose();
        Assert.Equal(before, await fixture.GitAsync(fixture.Origin, "rev-parse", "main"));

        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "unrelated.txt"), "already dirty");
        using var paused = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        await File.WriteAllTextAsync(Path.Combine(fixture.Checkout, "requested.txt"), "new");
        paused.Track("requested.txt", "new");
        Assert.Contains("paused", await paused.PublishAsync(default));
        Assert.Equal(before, await fixture.GitAsync(fixture.Origin, "rev-parse", "main"));
    }

    [Fact]
    public async Task OwnerTurnsInDifferentThreadsCannotPrepareTheSameCheckoutTogether()
    {
        using var fixture = new GitFixture();
        await fixture.InitializeAsync();
        using var first = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync());
        using var deadline = new CancellationTokenSource(TimeSpan.FromMilliseconds(200));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => fixture.BeginAsync(thread: "other", ct: deadline.Token));
        first.Dispose();
        using var next = Assert.IsType<BotAutoDeploy>(await fixture.BeginAsync(thread: "other"));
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
