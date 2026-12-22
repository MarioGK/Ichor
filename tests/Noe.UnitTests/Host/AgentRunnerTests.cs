using System.IO.Pipelines;
using System.Text.Json;
using Noe.Contracts.Ui;
using Noe.Host.Agents;
using Noe.Identity.Shares;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.UnitTests.Host;

/// <summary>The server on one side, <c>noe runner</c> with its own data folder and checkout on the other.</summary>
public sealed class AgentRunnerTests : IDisposable
{
    private readonly DirectoryInfo _runnerData = Directory.CreateTempSubdirectory("noe-runner-");
    private readonly BotAutoDeployTests.GitFixture _git = new();
    private readonly NoeAgentTools _tools = new(NoOpSecretRedactor.Instance);
    private readonly CancellationTokenSource _timeout = new(TimeSpan.FromSeconds(60));
    private readonly List<Task<int>> _runners = [];
    private WorkspaceRole _role = WorkspaceRole.Owner;
    private bool _holdsAuthority = true;

    private CancellationToken Ct => _timeout.Token;

    public void Dispose()
    {
        _timeout.Dispose();
        _git.Dispose();
        _runnerData.Delete(true);
    }

    private async Task InitializeAsync(bool publishes = true)
    {
        await _git.InitializeAsync();
        await File.WriteAllTextAsync(Path.Combine(_runnerData.FullName, "runner-projects.json"),
            JsonSerializer.Serialize(new[] { new { workspace = "ws", project = "proj", directory = _git.Checkout } }), Ct);
        if (publishes)
            await File.WriteAllTextAsync(Path.Combine(_runnerData.FullName, "auto-deploy.json"),
                JsonSerializer.Serialize(new { workspace = "ws", project = "proj", checkout = _git.Checkout, origin = _git.Origin }), Ct);
    }

    private NoeToolContext Context(string project, bool writes) => new(new("ws"), new(project), new("thread"), writes,
        _ => Task.FromResult<ViewerContext?>(new(new("owner"), "Owner", "owner", new("ws"), _role)),
        _ => _holdsAuthority ? Task.CompletedTask : throw new InvalidOperationException("lost"));

    private Task<RemoteWorkspace> OpenAsync(string project = "proj", bool writes = true, string[]? secrets = null, string[]? scope = null)
    {
        Pipe toRunner = new(), toServer = new();
        async Task<int> ServeAsync()
        {
            var code = await AgentRunner.ServeAsync(toRunner.Reader.AsStream(), toServer.Writer.AsStream(), _runnerData.FullName, Ct);
            await toServer.Writer.CompleteAsync();
            return code;
        }
        var runner = Task.Run(ServeAsync);
        _runners.Add(runner);
        return RemoteWorkspace.OpenAsync(toServer.Reader.AsStream(), toRunner.Writer.AsStream(), async _ =>
        {
            await toRunner.Writer.CompleteAsync();
            await runner;
        }, Context(project, writes), scope, secrets ?? [], Ct);
    }

    private Task<NoeToolResult> CallAsync(RemoteWorkspace remote, string tool, object arguments, bool writes = true) =>
        _tools.ExecuteAsync(new NoeToolAuthority(remote.Directory, writes, _ => Task.CompletedTask, []) { Remote = remote },
            tool, JsonSerializer.Serialize(arguments), Ct);

    [Fact]
    public async Task OwnerEditsAndPublishesOnTheOtherMachine()
    {
        await InitializeAsync();
        await using (var remote = await OpenAsync())
        {
            Assert.True(remote is { TracksRepository: true, CanPublish: true });
            Assert.StartsWith(_runnerData.FullName, remote.Directory);
            Assert.Contains("original", (await CallAsync(remote, "read_file", new { path = "requested.txt" })).Content);
            Assert.False((await CallAsync(remote, "write_file", new { path = "requested.txt", content = "line\nü" })).IsError);
            Assert.Contains("requested.txt", (await CallAsync(remote, "repo_status", new { })).Content);

            var published = await CallAsync(remote, "repo_publish", new { message = "From the runner" });
            Assert.False(published.IsError, published.Content);
            Assert.StartsWith("Published ", published.Content);

            await CallAsync(remote, "write_file", new { path = "later.txt", content = "left over" });
            Assert.StartsWith("Published ", await remote.PublishRemainingAsync(Ct));
            Assert.Null(await remote.PublishRemainingAsync(Ct));
        }
        Assert.Equal(0, await _runners.Single());
        Assert.Equal("line\nü", await _git.GitAsync(_git.Origin, "show", "main:requested.txt"));
        Assert.Equal("left over", await _git.GitAsync(_git.Origin, "show", "main:later.txt"));
        Assert.Equal("original", await File.ReadAllTextAsync(Path.Combine(_git.Checkout, "requested.txt"), Ct));
        Assert.Empty(Directory.GetDirectories(Path.Combine(_runnerData.FullName, "worktrees", "agents")));
    }

    [Fact]
    public async Task TheServerDecidesWhoMayWriteAndWhatIsACredential()
    {
        await InitializeAsync();
        await using var remote = await OpenAsync(secrets: ["sk-secret-value"], scope: ["requested.txt"]);
        Assert.Contains("write scope", (await CallAsync(remote, "write_file", new { path = "other.txt", content = "x" })).Content);

        await CallAsync(remote, "write_file", new { path = "requested.txt", content = "key = sk-secret-value" });
        Assert.Contains("credential", (await CallAsync(remote, "repo_publish", new { message = "x" })).Content);

        await CallAsync(remote, "write_file", new { path = "requested.txt", content = "clean" });
        Assert.Contains("credential", (await CallAsync(remote, "repo_publish", new { message = "sk-secret-value" })).Content);

        _holdsAuthority = false;
        Assert.Contains("no longer holds write authority",
            (await CallAsync(remote, "write_file", new { path = "requested.txt", content = "late" })).Content);
        _holdsAuthority = true;
        _role = WorkspaceRole.Collaborator;
        Assert.True((await CallAsync(remote, "repo_publish", new { message = "x" })).IsError);
        Assert.Equal("original", await _git.GitAsync(_git.Origin, "show", "main:requested.txt"));
    }

    [Fact]
    public async Task APlanTurnReadsOnlyAndPathsStayInsideTheCheckout()
    {
        await InitializeAsync();
        await using var remote = await OpenAsync(writes: false);
        Assert.False(remote.CanPublish);
        // The runner enforces this itself, whatever the server's tool layer allows.
        Assert.True((await CallAsync(remote, "write_file", new { path = "requested.txt", content = "x" })).IsError);
        Assert.True((await CallAsync(remote, "repo_publish", new { message = "x" })).IsError);
        Assert.Contains("inside the working directory", (await CallAsync(remote, "read_file", new { path = "../../etc/passwd" })).Content);
        Assert.True((await remote.CallAsync("execute_tool", "{}", Ct)).IsError);
    }

    [Fact]
    public async Task AProjectWithoutPublishingUsesItsCheckout()
    {
        await InitializeAsync(publishes: false);
        await using var remote = await OpenAsync();
        Assert.False(remote.TracksRepository);
        Assert.Equal(_git.Checkout, remote.Directory);
        Assert.False((await CallAsync(remote, "write_file", new { path = "requested.txt", content = "edited" })).IsError);
        Assert.Equal("edited", await File.ReadAllTextAsync(Path.Combine(_git.Checkout, "requested.txt"), Ct));
        Assert.Null(await remote.PublishRemainingAsync(Ct));
    }

    [Fact]
    public async Task TheConfiguredCommandStartsARealRunner()
    {
        await InitializeAsync();
        var server = Directory.CreateTempSubdirectory("noe-server-");
        try
        {
            await File.WriteAllTextAsync(Path.Combine(server.FullName, "agent-runner.json"), JsonSerializer.Serialize(new
            {
                command = new[] { "dotnet", Path.Combine(AppContext.BaseDirectory, "noe.dll"), "runner", "--data-dir", _runnerData.FullName }
            }), Ct);
            await using (var remote = await RemoteWorkspace.StartAsync(server.FullName, Context("proj", true), null, [], Ct))
            {
                await CallAsync(remote, "write_file", new { path = "requested.txt", content = "from a process" });
                Assert.StartsWith("Published ", (await CallAsync(remote, "repo_publish", new { message = "Process" })).Content);
            }
            Assert.Equal("from a process", await _git.GitAsync(_git.Origin, "show", "main:requested.txt"));
            Assert.Empty(Directory.GetDirectories(Path.Combine(_runnerData.FullName, "worktrees", "agents")));
        }
        finally { server.Delete(true); }
    }

    [Fact]
    public async Task AnUnknownProjectIsRefused()
    {
        await InitializeAsync();
        var refused = await Assert.ThrowsAsync<AgentRunnerUnavailableException>(() => OpenAsync("other"));
        Assert.Contains("no checkout", refused.Message);
        Assert.Equal(3, await _runners.Single());
    }

    [Fact]
    public async Task ABrokenConnectionFailsTheToolAndKeepsTheEdits()
    {
        await InitializeAsync();
        Pipe toRunner = new(), toServer = new();
        var runner = AgentRunner.ServeAsync(toRunner.Reader.AsStream(), toServer.Writer.AsStream(), _runnerData.FullName, Ct);
        await using var remote = await RemoteWorkspace.OpenAsync(toServer.Reader.AsStream(), toRunner.Writer.AsStream(),
            _ => Task.CompletedTask, Context("proj", true), null, [], Ct);
        await CallAsync(remote, "write_file", new { path = "requested.txt", content = "kept" });
        await toRunner.Writer.CompleteAsync();
        await runner;
        await toServer.Writer.CompleteAsync();

        Assert.Contains("disconnected", (await CallAsync(remote, "read_file", new { path = "requested.txt" })).Content);
        Assert.Contains("kept there", await remote.PublishRemainingAsync(Ct));
        Assert.Equal("kept", await File.ReadAllTextAsync(Path.Combine(remote.Directory, "requested.txt"), Ct));
    }
}
