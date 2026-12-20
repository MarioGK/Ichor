using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;

namespace Noe.Web.Tests.Live;

public sealed class WorkspaceFleetServersTests
{
    [Fact]
    public async Task RegistrationPersistsAndRequiresCurrentWorkspaceOwnershipForChanges()
    {
        var identity = new InMemoryIdentityStore();
        ViewerContext first = new(new("user-one"), "One", "one", new("ws-one"), WorkspaceRole.Owner);
        ViewerContext second = new(new("user-two"), "Two", "two", new("ws-two"), WorkspaceRole.Owner);
        var now = DateTimeOffset.UtcNow;
        await identity.ExecuteAsync(tx =>
        {
            foreach (var viewer in new[] { first, second })
            {
                tx.PutUser(new(new(viewer.UserId, viewer.DisplayName, viewer.Handle, "#abc123", now), null));
                tx.PutMember(new(viewer.WorkspaceId, viewer.UserId, WorkspaceRole.Owner, null, now, null));
            }
            return 0;
        }, default);

        var directory = Directory.CreateTempSubdirectory("noe-fleet-registration-");
        try
        {
            string path = Path.Combine(directory.FullName, "live.db");
            using var store = new SqliteLiveWorkspaceStore(path);
            var service = new WorkspaceFleetServers(store, identity);
            var server = await service.AddAsync(first, "Builder", FleetConnectionKind.Tailscale, "Builder.Example.TS.NET", "operator", 22);
            using var reopened = new SqliteLiveWorkspaceStore(path);
            service = new WorkspaceFleetServers(reopened, identity);
            Assert.Equal(server, Assert.Single(await service.ListAsync(first)));
            Assert.Equal("builder.example.ts.net", server.Host);
            Assert.Empty(await service.ListAsync(second));
            Assert.False(await service.RemoveAsync(second, server.Id));
            await Assert.ThrowsAsync<LiveCommandException>(() =>
                service.AddAsync(first, "Duplicate", FleetConnectionKind.Tailscale, server.Host, null, 22));
            await Assert.ThrowsAsync<LiveCommandException>(() =>
                service.AddAsync(first, "Invalid user", FleetConnectionKind.Ssh, "builder", "a; touch /tmp/x", 22));
            await Assert.ThrowsAsync<LiveCommandException>(() =>
                service.AddAsync(first, "Invalid host", FleetConnectionKind.NetBird, "https://builder", null, 22));
            var fingerprint = new string('c', 64);
            await Assert.ThrowsAsync<LiveCommandException>(() => service.PairAsync(second, server.Id, fingerprint));
            await Assert.ThrowsAsync<LiveCommandException>(() => service.PairAsync(first, server.Id, "invalid"));
            Assert.Null(service.ResolveReporter(fingerprint));
            await service.PairAsync(first, server.Id, fingerprint);
            Assert.True(Assert.Single(await service.ListAsync(first)).Paired);
            Assert.Equal(new FleetReporterIdentity(first.WorkspaceId, server.Id, server.Name), service.ResolveReporter(fingerprint));
            await Assert.ThrowsAsync<LiveCommandException>(() => service.PairAsync(first, server.Id, new string('b', 64)));
            Assert.True(await service.RemoveAsync(first, server.Id));
            Assert.Null(service.ResolveReporter(fingerprint));
            Assert.Empty(await service.ListAsync(first));
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }
}
