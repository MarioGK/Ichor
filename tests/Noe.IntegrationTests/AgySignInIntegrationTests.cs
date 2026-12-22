using Microsoft.Extensions.DependencyInjection;
using Noe.Contracts.Ui;
using Noe.Host.Agents.Providers;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.IntegrationTests;

public sealed class AgySignInIntegrationTests
{
    [Fact]
    public async Task RejectedOrCancelledLoginPreservesExistingAccountAndLeavesNewSlotEmpty()
    {
        await using var host = await RealNoeHostHarness.StartAsync();
        await host.OnboardOwnerAsync();
        await host.ConfigureHaikuAndLunaSubscriptionsAsync();
        await host.CreateGitProjectAsync("TestA", "testa", new Dictionary<string, string> { ["README.md"] = "# TestA\n" });
        await host.CreateGitProjectAsync("TestB", "testb", new Dictionary<string, string> { ["README.md"] = "# TestB\n" });

        var login = host.Services.GetRequiredService<IWorkspaceCliLogin>();
        var homes = host.Services.GetRequiredService<NativeCliAccountHomes>();
        const TeamSubscriptionKind kind = TeamSubscriptionKind.AntigravityCli;
        var existing = homes.Home(host.WorkspaceId, NativeCliKind.Antigravity, "existing");
        Directory.CreateDirectory(existing);
        var marker = Path.Combine(existing, "marker.txt");
        await File.WriteAllTextAsync(marker, "preserve");
        var other = homes.Home(host.WorkspaceId, NativeCliKind.Antigravity, "other");
        Assert.False(login.Status(host.Viewer, kind, "other").SignedIn);

        var collaborator = host.Viewer with { Role = WorkspaceRole.Collaborator };
        Assert.Throws<UnauthorizedAccessException>(() => login.Status(collaborator, kind, "existing"));
        await Assert.ThrowsAsync<UnauthorizedAccessException>(() => login.SignInAsync(host.Viewer, kind,
            (_, _) => throw new InvalidOperationException("Unexpected prompt"),
            _ => Task.FromResult(false), CancellationToken.None, "existing"));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => login.SignInAsync(host.Viewer, kind,
            (_, _) => throw new InvalidOperationException("Unexpected prompt"),
            _ => throw new InvalidOperationException("Unexpected session check"), new CancellationToken(true), "other"));

        Assert.Equal("preserve", await File.ReadAllTextAsync(marker));
        Assert.False(Directory.Exists(other));
    }
}
