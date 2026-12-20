using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Projections.Live;
using Noe.Secrets.Crypto;
using Noe.Secrets.Service;
using NSubstitute;

namespace Noe.Web.Tests.Live;

public sealed class WorkspaceVaultSettingsTests
{
    private static readonly ViewerContext Owner = new(new("usr-a"), "Owner", "owner", new("ws-a"), WorkspaceRole.Owner);

    [Fact]
    public async Task CreateAndReplaceAreBoundToCurrentWorkspaceAndSecretId()
    {
        var identity = new InMemoryIdentityStore();
        var now = DateTimeOffset.UtcNow;
        await identity.ExecuteAsync(tx =>
        {
            tx.PutUser(new(new(Owner.UserId, Owner.DisplayName, Owner.Handle, "#abc123", now), null));
            tx.PutMember(new(Owner.WorkspaceId, Owner.UserId, WorkspaceRole.Owner, null, now, null));
            return 0;
        }, default);
        using var keys = new VaultKeyRing(VaultKeyMaterial.Generate(), TimeProvider.System);
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        using var vault = new VaultService(keys, policy: policy);
        var settings = new WorkspaceVaultSettings(identity, vault);

        var actor = new Principal(PrincipalKind.User, Owner.UserId, WorkspaceRole.Owner, new("session-1"),
            WorkspaceId: Owner.WorkspaceId);
        Assert.Equal("vault_denied", (await Assert.ThrowsAsync<LiveCommandException>(() => settings.ListAsync(Owner))).Message);
        var created = await settings.SaveAsync(Owner, "APP_KEY", "sample-value", actor: actor);
        Assert.Equal("secret_already_exists", (await Assert.ThrowsAsync<LiveCommandException>(() =>
            settings.SaveAsync(Owner, "APP_KEY", "replacement", actor: actor))).Message);
        Assert.Equal("secret_not_found", (await Assert.ThrowsAsync<LiveCommandException>(() =>
            settings.SaveAsync(Owner, "APP_KEY", "replacement", new SecretId("other-id"), actor: actor))).Message);
        var replaced = await settings.SaveAsync(Owner, "APP_KEY", "replacement", created.SecretId, actor: actor);
        Assert.Equal(created.SecretId, replaced.SecretId);
        Assert.Equal(2L, Assert.Single(await settings.ListAsync(Owner, actor: actor)).Version);

        var foreign = Owner with { WorkspaceId = new("ws-b") };
        Assert.Equal("vault_denied", (await Assert.ThrowsAsync<LiveCommandException>(() => settings.ListAsync(foreign, actor: actor))).Message);
        Assert.Equal("vault_denied", (await Assert.ThrowsAsync<LiveCommandException>(() =>
            settings.SaveAsync(foreign, "APP_KEY", "replacement", created.SecretId, actor: actor))).Message);
        await identity.ExecuteAsync(tx =>
        {
            tx.PutMember(new(Owner.WorkspaceId, Owner.UserId, WorkspaceRole.Owner, null, now, now));
            return 0;
        }, default);
        Assert.Equal("vault_denied", (await Assert.ThrowsAsync<LiveCommandException>(() => settings.ListAsync(Owner, actor: actor))).Message);
    }
}
