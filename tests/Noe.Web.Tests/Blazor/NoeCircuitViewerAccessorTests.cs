using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using NSubstitute;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Blazor.Adapters;
using Noe.Web.Blazor.State;
using Noe.Web.Realtime;

namespace Noe.Web.Tests.Blazor;

public sealed class NoeCircuitViewerAccessorTests
{
    private static readonly UserId Alice = new("usr-alice");
    private static readonly WorkspaceId Home = new("ws-home");
    private static readonly WorkspaceId Shared = new("ws-shared");
    private static readonly WorkspaceId Private = new("ws-private");
    private readonly InMemoryIdentityStore _store = new();
    private readonly SessionId _session = SessionId.New();

    [Fact]
    public async Task GetViewerCapturesValidSessionAndRefreshesRole()
    {
        using var services = await CreateServicesAsync();
        INoeBlazorViewerAccessor accessor = new NoeCircuitViewerAccessor(new NoeCircuitContext(services));
        var viewer = new ViewerContext(Alice, "Alice", "alice", Home, WorkspaceRole.Owner);
        Assert.Equal(viewer, await accessor.GetViewerAsync());

        await _store.ExecuteAsync(tx =>
        {
            tx.PutMember(tx.FindMember(Home, Alice)! with { Role = WorkspaceRole.Collaborator });
            return true;
        }, CancellationToken.None);

        Assert.Equal(viewer with { Role = WorkspaceRole.Collaborator }, await accessor.GetViewerAsync());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task GetViewerFailsClosedAfterSessionRevocationOrExpiry(bool revoked)
    {
        using var services = await CreateServicesAsync();
        var accessor = new NoeCircuitViewerAccessor(new NoeCircuitContext(services));
        Assert.NotNull(await accessor.GetViewerAsync());

        await _store.ExecuteAsync(tx =>
        {
            var record = tx.FindSession(_session)!;
            var session = revoked
                ? record.Session with { RevokedAt = DateTimeOffset.UtcNow }
                : record.Session with { ExpiresAt = DateTimeOffset.UtcNow.AddMinutes(-1) };
            tx.PutSession(record with { Session = session });
            return true;
        }, CancellationToken.None);

        Assert.Null(await accessor.GetViewerAsync());
        Assert.Null(await accessor.SwitchWorkspaceAsync(Shared));
    }

    [Fact]
    public async Task GetViewerFailsClosedAfterMembershipRemoval()
    {
        using var services = await CreateServicesAsync();
        var accessor = new NoeCircuitViewerAccessor(new NoeCircuitContext(services));
        Assert.NotNull(await accessor.GetViewerAsync());

        await _store.ExecuteAsync(tx =>
        {
            tx.PutMember(tx.FindMember(Home, Alice)! with { RemovedAt = DateTimeOffset.UtcNow });
            return true;
        }, CancellationToken.None);

        Assert.Null(await accessor.GetViewerAsync());
    }

    [Fact]
    public async Task SwitchWorkspacePersistsOnlyTeamsWithActiveMembership()
    {
        using var services = await CreateServicesAsync();
        var circuit = new NoeCircuitContext(services);
        var accessor = new NoeCircuitViewerAccessor(circuit);
        Assert.Equal(Home, (await accessor.GetViewerAsync())?.WorkspaceId);

        var switched = await accessor.SwitchWorkspaceAsync(Shared);
        Assert.NotNull(switched);
        Assert.Equal(Shared, switched.WorkspaceId);
        Assert.Equal(WorkspaceRole.Viewer, switched.Role);
        Assert.Equal(Shared, circuit.WorkspaceId);

        Assert.Null(await accessor.SwitchWorkspaceAsync(Private));
        Assert.Equal(switched, await accessor.GetViewerAsync());
    }

    private async Task<ServiceProvider> CreateServicesAsync()
    {
        var now = DateTimeOffset.UtcNow;
        var bob = new UserId("usr-bob");
        await _store.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(Alice, "Alice", "alice", "#112233", now), null));
            tx.PutUser(new(new(bob, "Bob", "bob", "#112233", now), null));
            tx.PutWorkspace(new(Home, "Home", Alice, "#112233", now));
            tx.PutWorkspace(new(Shared, "Shared", bob, "#112233", now));
            tx.PutWorkspace(new(Private, "Private", bob, "#112233", now));
            tx.PutMember(new(Home, Alice, WorkspaceRole.Owner, null, now));
            tx.PutMember(new(Shared, Alice, WorkspaceRole.Viewer, null, now));
            tx.PutSession(new(
                new(_session, Alice, "device-alice", now, now, now.AddHours(1), Sha256Digest.New()),
                Sha256Digest.New(), now.AddHours(2)));
            return true;
        }, CancellationToken.None);

        var http = Substitute.For<IHttpContextAccessor>();
        http.HttpContext = new DefaultHttpContext
        {
            User = new ClaimsPrincipal(new ClaimsIdentity(
                [
                    new Claim(ClaimTypes.NameIdentifier, Alice.Value),
                    new Claim("noe:workspace", Home.Value),
                    new Claim("noe:session_id", _session.Value),
                ], "test")),
        };
        return new ServiceCollection()
            .AddSingleton<IIdentityStore>(_store)
            .AddSingleton(http)
            .BuildServiceProvider();
    }
}
