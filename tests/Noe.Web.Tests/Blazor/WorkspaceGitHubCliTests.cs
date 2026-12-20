using System.Net;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Blazor;

public sealed class WorkspaceGitHubCliTests : IDisposable
{
    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-gh-tests-");

    [Fact]
    public async Task ConnectionStatusUsesOnlyItsWorkspaceDirectory()
    {
        using var store = new SqliteLiveWorkspaceStore(Path.Combine(_directory.FullName, "live.db"));
        WorkspaceId first = new("first");
        WorkspaceId second = new("second");
        var home = Path.Combine(_directory.FullName, "github-cli", Sha256Digest.Compute(first.Value).Value);
        Directory.CreateDirectory(home);
        await File.WriteAllTextAsync(Path.Combine(home, "hosts.yml"), "github.com: {}");

        INoeReviewGitHubCli service = new WorkspaceGitHubCli(store, new InMemoryIdentityStore());
        Assert.True(await service.HasAsync(first, default));
        Assert.False(await service.HasAsync(second, default));
        var rejected = await service.GetAsync(first, "untrusted.example", "repos/a/b/pulls", default);
        Assert.Equal(HttpStatusCode.BadRequest, rejected.Status);
    }

    [Fact]
    public async Task DisconnectRequiresCurrentWorkspaceOwner()
    {
        using var store = new SqliteLiveWorkspaceStore(Path.Combine(_directory.FullName, "live.db"));
        var service = new WorkspaceGitHubCli(store, new InMemoryIdentityStore());
        var viewer = new ViewerContext(new("user"), "Test", "test", new("workspace"), WorkspaceRole.Owner);
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() =>
            service.DisconnectAsync(viewer, _ => Task.FromResult(true), default));
    }

    public void Dispose() => _directory.Delete(recursive: true);
}
