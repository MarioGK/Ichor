using System.Net;
using System.Reflection;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using Noe.Web.Middleware;
using MsOptions = Microsoft.Extensions.Options.Options;

namespace Noe.UnitTests.Identity;

public sealed class IdentitySessionTests
{
    private const string Passphrase = "correct horse battery staple";
    private const string Device = "device-1";
    private static readonly Principal SystemActor = new(PrincipalKind.System);
    private static readonly Sha256Digest Ua = IdentityTokens.ComputeUserAgentDigest("Mozilla/5.0 (X11; Linux) NoeTest/1.0");
    private static readonly CancellationToken Ct = CancellationToken.None;

    private sealed class Harness
    {
        public Harness(Action<IdentitySessionOptions>? configure = null, IIdentityStorePersistence? persistence = null)
        {
            Settings = new IdentitySessionOptions { PassphraseIterations = PassphraseVerifier.MinimumIterations };
            configure?.Invoke(Settings);
            Store = new InMemoryIdentityStore(persistence);
            Service = new IdentitySessionService(Store, MsOptions.Create(Settings), Time);
        }

        public FakeTimeProvider Time { get; } = new(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        public IdentitySessionOptions Settings { get; }
        public InMemoryIdentityStore Store { get; }
        public IdentitySessionService Service { get; }

        public string SnapshotJson() => JsonSerializer.Serialize(Store.CreateSnapshot(), NoeJsonConventions.Options);

        public async Task<UserAccount> CreateUserAsync(string handle) =>
            Ok(await Service.CreateUserAsync(SystemActor, handle.ToUpperInvariant(), handle, Passphrase.AsMemory(), Ct));

        public async Task<(UserAccount User, IssuedDeviceSession Issued, Principal Actor)> SignedInAsync(string handle, string device = Device, PeerId? peer = null)
        {
            var user = await CreateUserAsync(handle);
            var issued = Ok(await Service.OpenSessionWithTokenAsync(user.UserId, Passphrase.AsMemory(), device, Ua, peer, Ct));
            return (user, issued, IdentitySessionService.ToPrincipal(issued.Session));
        }

        public async Task<Principal> SignInAgainAsync(UserAccount user, string device = Device)
        {
            var issued = Ok(await Service.OpenSessionWithTokenAsync(user.UserId, Passphrase.AsMemory(), device, Ua, null, Ct));
            return IdentitySessionService.ToPrincipal(issued.Session);
        }

        public async Task<Principal> StepUpAsync(Principal actor) =>
            IdentitySessionService.ToPrincipal(Ok(await Service.StepUpAsync(actor, Passphrase.AsMemory(), Ct)));

        public async Task<(Principal Owner, WorkspaceDescriptor Workspace)> OwnerWithWorkspaceAsync(string handle = "alice")
        {
            var (_, _, owner) = await SignedInAsync(handle);
            var workspace = Ok(await Service.CreateWorkspaceAsync(owner, "Core team", "#7C5CFF", Ct));
            return (owner, workspace);
        }

        public async Task<(UserAccount User, Principal Actor)> JoinAsync(Principal owner, WorkspaceId workspace, string handle, WorkspaceRole role = WorkspaceRole.Collaborator)
        {
            var invite = Ok(await Service.CreateInviteAsync(owner, workspace, role, TimeSpan.FromHours(1), Ct));
            var user = Ok(await Service.AcceptInviteAsync(invite.Token, handle, handle, Passphrase.AsMemory(), Ct));
            return (user, await SignInAgainAsync(user));
        }
    }

    private static T Ok<T>(NoeResult<T> result)
    {
        Assert.True(result.IsSuccess, result.Error?.ToString());
        return result.Value;
    }

    private static NoeError Fails<T>(NoeResult<T> result, NoeErrorCode code, string? message = null)
    {
        Assert.False(result.IsSuccess);
        Assert.Equal(code, result.Error.Code);
        if (message is not null)
            Assert.Equal(message, result.Error.Message);
        return result.Error;
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Users, workspaces, last-owner protection
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task FirstOwnerRequiresValidInputAndCommitsOnlyOnceAcrossStoreInstances()
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var path = Path.Combine(root.FullName, "identity.json");
            IdentitySessionService Open() => new(new SharedJsonIdentityStore(path),
                MsOptions.Create(new IdentitySessionOptions { PassphraseIterations = PassphraseVerifier.MinimumIterations }),
                TimeProvider.System);
            var first = Open();
            var second = Open();
            Fails(await first.CreateFirstOwnerAsync("Alice", "alice", "Studio", "short".AsMemory(), Ct), NoeErrorCode.ValidationFailed);
            Fails(await first.CreateFirstOwnerAsync("Alice", "alice", " ", Passphrase.AsMemory(), Ct), NoeErrorCode.ValidationFailed);
            Assert.False(await first.HasUsersAsync(Ct));
            Assert.False(await second.HasUsersAsync(Ct));
            var results = await Task.WhenAll(
                Task.Run(async () => await first.CreateFirstOwnerAsync("Alice", "alice", "Studio", Passphrase.AsMemory(), Ct)),
                Task.Run(async () => await second.CreateFirstOwnerAsync("Bob", "bob", "Lab", Passphrase.AsMemory(), Ct)));
            var owner = Assert.Single(results, r => r.IsSuccess).Value;
            Fails(Assert.Single(results, r => !r.IsSuccess), NoeErrorCode.Conflict);
            var snapshot = new AtomicJsonIdentityStorePersistence(path).Load()!;
            Assert.True(Assert.Single(snapshot.Users).IsInstanceAdmin);
            Assert.Equal(owner.UserId, Assert.Single(snapshot.Workspaces).OwnerUserId);
            Assert.Equal(owner.UserId, Assert.Single(snapshot.Members).UserId);
            Assert.True(await first.HasUsersAsync(Ct));
            Assert.True(await second.HasUsersAsync(Ct));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task CreateUser_RequiresSystem_NormalizesHandle_AndRejectsDuplicates()
    {
        var h = new Harness();
        var alice = Ok(await h.Service.CreateUserAsync(SystemActor, " Alice ", "Alice_1", Passphrase.AsMemory(), Ct));
        Assert.Equal("Alice", alice.DisplayName);
        Assert.Equal("alice_1", alice.Handle);
        Assert.Matches("^#[0-9a-f]{6}$", alice.AvatarAccent);

        Fails(await h.Service.CreateUserAsync(SystemActor, "Other", "ALICE_1", Passphrase.AsMemory(), Ct), NoeErrorCode.Conflict);

        var (_, _, bob) = await h.SignedInAsync("bob");
        Fails(await h.Service.CreateUserAsync(bob, "Mallory", "mallory", Passphrase.AsMemory(), Ct), NoeErrorCode.PolicyDenied);
        Fails(await h.Service.CreateUserAsync(new Principal(PrincipalKind.External, ExternalLogin: "x"), "M", "mallory", Passphrase.AsMemory(), Ct), NoeErrorCode.PolicyDenied);
    }

    [Theory]
    [InlineData("Name", "a", Passphrase)]
    [InlineData("Name", "has space", Passphrase)]
    [InlineData("Name", "-leading", Passphrase)]
    [InlineData("", "valid", Passphrase)]
    [InlineData("Evil\u202Eeman", "valid", Passphrase)]
    [InlineData("Ctrl\u0007", "valid", Passphrase)]
    [InlineData("Name", "valid", "short")]
    [InlineData("Name", "valid", "               ")]
    public async Task CreateUser_RejectsInvalidInput(string displayName, string handle, string passphrase)
    {
        var h = new Harness();
        Fails(await h.Service.CreateUserAsync(SystemActor, displayName, handle, passphrase.AsMemory(), Ct), NoeErrorCode.ValidationFailed);
    }

    [Fact]
    public async Task CreateWorkspace_MakesCreatorOwner_AndHidesItFromNonMembers()
    {
        var h = new Harness();
        var (owner, workspace) = await h.OwnerWithWorkspaceAsync();
        Assert.Equal("#7c5cff", workspace.DefaultAccent);
        Assert.Equal(owner.UserId, workspace.OwnerUserId);

        var members = Ok(await h.Service.ListMembersAsync(owner, workspace.WorkspaceId, Ct));
        var only = Assert.Single(members);
        Assert.Equal(WorkspaceRole.Owner, only.Role);
        Assert.Equal(workspace, Ok(await h.Service.GetWorkspaceAsync(owner, workspace.WorkspaceId, Ct)));
        Assert.Equal(workspace, Ok(await h.Service.GetWorkspaceAsync(SystemActor, workspace.WorkspaceId, Ct)));

        var (_, _, stranger) = await h.SignedInAsync("stranger");
        Fails(await h.Service.GetWorkspaceAsync(stranger, workspace.WorkspaceId, Ct), NoeErrorCode.NotFound);
        Fails(await h.Service.ListMembersAsync(stranger, workspace.WorkspaceId, Ct), NoeErrorCode.NotFound);
        Fails(await h.Service.GetUserAsync(stranger, owner.UserId!.Value, Ct), NoeErrorCode.NotFound);

        Fails(await h.Service.CreateWorkspaceAsync(owner, "  ", "#000000", Ct), NoeErrorCode.ValidationFailed);
        Fails(await h.Service.CreateWorkspaceAsync(owner, "Ok", "red", Ct), NoeErrorCode.ValidationFailed);
        Fails(await h.Service.CreateWorkspaceAsync(SystemActor, "No owner", "#000000", Ct), NoeErrorCode.ValidationFailed);
    }

    [Fact]
    public async Task LastOwner_CannotBeDemotedOrRemoved_EvenBySystem()
    {
        var h = new Harness();
        var (owner, workspace) = await h.OwnerWithWorkspaceAsync();
        var stepped = await h.StepUpAsync(owner);
        var ownerId = owner.UserId!.Value;

        Fails(await h.Service.SetRoleAsync(stepped, workspace.WorkspaceId, ownerId, WorkspaceRole.Collaborator, Ct),
            NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);
        Fails(await h.Service.RemoveMemberAsync(stepped, workspace.WorkspaceId, ownerId, Ct),
            NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);
        Fails(await h.Service.SetRoleAsync(SystemActor, workspace.WorkspaceId, ownerId, WorkspaceRole.Viewer, Ct),
            NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);
        Fails(await h.Service.RemoveMemberAsync(SystemActor, workspace.WorkspaceId, ownerId, Ct),
            NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);

        Assert.Equal(WorkspaceRole.Owner, Assert.Single(Ok(await h.Service.ListMembersAsync(owner, workspace.WorkspaceId, Ct))).Role);
    }

    [Fact]
    public async Task SecondOwner_AllowsDemotion_AndPrimaryOwnerMoves()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var (bob, bobActor) = await h.JoinAsync(alice, workspace.WorkspaceId, "bob");
        var aliceStepped = await h.StepUpAsync(alice);

        Ok(await h.Service.SetRoleAsync(aliceStepped, workspace.WorkspaceId, bob.UserId, WorkspaceRole.Owner, Ct));
        var demoted = Ok(await h.Service.SetRoleAsync(aliceStepped, workspace.WorkspaceId, alice.UserId!.Value, WorkspaceRole.Viewer, Ct));
        Assert.Equal(WorkspaceRole.Viewer, demoted.Role);
        Assert.Equal(bob.UserId, Ok(await h.Service.GetWorkspaceAsync(SystemActor, workspace.WorkspaceId, Ct)).OwnerUserId);

        var bobStepped = await h.StepUpAsync(bobActor);
        Fails(await h.Service.SetRoleAsync(bobStepped, workspace.WorkspaceId, bob.UserId, WorkspaceRole.Collaborator, Ct),
            NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);
        Fails(await h.Service.RemoveMemberAsync(bobActor, workspace.WorkspaceId, bob.UserId, Ct),
            NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);

        // A non-owner may leave on their own.
        var left = Ok(await h.Service.RemoveMemberAsync(aliceStepped, workspace.WorkspaceId, alice.UserId!.Value, Ct));
        Assert.NotNull(left.RemovedAt);
        Fails(await h.Service.GetWorkspaceAsync(alice, workspace.WorkspaceId, Ct), NoeErrorCode.NotFound);
    }

    [Fact]
    public async Task RoleChanges_RequireOwner_AndFreshStepUp()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var (bob, bobActor) = await h.JoinAsync(alice, workspace.WorkspaceId, "bob");
        var (carol, _) = await h.JoinAsync(alice, workspace.WorkspaceId, "carol", WorkspaceRole.Viewer);

        var denied = Fails(await h.Service.SetRoleAsync(alice, workspace.WorkspaceId, bob.UserId, WorkspaceRole.Viewer, Ct), NoeErrorCode.PolicyDenied);
        Assert.True(IdentitySessionErrors.IsStepUpRequired(denied));
        Fails(await h.Service.RemoveMemberAsync(alice, workspace.WorkspaceId, bob.UserId, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);

        var bobStepped = await h.StepUpAsync(bobActor);
        Fails(await h.Service.SetRoleAsync(bobStepped, workspace.WorkspaceId, carol.UserId, WorkspaceRole.Collaborator, Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);

        var aliceStepped = await h.StepUpAsync(alice);
        Assert.Equal(WorkspaceRole.Viewer, Ok(await h.Service.SetRoleAsync(aliceStepped, workspace.WorkspaceId, bob.UserId, WorkspaceRole.Viewer, Ct)).Role);

        h.Time.Advance(h.Settings.StepUpWindow);
        Fails(await h.Service.SetRoleAsync(aliceStepped, workspace.WorkspaceId, bob.UserId, WorkspaceRole.Collaborator, Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
        Fails(await h.Service.SetRoleAsync(aliceStepped, workspace.WorkspaceId, bob.UserId, (WorkspaceRole)42, Ct), NoeErrorCode.ValidationFailed);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Invites
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task Invite_MintAndRedeem_StoresOnlyTheTokenHash()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var issued = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Collaborator, TimeSpan.FromHours(72), Ct));
        Assert.Equal(IdentityTokens.SecretLength, issued.Token.Length);
        Assert.Equal(h.Time.GetUtcNow().AddHours(72), issued.Invite.ExpiresAt);

        string json = h.SnapshotJson();
        Assert.DoesNotContain(issued.Token, json, StringComparison.Ordinal);
        Assert.Contains(IdentityTokens.Hash(IdentityTokenPurpose.Invite, issued.Token).Value, json, StringComparison.Ordinal);
        var stored = Assert.Single(h.Store.CreateSnapshot().Invites);
        Assert.Equal(IdentityTokens.Hash(IdentityTokenPurpose.Invite, issued.Token), stored.TokenHash);

        var dana = Ok(await h.Service.AcceptInviteAsync(issued.Token, "Dana", "dana", Passphrase.AsMemory(), Ct));
        var membership = Assert.Single(Ok(await h.Service.ListMembersAsync(alice, workspace.WorkspaceId, Ct)), m => m.UserId == dana.UserId);
        Assert.Equal(WorkspaceRole.Collaborator, membership.Role);
        Assert.Equal(alice.UserId, membership.InvitedBy);
        Assert.Equal(h.Time.GetUtcNow(), Assert.Single(h.Store.CreateSnapshot().Invites).Invite.UsedAt);
        Assert.Equal(dana, Ok(await h.Service.GetUserAsync(alice, dana.UserId, Ct)));
    }

    [Fact]
    public async Task Invite_Replay_IsRejected()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var issued = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));
        Ok(await h.Service.AcceptInviteAsync(issued.Token, "Dana", "dana", Passphrase.AsMemory(), Ct));
        Fails(await h.Service.AcceptInviteAsync(issued.Token, "Eve", "eve", Passphrase.AsMemory(), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);
        Assert.Equal(2, Ok(await h.Service.ListMembersAsync(alice, workspace.WorkspaceId, Ct)).Count);
    }

    [Fact]
    public async Task Invite_Expired_IsRejected()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var issued = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));
        h.Time.Advance(TimeSpan.FromHours(1));
        Fails(await h.Service.AcceptInviteAsync(issued.Token, "Dana", "dana", Passphrase.AsMemory(), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);
    }

    [Fact]
    public async Task Invite_Revoked_IsRejected_AndUsedInviteCannotBeRevoked()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var revoked = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));
        Ok(await h.Service.RevokeInviteAsync(alice, revoked.Invite.InviteId, Ct));
        Ok(await h.Service.RevokeInviteAsync(alice, revoked.Invite.InviteId, Ct)); // idempotent
        Fails(await h.Service.AcceptInviteAsync(revoked.Token, "Dana", "dana", Passphrase.AsMemory(), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);

        var used = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));
        Ok(await h.Service.AcceptInviteAsync(used.Token, "Dana", "dana", Passphrase.AsMemory(), Ct));
        Fails(await h.Service.RevokeInviteAsync(alice, used.Invite.InviteId, Ct), NoeErrorCode.Conflict);
    }

    [Fact]
    public async Task Invite_EnforcesTtlBounds_OwnerIssuer_AndStepUpForOwnerRole()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var ws = workspace.WorkspaceId;
        Fails(await h.Service.CreateInviteAsync(alice, ws, WorkspaceRole.Viewer, TimeSpan.Zero, Ct), NoeErrorCode.ValidationFailed);
        Fails(await h.Service.CreateInviteAsync(alice, ws, WorkspaceRole.Viewer, TimeSpan.FromHours(72).Add(TimeSpan.FromTicks(1)), Ct), NoeErrorCode.ValidationFailed);

        Fails(await h.Service.CreateInviteAsync(alice, ws, WorkspaceRole.Owner, TimeSpan.FromHours(1), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
        var ownerInvite = Ok(await h.Service.CreateInviteAsync(await h.StepUpAsync(alice), ws, WorkspaceRole.Owner, TimeSpan.FromHours(1), Ct));
        var coOwner = Ok(await h.Service.AcceptInviteAsync(ownerInvite.Token, "Olly", "olly", Passphrase.AsMemory(), Ct));
        Assert.Equal(WorkspaceRole.Owner, Assert.Single(Ok(await h.Service.ListMembersAsync(alice, ws, Ct)), m => m.UserId == coOwner.UserId).Role);

        var (_, bob) = await h.JoinAsync(alice, ws, "bob");
        Fails(await h.Service.CreateInviteAsync(await h.StepUpAsync(bob), ws, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);
        var (_, _, stranger) = await h.SignedInAsync("stranger");
        Fails(await h.Service.CreateInviteAsync(stranger, ws, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct), NoeErrorCode.NotFound);
    }

    [Fact]
    public async Task Invite_ConcurrentRedeem_HasExactlyOneWinner()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var issued = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));

        var attempts = await Task.WhenAll(Enumerable.Range(0, 8).Select(i => Task.Run(async () =>
            await h.Service.AcceptInviteAsync(issued.Token, $"User {i}", $"user{i}", Passphrase.AsMemory(), Ct))));
        Assert.Single(attempts, r => r.IsSuccess);
        Assert.All(attempts.Where(r => !r.IsSuccess), r => Assert.Equal(IdentitySessionErrors.InvalidInvite, r.Error!.Message));
        Assert.Equal(2, Ok(await h.Service.ListMembersAsync(alice, workspace.WorkspaceId, Ct)).Count);
    }

    [Theory]
    [InlineData("")]
    [InlineData("not-a-token")]
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")] // 44 chars
    [InlineData("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB")]  // non-canonical trailing bits
    public async Task Invite_MalformedOrUnknownToken_IsRejectedWithoutEcho(string token)
    {
        var h = new Harness();
        var error = Fails(await h.Service.AcceptInviteAsync(token, "Dana", "dana", Passphrase.AsMemory(), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);
        if (token.Length > 0)
            Assert.DoesNotContain(token, error.Message, StringComparison.Ordinal);
        Fails(await h.Service.AcceptInviteAsync(IdentityTokens.Generate(), "Dana", "dana", Passphrase.AsMemory(), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Device sessions, expiry, revocation, mesh binding
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task Session_OpenLookupAndBinding()
    {
        var h = new Harness();
        var (alice, issued, _) = await h.SignedInAsync("alice");
        var session = issued.Session;
        Assert.Equal(alice.UserId, session.UserId);
        Assert.Equal(h.Time.GetUtcNow() + h.Settings.SessionIdleTimeout, session.ExpiresAt);
        Assert.Equal(h.Time.GetUtcNow() + h.Settings.SessionAbsoluteLifetime, issued.AbsoluteExpiresAt);

        string json = h.SnapshotJson();
        Assert.DoesNotContain(issued.Token, json, StringComparison.Ordinal);
        Assert.Contains(IdentityTokens.Hash(IdentityTokenPurpose.Session, issued.Token).Value, json, StringComparison.Ordinal);

        Assert.Equal(session.SessionId, Ok(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, null, Ct)).SessionId);
        Assert.Equal(session.SessionId, Ok(await h.Service.ValidateSessionAsync(session.SessionId, Device, Ua, Ct)).SessionId);
        Fails(await h.Service.ValidateSessionAsync(session.SessionId, "other-device", Ua, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
        Fails(await h.Service.ValidateSessionAsync(session.SessionId, Device, IdentityTokens.ComputeUserAgentDigest("curl/8"), Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
        Fails(await h.Service.AuthenticateSessionTokenAsync(IdentityTokens.Generate(), Ua, null, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
        Fails(await h.Service.AuthenticateSessionTokenAsync("garbage", Ua, null, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

        // Wrong passphrase and unknown handle are indistinguishable.
        Fails(await h.Service.OpenSessionWithTokenAsync(alice.UserId, "wrong passphrase!!".AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Fails(await h.Service.OpenSessionByHandleWithTokenAsync("nobody", Passphrase.AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Ok(await h.Service.OpenSessionByHandleWithTokenAsync("ALICE", Passphrase.AsMemory(), "device-2", Ua, null, Ct));
        Fails(await h.Service.OpenSessionWithTokenAsync(alice.UserId, Passphrase.AsMemory(), "bad device", Ua, null, Ct), NoeErrorCode.ValidationFailed);

        var contract = Ok(await ((IIdentitySessionService)h.Service).OpenSessionAsync(alice.UserId, Passphrase.AsMemory(), "device-3", Ua, null, Ct));
        Assert.Equal("device-3", contract.DeviceId);
    }

    [Fact]
    public async Task Session_SlidesOnUse_ButNeverPastAbsoluteLifetime()
    {
        var h = new Harness(o =>
        {
            o.SessionIdleTimeout = TimeSpan.FromHours(1);
            o.SessionAbsoluteLifetime = TimeSpan.FromHours(3);
        });
        var (_, issued, _) = await h.SignedInAsync("alice");

        for (int i = 0; i < 5; i++)
        {
            h.Time.Advance(TimeSpan.FromMinutes(50));
            var slid = Ok(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, null, Ct));
            Assert.Equal(h.Time.GetUtcNow(), slid.LastSeenAt);
            Assert.True(slid.ExpiresAt <= issued.AbsoluteExpiresAt);
            if (h.Time.GetUtcNow() >= issued.AbsoluteExpiresAt - TimeSpan.FromMinutes(50))
                break;
        }

        h.Time.SetUtcNow(issued.AbsoluteExpiresAt);
        Fails(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, null, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

        // Idle expiry: no use for a full idle timeout.
        var (_, idle, _) = await h.SignedInAsync("bob");
        h.Time.Advance(TimeSpan.FromHours(1));
        Fails(await h.Service.AuthenticateSessionTokenAsync(idle.Token, Ua, null, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
    }

    [Fact]
    public async Task Session_Revocation_TakesEffectImmediately()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var aliceSession = alice.SessionId!.Value;

        var revoked = Ok(await h.Service.RevokeSessionAsync(alice, aliceSession, Ct));
        Assert.Equal(h.Time.GetUtcNow(), revoked.RevokedAt);
        Fails(await h.Service.ValidateSessionAsync(aliceSession, Device, Ua, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
        Fails(await h.Service.GetWorkspaceAsync(alice, workspace.WorkspaceId, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
        Assert.Equal(revoked.RevokedAt, Ok(await h.Service.RevokeSessionAsync(SystemActor, aliceSession, Ct)).RevokedAt);

        // A principal claiming someone else's session is refused.
        var (_, _, bob) = await h.SignedInAsync("bob");
        var forged = bob with { UserId = alice.UserId };
        Fails(await h.Service.GetWorkspaceAsync(forged, workspace.WorkspaceId, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

        // A user who shares no workspace cannot revoke someone else's session.
        var aliceAgain = Ok(await h.Service.OpenSessionWithTokenAsync(alice.UserId!.Value, Passphrase.AsMemory(), "laptop", Ua, null, Ct));
        Fails(await h.Service.RevokeSessionAsync(bob, aliceAgain.Session.SessionId, Ct), NoeErrorCode.NotFound);
        Ok(await h.Service.AuthenticateSessionTokenAsync(aliceAgain.Token, Ua, null, Ct));
    }

    [Fact]
    public async Task RevokeAllForUser_RevokesEverySession_OnlyForPermittedActors()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var (bob, bobFirst) = await h.JoinAsync(alice, workspace.WorkspaceId, "bob");
        var bobSecond = await h.SignInAgainAsync(bob, "laptop");
        var (_, strangerSession, stranger) = await h.SignedInAsync("stranger");

        Fails(await h.Service.RevokeAllForUserAsync(stranger, bob.UserId, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);
        Assert.Equal(2, Ok(await h.Service.RevokeAllForUserAsync(alice, bob.UserId, Ct))); // owner of a shared workspace
        Fails(await h.Service.ValidateSessionAsync(bobFirst.SessionId!.Value, Device, Ua, Ct), NoeErrorCode.PolicyDenied);
        Fails(await h.Service.ValidateSessionAsync(bobSecond.SessionId!.Value, "laptop", Ua, Ct), NoeErrorCode.PolicyDenied);
        Assert.Equal(0, Ok(await h.Service.RevokeAllForUserAsync(SystemActor, bob.UserId, Ct)));

        Ok(await h.Service.AuthenticateSessionTokenAsync(strangerSession.Token, Ua, null, Ct));
        Assert.Equal(1, Ok(await h.Service.RevokeAllForUserAsync(stranger, stranger.UserId!.Value, Ct)));
        Fails(await h.Service.AuthenticateSessionTokenAsync(strangerSession.Token, Ua, null, Ct), NoeErrorCode.PolicyDenied);
    }

    [Fact]
    public async Task RevokeDeviceAndPeer_CountOnlyPermittedLiveSessions()
    {
        var h = new Harness();
        var peer = PeerId.New();
        var (alice, aliceIssued, aliceActor) = await h.SignedInAsync("alice", "shared-browser", peer);
        var (_, bobIssued, _) = await h.SignedInAsync("bob", "shared-browser", peer);
        Ok(await h.Service.OpenSessionWithTokenAsync(alice.UserId, Passphrase.AsMemory(), "phone", Ua, peer, Ct));

        Assert.Equal(1, Ok(await h.Service.RevokeDeviceAsync(aliceActor, "shared-browser", Ct)));
        Ok(await h.Service.AuthenticateSessionTokenAsync(bobIssued.Token, Ua, peer, Ct));
        Fails(await h.Service.AuthenticateSessionTokenAsync(aliceIssued.Token, Ua, peer, Ct), NoeErrorCode.PolicyDenied);

        Assert.Equal(2, Ok(await h.Service.RevokeAllForPeerAsync(SystemActor, peer, Ct)));
        Fails(await h.Service.AuthenticateSessionTokenAsync(bobIssued.Token, Ua, peer, Ct), NoeErrorCode.PolicyDenied);
        Assert.Equal(0, Ok(await h.Service.RevokeAllForPeerAsync(SystemActor, peer, Ct)));
    }

    [Fact]
    public async Task MeshPeerBinding_RejectsMismatch_AndEnforcementRejectsUnknownPeer()
    {
        var bound = PeerId.New();
        var h = new Harness();
        var (_, issued, _) = await h.SignedInAsync("alice", Device, bound);
        Ok(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, bound, Ct));
        Ok(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, null, Ct));
        Fails(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, PeerId.New(), Ct), NoeErrorCode.PolicyDenied);

        var strict = new Harness(o => o.EnforceMeshPeerBinding = true);
        var (_, strictIssued, _) = await strict.SignedInAsync("alice", Device, bound);
        Ok(await strict.Service.AuthenticateSessionTokenAsync(strictIssued.Token, Ua, bound, Ct));
        Fails(await strict.Service.AuthenticateSessionTokenAsync(strictIssued.Token, Ua, null, Ct), NoeErrorCode.PolicyDenied);
    }

    [Fact]
    public async Task StepUp_VerifiesPassphrase_AndExpiresAfterWindow()
    {
        var h = new Harness();
        var (_, _, alice) = await h.SignedInAsync("alice");
        Assert.Equal(TimeSpan.FromMinutes(10), h.Settings.StepUpWindow);

        Fails(await h.Service.RequireFreshStepUpAsync(alice, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
        Fails(await h.Service.StepUpAsync(alice, "not the passphrase".AsMemory(), Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Fails(await h.Service.StepUpAsync(SystemActor, Passphrase.AsMemory(), Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotAuthenticated);

        var stepped = Ok(await h.Service.StepUpAsync(alice, Passphrase.AsMemory(), Ct));
        Assert.Equal(h.Time.GetUtcNow(), stepped.StepUpVerifiedAt);
        Assert.True(Ok(await h.Service.RequireFreshStepUpAsync(alice, Ct)));
        Assert.True(IdentitySessionService.IsStepUpFresh(stepped, h.Time.GetUtcNow(), h.Settings.StepUpWindow));

        h.Time.Advance(TimeSpan.FromMinutes(9));
        Assert.True(Ok(await h.Service.RequireFreshStepUpAsync(alice, Ct)));
        h.Time.Advance(TimeSpan.FromMinutes(1));
        Fails(await h.Service.RequireFreshStepUpAsync(alice, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
        Assert.False(IdentitySessionService.IsStepUpFresh(stepped, h.Time.GetUtcNow(), h.Settings.StepUpWindow));
        Assert.True(Ok(await h.Service.RequireFreshStepUpAsync(SystemActor, Ct)));
    }

    [Fact]
    public async Task SignIn_LocksOutAfterRepeatedFailures_DoublesTheLockout_AndResetsOnSuccess()
    {
        var h = new Harness();
        Assert.Equal(Math.Max(2, Environment.ProcessorCount / 2), h.Settings.MaxConcurrentPassphraseHashes);
        var alice = await h.CreateUserAsync("alice");
        var bob = await h.CreateUserAsync("bob");
        ValueTask<NoeResult<IssuedDeviceSession>> SignIn(UserAccount user, string passphrase) =>
            h.Service.OpenSessionWithTokenAsync(user.UserId, passphrase.AsMemory(), Device, Ua, null, Ct);

        for (var i = 0; i < 5; i++)
            Fails(await SignIn(alice, "wrong passphrase"), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);

        // Locked: even the right passphrase is refused, by id and by handle. Other accounts are unaffected.
        Fails(await SignIn(alice, Passphrase), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        Fails(await h.Service.OpenSessionByHandleWithTokenAsync("alice", Passphrase.AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        Ok(await SignIn(bob, Passphrase));

        h.Time.Advance(TimeSpan.FromSeconds(29));
        Fails(await SignIn(alice, Passphrase), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        h.Time.Advance(TimeSpan.FromSeconds(1));

        // The next failure doubles the lockout to 60 seconds.
        Fails(await SignIn(alice, "wrong passphrase"), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        h.Time.Advance(TimeSpan.FromSeconds(59));
        Fails(await SignIn(alice, Passphrase), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        h.Time.Advance(TimeSpan.FromSeconds(1));
        var session = Ok(await SignIn(alice, Passphrase));

        // Success resets the count: four fresh failures do not lock.
        for (var i = 0; i < 4; i++)
            Fails(await SignIn(alice, "wrong passphrase"), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Ok(await SignIn(alice, Passphrase));

        // Step-up shares the account's counter.
        var actor = IdentitySessionService.ToPrincipal(session.Session);
        for (var i = 0; i < 5; i++)
            Fails(await h.Service.StepUpAsync(actor, "wrong passphrase".AsMemory(), Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Fails(await h.Service.StepUpAsync(actor, Passphrase.AsMemory(), Ct), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        Fails(await SignIn(alice, Passphrase), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
    }

    [Fact]
    public async Task SignIn_UnknownHandlesLockOutLikeRealAccounts_AndLockoutIsCapped()
    {
        var h = new Harness(o => o.MaxSignInLockout = TimeSpan.FromMinutes(1));
        for (var i = 0; i < 5; i++)
            Fails(await h.Service.OpenSessionByHandleWithTokenAsync("ghost", Passphrase.AsMemory(), Device, Ua, null, Ct),
                NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Fails(await h.Service.OpenSessionByHandleWithTokenAsync("ghost", Passphrase.AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);

        // Doubling never passes the configured cap, and retrying the moment a capped lockout ends keeps it at the cap.
        ValueTask<NoeResult<IssuedDeviceSession>> Guess() =>
            h.Service.OpenSessionByHandleWithTokenAsync("ghost", "nope".AsMemory(), Device, Ua, null, Ct);
        h.Time.Advance(TimeSpan.FromSeconds(30));
        Fails(await Guess(), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        for (var round = 0; round < 3; round++)
        {
            h.Time.Advance(TimeSpan.FromSeconds(59));
            Fails(await Guess(), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
            h.Time.Advance(TimeSpan.FromSeconds(1));
            Fails(await Guess(), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
            Fails(await Guess(), NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        }

        // Only a quiet period longer than the cap forgives the earlier failures.
        h.Time.Advance(TimeSpan.FromMinutes(2));
        Fails(await Guess(), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        Fails(await Guess(), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
    }

    [Fact]
    public async Task RRet15aM5_LockedKeysNeverGrowPastTheBound_AndHandleSpraysCannotUnlockRealAccounts()
    {
        const int bound = 16;
        var h = new Harness(o =>
        {
            o.MaxTrackedSignInKeys = bound;
            o.MaxFailedSignInAttempts = 1;
            o.MaxSignInLockout = TimeSpan.FromMinutes(10);
        });
        var alice = await h.CreateUserAsync("alice");
        Fails(await h.Service.OpenSessionWithTokenAsync(alice.UserId, "wrong passphrase".AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);

        // Every sprayed handle locks on its first failure, so the table fills with nothing but locked keys.
        for (var i = 0; i < bound * 3; i++)
        {
            h.Time.Advance(TimeSpan.FromMilliseconds(10));
            Fails(await h.Service.OpenSessionByHandleWithTokenAsync($"ghost{i}", "nope".AsMemory(), Device, Ua, null, Ct),
                NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
            Assert.True(TrackedSignInKeys(h.Service) <= bound);
        }

        Assert.Equal(bound, TrackedSignInKeys(h.Service));
        // The real account stays locked; the newest sprayed handle is still tracked and locked.
        Fails(await h.Service.OpenSessionWithTokenAsync(alice.UserId, Passphrase.AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        Fails(await h.Service.OpenSessionByHandleWithTokenAsync($"ghost{bound * 3 - 1}", "nope".AsMemory(), Device, Ua, null, Ct),
            NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
    }

    private static int TrackedSignInKeys(IdentitySessionService service)
    {
        const BindingFlags Private = BindingFlags.NonPublic | BindingFlags.Instance;
        object limiter = typeof(IdentitySessionService).GetField("_limiter", Private)!.GetValue(service)!;
        var entries = (System.Collections.ICollection)limiter.GetType().GetField("_entries", Private)!.GetValue(limiter)!;
        return entries.Count;
    }

    [Fact]
    public async Task InstanceAdmin_ComesOnlyFromBootstrapOrExplicitGrant_NeverFromCreatingAWorkspace()
    {
        var h = new Harness();
        var (_, rootIssued, _) = await h.SignedInAsync("root");
        var (bobUser, bobIssued, bob) = await h.SignedInAsync("bob");
        var workspace = Ok(await h.Service.CreateWorkspaceAsync(bob, "Bob's team", "#112233", Ct));

        var bobInWorkspace = Ok(await h.Service.ResolvePrincipalAsync(bobIssued.Session, workspace.WorkspaceId, Ct));
        Assert.Equal(WorkspaceRole.Owner, bobInWorkspace.WorkspaceRole);
        Assert.Equal(workspace.WorkspaceId, bobInWorkspace.WorkspaceId);
        Assert.False(bobInWorkspace.IsInstanceAdmin);
        Assert.True(Ok(await h.Service.ResolvePrincipalAsync(rootIssued.Session, null, Ct)).IsInstanceAdmin);
        Fails(await h.Service.ResolvePrincipalAsync(rootIssued.Session, workspace.WorkspaceId, Ct), NoeErrorCode.NotFound);
        Assert.True(await h.Service.IsActiveMemberAsync(bobUser.UserId, workspace.WorkspaceId, WorkspaceRole.Owner, Ct));
        Assert.False(await h.Service.IsActiveMemberAsync(bobUser.UserId, workspace.WorkspaceId, WorkspaceRole.Collaborator, Ct));

        // A workspace owner cannot promote itself, even after step-up.
        var bobStepped = await h.StepUpAsync(bob);
        Fails(await h.Service.SetInstanceAdminAsync(bobStepped, bobUser.UserId, true, Ct), NoeErrorCode.PolicyDenied);

        // The vault refuses a reserved global secret to the non-admin workspace creator.
        var policy = NSubstitute.Substitute.For<IPolicyEngine>();
        NSubstitute.SubstituteExtensions.Returns(
            policy.AuthorizeAsync(NSubstitute.Arg.Any<Principal>(), NSubstitute.Arg.Any<Capability>(), NSubstitute.Arg.Any<ResourceRef>(),
                NSubstitute.Arg.Any<CancellationToken>()),
            ValueTask.FromResult(new Decision(true)));
        var keys = new Noe.Secrets.Crypto.VaultKeyRing(Noe.Secrets.Crypto.VaultKeyMaterial.Generate(clock: h.Time), h.Time);
        using var vault = new Noe.Secrets.Service.VaultService(keys, clock: h.Time, policy: policy, membership: h.Service);
        var reserved = Ok(await vault.WriteAsync(SystemActor, SecretScope.Global, null, "github_app_private_key", "pem-bytes"u8.ToArray(), Ct));
        var steppedOwner = bobInWorkspace with { StepUpVerifiedAt = h.Time.GetUtcNow() };
        Fails(await vault.ReadAsync(steppedOwner, reserved.Scope, null, reserved.SecretId, _ => { }, Ct), NoeErrorCode.PolicyDenied);

        // An explicit grant by trusted code makes an instance admin; the last one cannot be demoted.
        Ok(await h.Service.SetInstanceAdminAsync(SystemActor, bobUser.UserId, true, Ct));
        var bobAdmin = Ok(await h.Service.ResolvePrincipalAsync(bobIssued.Session, workspace.WorkspaceId, Ct));
        Assert.True(bobAdmin.IsInstanceAdmin);
        Assert.True((await vault.ReadAsync(bobAdmin with { StepUpVerifiedAt = h.Time.GetUtcNow() }, reserved.Scope, null,
            reserved.SecretId, _ => { }, Ct)).IsSuccess);
        Ok(await h.Service.SetInstanceAdminAsync(SystemActor, bobUser.UserId, false, Ct));
        var root = Ok(await h.Service.ResolvePrincipalAsync(rootIssued.Session, null, Ct));
        Fails(await h.Service.SetInstanceAdminAsync(SystemActor, root.UserId!.Value, false, Ct), NoeErrorCode.Conflict);

        var carol = Ok(await h.Service.CreateUserAsync(SystemActor, "Carol", "carol", Passphrase.AsMemory(), instanceAdmin: true, Ct));
        var carolSession = Ok(await h.Service.OpenSessionWithTokenAsync(carol.UserId, Passphrase.AsMemory(), Device, Ua, null, Ct));
        Assert.True(Ok(await h.Service.ResolvePrincipalAsync(carolSession.Session, null, Ct)).IsInstanceAdmin);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Desktop bootstrap exchange (§18.8)
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task Bootstrap_ExchangesOnce_AndStoresOnlyTheHash()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var code = Ok(await h.Service.MintBootstrapCodeAsync(alice.UserId!.Value, workspace.WorkspaceId, ct: Ct));
        Assert.Equal(IdentityTokens.SecretLength, code.Code.Length);
        Assert.Equal(h.Time.GetUtcNow().AddSeconds(60), code.ExpiresAt);

        string json = h.SnapshotJson();
        Assert.DoesNotContain(code.Code, json, StringComparison.Ordinal);
        Assert.Equal(IdentityTokens.Hash(IdentityTokenPurpose.BootstrapCode, code.Code), Assert.Single(h.Store.CreateSnapshot().BootstrapCodes).CodeHash);

        var exchange = new BootstrapCodeExchange(code.Code, "desktop-shell", Ua);
        var issued = Ok(await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct));
        Assert.Equal(alice.UserId, issued.Session.UserId);
        Assert.Equal("desktop-shell", issued.Session.DeviceId);
        Assert.Equal(workspace.WorkspaceId, issued.WorkspaceId);
        Assert.Equal(issued.Session.SessionId, Ok(await h.Service.AuthenticateSessionTokenAsync(issued.Token, Ua, null, Ct)).SessionId);

        Fails(await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
        Fails(await h.Service.ExchangeBootstrapCodeAsync(exchange, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
        var consumed = Assert.Single(h.Store.CreateSnapshot().BootstrapCodes);
        Assert.Equal(issued.Session.SessionId, consumed.SessionId);
        Assert.DoesNotContain(issued.Token, h.SnapshotJson(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task Bootstrap_ExpiredCode_FailsAndStaysBurned()
    {
        var h = new Harness();
        var alice = await h.CreateUserAsync("alice");
        var code = Ok(await h.Service.MintBootstrapCodeAsync(alice.UserId, null, TimeSpan.FromSeconds(30), Ct));
        h.Time.Advance(TimeSpan.FromSeconds(30));
        var exchange = new BootstrapCodeExchange(code.Code, "desktop-shell", Ua);
        Fails(await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
        var burned = Assert.Single(h.Store.CreateSnapshot().BootstrapCodes);
        Assert.Equal(h.Time.GetUtcNow(), burned.ConsumedAt);
        Assert.Null(burned.SessionId);
        Assert.Empty(h.Store.CreateSnapshot().Sessions);
        Fails(await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct), NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);

        // Expired rows are swept on the next mint.
        h.Time.Advance(TimeSpan.FromSeconds(1));
        Ok(await h.Service.MintBootstrapCodeAsync(alice.UserId, null, null, Ct));
        Assert.DoesNotContain(h.Store.CreateSnapshot().BootstrapCodes, c => c.CodeHash == burned.CodeHash);
    }

    [Fact]
    public async Task Bootstrap_InvalidCodes_FailClosed()
    {
        var h = new Harness();
        var (_, sessionIssued, _) = await h.SignedInAsync("alice");
        foreach (var bogus in new[] { IdentityTokens.Generate(), "short", "", sessionIssued.Token })
        {
            Fails(await h.Service.ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(bogus, "desktop-shell", Ua), Ct),
                NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
        }

        var alice = sessionIssued.Session.UserId;
        var code = Ok(await h.Service.MintBootstrapCodeAsync(alice, null, null, Ct));
        Fails(await h.Service.ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(code.Code, "bad device id", Ua), Ct), NoeErrorCode.ValidationFailed);
        Ok(await h.Service.ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(code.Code, "desktop-shell", Ua), Ct)); // not burned by bad input

        Fails(await h.Service.MintBootstrapCodeAsync(alice, null, TimeSpan.FromSeconds(61), Ct), NoeErrorCode.ValidationFailed);
        Fails(await h.Service.MintBootstrapCodeAsync(alice, null, TimeSpan.Zero, Ct), NoeErrorCode.ValidationFailed);
        Fails(await h.Service.MintBootstrapCodeAsync(UserId.New(), null, null, Ct), NoeErrorCode.NotFound);
        Fails(await h.Service.MintBootstrapCodeAsync(alice, WorkspaceId.New(), null, Ct), NoeErrorCode.NotFound);
    }

    [Fact]
    public async Task Bootstrap_ConcurrentExchange_HasExactlyOneWinner()
    {
        var h = new Harness();
        var alice = await h.CreateUserAsync("alice");
        var code = Ok(await h.Service.MintBootstrapCodeAsync(alice.UserId, null, null, Ct));
        var exchange = new BootstrapCodeExchange(code.Code, "desktop-shell", Ua);

        var attempts = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(async () =>
            await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct))));
        Assert.Single(attempts, r => r.IsSuccess);
        Assert.Single(h.Store.CreateSnapshot().Sessions);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Secrets never leak; tokens and verifiers
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task RawSecrets_NeverAppearInToStringOrExceptionText()
    {
        var h = new Harness();
        var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
        var invite = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));
        var code = Ok(await h.Service.MintBootstrapCodeAsync(alice.UserId!.Value, null, null, Ct));
        var exchange = new BootstrapCodeExchange(code.Code, "desktop-shell", Ua);
        var issued = Ok(await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct));

        Assert.DoesNotContain(invite.Token, invite.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(code.Code, code.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(code.Code, exchange.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(issued.Token, issued.ToString(), StringComparison.Ordinal);

        var user = Assert.Single(h.Store.CreateSnapshot().Users);
        Assert.StartsWith("pbkdf2-sha256$", user.PassphraseVerifier, StringComparison.Ordinal);
        Assert.DoesNotContain(user.PassphraseVerifier!, user.ToString(), StringComparison.Ordinal);
        Assert.DoesNotContain(Passphrase, h.SnapshotJson(), StringComparison.Ordinal);

        string malformed = issued.Token + "!";
        var ex = Assert.Throws<FormatException>(() => IdentityTokens.Hash(IdentityTokenPurpose.Session, malformed));
        Assert.DoesNotContain(issued.Token, ex.ToString(), StringComparison.Ordinal);

        var replay = await h.Service.ExchangeBootstrapCodeWithTokenAsync(exchange, Ct);
        Assert.DoesNotContain(code.Code, replay.Error!.ToString(), StringComparison.Ordinal);
        var replayInvite = await h.Service.AcceptInviteAsync(invite.Token + "x", "Dana", "dana", Passphrase.AsMemory(), Ct);
        Assert.DoesNotContain(invite.Token, replayInvite.Error!.ToString(), StringComparison.Ordinal);
    }

    [Fact]
    public void Tokens_AreRandom_Canonical_AndPurposeSeparated()
    {
        var tokens = Enumerable.Range(0, 64).Select(_ => IdentityTokens.Generate()).ToHashSet();
        Assert.Equal(64, tokens.Count);
        Assert.All(tokens, t => Assert.Matches("^[A-Za-z0-9_-]{43}$", t));

        string token = tokens.First();
        var session = IdentityTokens.Hash(IdentityTokenPurpose.Session, token);
        var invite = IdentityTokens.Hash(IdentityTokenPurpose.Invite, token);
        var bootstrap = IdentityTokens.Hash(IdentityTokenPurpose.BootstrapCode, token);
        Assert.Equal(3, new[] { session, invite, bootstrap }.Distinct().Count());
        Assert.True(IdentityTokens.DigestsEqual(session, IdentityTokens.Hash(IdentityTokenPurpose.Session, token)));
        Assert.False(IdentityTokens.DigestsEqual(session, invite));
        Assert.False(IdentityTokens.TryHash(IdentityTokenPurpose.Session, token + "=", out _));
        Assert.False(IdentityTokens.TryHash(IdentityTokenPurpose.Session, token[..42] + "+", out _));
        Assert.False(IdentityTokens.TryHash(IdentityTokenPurpose.Session, null, out _));

        // Flipping the two unused low bits of the last character decodes to the same bytes; only the canonical form is accepted.
        const string alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        string nonCanonical = token[..42] + alphabet[alphabet.IndexOf(token[42], StringComparison.Ordinal) ^ 1];
        Assert.False(IdentityTokens.TryHash(IdentityTokenPurpose.Session, nonCanonical, out _));
    }

    [Fact]
    public void PassphraseVerifier_IsSaltedConstantTime_AndNormalizesNfkc()
    {
        var a = PassphraseVerifier.Create("pässphrase-ﬁne", PassphraseVerifier.MinimumIterations);
        var b = PassphraseVerifier.Create("pässphrase-ﬁne", PassphraseVerifier.MinimumIterations);
        Assert.NotEqual(a, b);
        Assert.True(PassphraseVerifier.Verify("pässphrase-ﬁne", a));
        Assert.True(PassphraseVerifier.Verify("pa\u0308ssphrase-fine", a)); // NFKC: combining umlaut and ligature
        Assert.False(PassphraseVerifier.Verify("passphrase-fine", a));
        Assert.False(PassphraseVerifier.Verify("x", "pbkdf2-sha256$10$AAAA$AAAA"));
        Assert.False(PassphraseVerifier.Verify("x", "garbage"));
        Assert.False(PassphraseVerifier.Verify("x", null));
        Assert.False(PassphraseVerifier.Verify("\ud800", a));
    }

    // ---------------------------------------------------------------------------------------------------------------
    // Store
    // ---------------------------------------------------------------------------------------------------------------

    [Fact]
    public async Task Store_FailedUnitOfWork_PersistsNothing()
    {
        var store = new InMemoryIdentityStore();
        var account = new UserAccount(UserId.New(), "A", "alice", "#000000", DateTimeOffset.UnixEpoch);
        await Assert.ThrowsAsync<InvalidOperationException>(async () => await store.ExecuteAsync<int>(tx =>
        {
            tx.PutUser(new IdentityUserRecord(account, null));
            throw new InvalidOperationException("abort");
        }, Ct));
        Assert.Empty(store.CreateSnapshot().Users);

        await store.ExecuteAsync(tx => { tx.PutUser(new IdentityUserRecord(account, null)); return 0; }, Ct);
        var other = account with { UserId = UserId.New(), Handle = "ALICE" };
        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
            await store.ExecuteAsync(tx => { tx.PutUser(new IdentityUserRecord(other, null)); return 0; }, Ct));
        Assert.Single(store.CreateSnapshot().Users);
    }

    [Fact]
    public async Task JsonPersistence_SurvivesRestart_WithoutRawSecrets()
    {
        string dir = Path.Combine(Path.GetTempPath(), "noe-identity-" + Guid.NewGuid().ToString("N"));
        string path = Path.Combine(dir, "identity.json");
        try
        {
            var h = new Harness(persistence: new AtomicJsonIdentityStorePersistence(path));
            var (alice, workspace) = await h.OwnerWithWorkspaceAsync();
            var issued = Ok(await h.Service.OpenSessionWithTokenAsync(alice.UserId!.Value, Passphrase.AsMemory(), "laptop", Ua, PeerId.New(), Ct));
            var invite = Ok(await h.Service.CreateInviteAsync(alice, workspace.WorkspaceId, WorkspaceRole.Viewer, TimeSpan.FromHours(1), Ct));

            string text = await File.ReadAllTextAsync(path, Ct);
            Assert.DoesNotContain(issued.Token, text, StringComparison.Ordinal);
            Assert.DoesNotContain(invite.Token, text, StringComparison.Ordinal);
            Assert.Empty(Directory.GetFiles(dir, "*.tmp"));
            if (!OperatingSystem.IsWindows())
                Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));

            var reloaded = new IdentitySessionService(
                new InMemoryIdentityStore(new AtomicJsonIdentityStorePersistence(path)), MsOptions.Create(h.Settings), h.Time);
            Assert.Equal(issued.Session.SessionId, Ok(await reloaded.AuthenticateSessionTokenAsync(issued.Token, Ua, null, Ct)).SessionId);
            Assert.Equal(workspace, Ok(await reloaded.GetWorkspaceAsync(SystemActor, workspace.WorkspaceId, Ct)));
            Ok(await reloaded.AcceptInviteAsync(invite.Token, "Dana", "dana", Passphrase.AsMemory(), Ct));
        }
        finally
        {
            if (Directory.Exists(dir))
                Directory.Delete(dir, recursive: true);
        }
    }

    // ---------------------------------------------------------------------------------------------------------------
    // HostOriginCsrfGuard
    // ---------------------------------------------------------------------------------------------------------------

    private static HostOriginCsrfGuard Guard(Action<NoeHostGuardOptions>? configure = null)
    {
        var options = new NoeHostGuardOptions();
        options.AllowedHosts.Add("noe.mesh.example:8443");
        options.PublicHosts.Add("hooks.example.com");
        options.AddLoopbackHosts(18400);
        configure?.Invoke(options);
        return new HostOriginCsrfGuard(options);
    }

    private static HostGuardRequest Req(
        string method = "GET",
        string path = "/",
        string? host = "noe.mesh.example:8443",
        string? origin = null,
        string scheme = "https",
        NoeRequestSurface surface = NoeRequestSurface.Private,
        bool loopback = false,
        string? csrf = null,
        string? secFetchSite = null,
        bool webSocket = false) =>
        new(method, path, scheme, host, origin, surface, loopback, csrf, secFetchSite, webSocket);

    [Fact]
    public void FleetReporterGuardExemptsOnlyExactPrivateMachinePost()
    {
        var guard = Guard();
        const string path = HostOriginCsrfGuard.FleetReportPath;
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("POST", path)).Session);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req("POST", path, host: "other.example")).Verdict);
        Assert.Equal(HostGuardVerdict.NotFound, guard.Evaluate(Req("POST", path, host: "hooks.example.com",
            surface: NoeRequestSurface.Public)).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("POST", path, origin: "https://other.example")).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("POST", path, secFetchSite: "same-origin")).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("POST", path + "/")).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("POST", "/api/fleet/nodes/heartbeat")).Verdict);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", path)).Session);
    }

    [Fact]
    public void FleetWorkerGuardExemptsOnlyMachineConnections()
    {
        var guard = Guard();
        const string socket = HostOriginCsrfGuard.FleetWorkerPath, package = HostOriginCsrfGuard.FleetWorkerPackagePath;
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("GET", socket, webSocket: true)).Session);
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("GET", package)).Session);
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("HEAD", package)).Session);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req("GET", socket, host: "other.example", webSocket: true)).Verdict);
        Assert.Equal(HostGuardVerdict.NotFound, guard.Evaluate(Req("GET", socket, host: "hooks.example.com",
            surface: NoeRequestSurface.Public, webSocket: true)).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("GET", socket, origin: "https://other.example", webSocket: true)).Verdict);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", socket)).Session);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", package, secFetchSite: "same-origin")).Session);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("POST", package)).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("GET", socket + "/other", webSocket: true)).Verdict);
    }

    [Theory]
    [InlineData("noe.mesh.example:8443")]
    [InlineData("NOE.Mesh.Example:8443")]
    [InlineData("noe.mesh.example.:8443")]
    public void Guard_AllowListedHost_Passes(string host)
    {
        var decision = Guard().Evaluate(Req(host: host));
        Assert.Equal(HostGuardVerdict.Allow, decision.Verdict);
        Assert.Equal(SessionRequirement.Required, decision.Session);
    }

    [Theory]
    [InlineData("evil.com")]
    [InlineData("evil.com:8443")]
    [InlineData("noe.mesh.example")]       // https default port 443 is not 8443
    [InlineData("noe.mesh.example:9999")]
    [InlineData("noe.mesh.example.evil.com:8443")]
    [InlineData("")]
    [InlineData(null)]
    [InlineData("user@noe.mesh.example:8443")]
    [InlineData("noe.mesh.example:8443,evil.com")]
    [InlineData("noe.mesh.example:0")]
    [InlineData("[::1")]
    [InlineData("::1")]
    [InlineData("[fe80::1%25eth0]:18400")]
    public void Guard_DnsRebindingAndMalformedHosts_Get421(string? host)
    {
        var decision = Guard().Evaluate(Req(host: host));
        Assert.Equal(HostGuardVerdict.UnknownHost, decision.Verdict);
        Assert.Equal(421, decision.StatusCode);
    }

    [Fact]
    public void Guard_EmptyAllowList_RejectsEverything()
    {
        var guard = new HostOriginCsrfGuard(new NoeHostGuardOptions());
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req()).Verdict);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req(host: "127.0.0.1:18400", scheme: "http", loopback: true)).Verdict);
        Assert.Throws<ArgumentException>(() => Guard(o => o.AllowedHosts.Add("bad host")));
        Assert.Throws<ArgumentException>(() => Guard(o => o.TrustedOrigins.Add("noe.mesh.example")));
    }

    [Theory]
    [InlineData("127.0.0.1:18400", "http://127.0.0.1:18400")]
    [InlineData("localhost:18400", "http://localhost:18400")]
    [InlineData("[::1]:18400", "http://[::1]:18400")]
    [InlineData("[0:0:0:0:0:0:0:1]:18400", "http://[::1]:18400")]
    public void Guard_LoopbackHosts_WorkWhenConfigured(string host, string origin)
    {
        var guard = Guard();
        Assert.Equal(HostGuardVerdict.Allow, guard.Evaluate(Req("GET", "/", host, scheme: "http", surface: NoeRequestSurface.Loopback, loopback: true)).Verdict);
        Assert.Equal(HostGuardVerdict.Allow, guard.Evaluate(Req("POST", "/cmd/send", host, origin, "http", NoeRequestSurface.Loopback, true, csrf: "1")).Verdict);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req(host: host.Replace("18400", "18401", StringComparison.Ordinal), scheme: "http")).Verdict);
        Assert.Equal(HostGuardVerdict.UnknownHost, Guard().Evaluate(Req(host: "127.0.0.1", scheme: "http")).Verdict);
    }

    [Theory]
    [InlineData("https://evil.com")]
    [InlineData("https://noe.mesh.example.evil.com:8443")]
    [InlineData("http://noe.mesh.example:8443")]   // scheme mismatch
    [InlineData("https://noe.mesh.example")]       // port mismatch (443)
    [InlineData("https://noe.mesh.example:8443/path")]
    [InlineData("null")]
    [InlineData("file://")]
    public void Guard_CrossOriginUnsafeRequests_Get403(string origin)
    {
        var decision = Guard().Evaluate(Req("POST", "/cmd/threads/send", origin: origin, csrf: "1"));
        Assert.Equal(HostGuardVerdict.CrossOrigin, decision.Verdict);
        Assert.Equal(403, decision.StatusCode);
    }

    [Fact]
    public void Guard_OriginRules_MissingOriginAndTrustedOrigins()
    {
        Assert.Equal(HostGuardVerdict.CrossOrigin, Guard().Evaluate(Req("POST", "/cmd/x", csrf: "1")).Verdict);

        var lenient = Guard(o => o.RequireOriginOnUnsafeMethods = false);
        Assert.Equal(HostGuardVerdict.Allow, lenient.Evaluate(Req("POST", "/cmd/x", csrf: "1")).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, lenient.Evaluate(Req("POST", "/cmd/x", csrf: "1", secFetchSite: "cross-site")).Verdict);
        Assert.Equal(HostGuardVerdict.Allow, lenient.Evaluate(Req("POST", "/cmd/x", csrf: "1", secFetchSite: "same-origin")).Verdict);

        var proxied = Guard(o => o.TrustedOrigins.Add("https://noe.example.com"));
        Assert.Equal(HostGuardVerdict.Allow, proxied.Evaluate(Req("POST", "/cmd/x", origin: "https://NOE.example.com:443", csrf: "1")).Verdict);
        Assert.Equal(HostGuardVerdict.Allow, proxied.Evaluate(Req("PATCH", "/cmd/x", origin: "https://noe.mesh.example:8443", csrf: "1")).Verdict);
    }

    [Theory]
    [InlineData("POST", null, HostGuardVerdict.MissingCsrfHeader)]
    [InlineData("PUT", "", HostGuardVerdict.MissingCsrfHeader)]
    [InlineData("DELETE", "   ", HostGuardVerdict.MissingCsrfHeader)]
    [InlineData("post", null, HostGuardVerdict.MissingCsrfHeader)]
    [InlineData("PROPFIND", null, HostGuardVerdict.MissingCsrfHeader)]
    [InlineData("POST", "1", HostGuardVerdict.Allow)]
    [InlineData("PATCH", "1", HostGuardVerdict.Allow)]
    [InlineData("DELETE", "0193f0c2-7a1e-7c3d-9b55-0d6b2f1f3a10", HostGuardVerdict.Allow)]
    public void Guard_CommandsRequireCsrfHeader(string method, string? csrf, HostGuardVerdict expected)
    {
        var decision = Guard().Evaluate(Req(method, "/cmd/threads/send", origin: "https://noe.mesh.example:8443", csrf: csrf));
        Assert.Equal(expected, decision.Verdict);
    }

    [Fact]
    public void Guard_Hooks_OnPublicListener_BypassCsrfAndSession()
    {
        var guard = Guard();
        var hook = guard.Evaluate(Req("POST", "/hooks/github", "hooks.example.com", surface: NoeRequestSurface.Public));
        Assert.Equal(HostGuardVerdict.Allow, hook.Verdict);
        Assert.Equal(SessionRequirement.None, hook.Session);
        Assert.Equal(HostGuardVerdict.Allow, guard.Evaluate(Req("POST", "/hooks", "hooks.example.com:443", origin: "https://github.com", surface: NoeRequestSurface.Public)).Verdict);

        Assert.Equal(HostGuardVerdict.NotFound, guard.Evaluate(Req("POST", "/cmd/x", "hooks.example.com", surface: NoeRequestSurface.Public)).Verdict);
        Assert.Equal(HostGuardVerdict.NotFound, guard.Evaluate(Req("GET", "/hooksx", "hooks.example.com", surface: NoeRequestSurface.Public)).Verdict);
        Assert.Equal(HostGuardVerdict.NotFound, guard.Evaluate(Req("POST", "/hooks/../cmd/x", "hooks.example.com", surface: NoeRequestSurface.Public)).Verdict);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req("POST", "/hooks/github", "evil.com", surface: NoeRequestSurface.Public)).Verdict);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req("POST", "/hooks/github", "noe.mesh.example:8443", surface: NoeRequestSurface.Public)).Verdict);

        // On the private listener /hooks/* gets no exemption.
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("POST", "/hooks/github")).Verdict);
    }

    [Fact]
    public void Guard_PathExemptions_AreNarrow()
    {
        var guard = Guard();
        foreach (string path in new[] { "/s/demo", "/s/share-token", "/favicon.ico" })
        {
            Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("GET", path)).Session);
            Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("HEAD", path)).Session);
            Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("POST", path, origin: "https://noe.mesh.example:8443", csrf: "1")).Session);
            Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req("GET", path, host: "evil.com")).Verdict);
        }
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", "/s/../cmd/x")).Session);
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("GET", "/css/noe.css")).Session);
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("GET", "/sw.js")).Session);
        Assert.Equal(SessionRequirement.None, guard.Evaluate(Req("HEAD", "/manifest.webmanifest")).Session);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", "/cssx")).Session);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", "/css/../cmd/x")).Session);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("GET", "/CSS/noe.css")).Session);
        Assert.Equal(SessionRequirement.Required, guard.Evaluate(Req("POST", "/css/x", origin: "https://noe.mesh.example:8443", csrf: "1")).Session);

        var health = guard.Evaluate(Req("GET", "/_noe/livez", host: "172.17.0.2:8443"));
        Assert.Equal(HostGuardVerdict.Allow, health.Verdict);
        Assert.Equal(SessionRequirement.None, health.Session);
        Assert.Equal(HostGuardVerdict.UnknownHost, guard.Evaluate(Req("POST", "/_noe/livez", host: "evil.com")).Verdict);

        var bootstrap = guard.Evaluate(Req("POST", "/auth/bootstrap", "127.0.0.1:18400", "http://127.0.0.1:18400", "http", NoeRequestSurface.Loopback, true, csrf: "1"));
        Assert.Equal(HostGuardVerdict.Allow, bootstrap.Verdict);
        Assert.Equal(SessionRequirement.Optional, bootstrap.Session);
        Assert.Equal(HostGuardVerdict.CrossOrigin,
            guard.Evaluate(Req("POST", "/auth/bootstrap", "127.0.0.1:18400", "https://evil.com", "http", NoeRequestSurface.Loopback, true, csrf: "1")).Verdict);
    }

    [Fact]
    public void Guard_WebSocketUpgrade_ChecksOrigin()
    {
        var guard = Guard();
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("GET", "/pty/1", origin: "https://evil.com", webSocket: true)).Verdict);
        Assert.Equal(HostGuardVerdict.CrossOrigin, guard.Evaluate(Req("GET", "/pty/1", webSocket: true)).Verdict);
        Assert.Equal(HostGuardVerdict.Allow, guard.Evaluate(Req("GET", "/pty/1", origin: "https://noe.mesh.example:8443", webSocket: true)).Verdict);
    }

    [Fact]
    public void Guard_AnonymousLoopbackDemo_IsOffByDefault_AndLoopbackOnly()
    {
        var loopbackReq = Req("GET", "/", "127.0.0.1:18400", scheme: "http", surface: NoeRequestSurface.Loopback, loopback: true);
        Assert.False(new NoeHostGuardOptions().AllowAnonymousLoopbackDemo);
        Assert.Equal(SessionRequirement.Required, Guard().Evaluate(loopbackReq).Session);

        var demo = Guard(o => o.AllowAnonymousLoopbackDemo = true);
        var allowed = demo.Evaluate(loopbackReq);
        Assert.Equal(SessionRequirement.Optional, allowed.Session);
        Assert.True(allowed.AnonymousDemo);
        Assert.Equal(SessionRequirement.Required, demo.Evaluate(loopbackReq with { IsLoopbackConnection = false }).Session);
        Assert.Equal(SessionRequirement.Required, demo.Evaluate(Req(loopback: true)).Session); // mesh hostname, not loopback
        Assert.Equal(HostGuardVerdict.MissingCsrfHeader,
            demo.Evaluate(loopbackReq with { Method = "POST", Origin = "http://127.0.0.1:18400" }).Verdict);
    }

    // ---------------------------------------------------------------------------------------------------------------
    // NoeHostGuardsMiddleware
    // ---------------------------------------------------------------------------------------------------------------

    private sealed class Pipeline
    {
        public Pipeline(Harness harness, Action<NoeHostGuardOptions>? guards = null, Action<NoeHostGuardsMiddlewareOptions>? middleware = null)
        {
            Options = new NoeHostGuardOptions();
            Options.AllowedHosts.Add("noe.mesh.example:8443");
            Options.PublicHosts.Add("hooks.example.com");
            Options.AddLoopbackHosts(18400);
            guards?.Invoke(Options);
            var settings = new NoeHostGuardsMiddlewareOptions();
            middleware?.Invoke(settings);
            Middleware = new NoeHostGuardsMiddleware(
                ctx =>
                {
                    Reached = ctx;
                    return Task.CompletedTask;
                },
                new HostOriginCsrfGuard(Options),
                settings,
                harness.Service);
        }

        public NoeHostGuardOptions Options { get; }
        public NoeHostGuardsMiddleware Middleware { get; }
        public HttpContext? Reached { get; private set; }

        public async Task<HttpContext> SendAsync(
            string method, string path, string host = "127.0.0.1:18400", string scheme = "http",
            string? cookie = null, string? origin = null, bool csrf = false, string? accept = null)
        {
            Reached = null;
            var context = new DefaultHttpContext();
            context.Request.Method = method;
            context.Request.Path = path;
            context.Request.Scheme = scheme;
            context.Request.Host = new HostString(host);
            context.Request.Headers.UserAgent = "Mozilla/5.0 (X11; Linux) NoeTest/1.0";
            context.Connection.RemoteIpAddress = IPAddress.Loopback;
            if (cookie is not null)
                context.Request.Headers.Cookie = cookie;
            if (origin is not null)
                context.Request.Headers.Origin = origin;
            if (csrf)
                context.Request.Headers["X-Noe-Csrf"] = "1";
            if (accept is not null)
                context.Request.Headers.Accept = accept;
            await Middleware.InvokeAsync(context);
            return context;
        }
    }

    [Theory]
    [InlineData("GET", "/s/demo")]
    [InlineData("HEAD", "/s/token")]
    [InlineData("GET", "/favicon.ico")]
    [InlineData("HEAD", "/favicon.ico")]
    public async Task Middleware_AnonymousSnapshotAndIconReachAppWithoutLogin(string method, string path)
    {
        var pipeline = new Pipeline(new Harness());
        var context = await pipeline.SendAsync(method, path, accept: "text/html");
        Assert.Same(context, pipeline.Reached);
        Assert.Null(context.GetNoeSession());
        Assert.False(context.Response.Headers.ContainsKey("Location"));
    }

    [Fact]
    public async Task Middleware_RejectsDnsRebinding_WithoutReachingTheApp()
    {
        var pipeline = new Pipeline(new Harness());
        var context = await pipeline.SendAsync("GET", "/", host: "evil.com:18400");
        Assert.Equal(421, context.Response.StatusCode);
        Assert.Null(pipeline.Reached);
        Assert.Equal("no-store", context.Response.Headers.CacheControl.ToString());
    }

    [Fact]
    public async Task Middleware_ValidSessionCookie_AttachesSessionAndPrincipal()
    {
        var h = new Harness();
        var pipeline = new Pipeline(h);
        var alice = await h.CreateUserAsync("alice");
        var code = Ok(await h.Service.MintBootstrapCodeAsync(alice.UserId, null, null, Ct));
        var issued = Ok(await h.Service.ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(code.Code, "desktop-shell", Ua), Ct));

        var context = await pipeline.SendAsync("GET", "/p/project", cookie: $"noe_session={issued.Token}");
        Assert.Same(context, pipeline.Reached);
        Assert.Equal(issued.Session.SessionId, context.GetNoeSession()!.SessionId);
        var principal = context.GetNoePrincipal()!;
        Assert.Equal(PrincipalKind.User, principal.Kind);
        Assert.Equal(alice.UserId, principal.UserId);
        Assert.Equal(issued.Session.SessionId, principal.SessionId);
        Assert.False(context.IsNoeAnonymousDemo());

        var command = await pipeline.SendAsync("POST", "/cmd/threads/send", cookie: $"noe_session={issued.Token}", origin: "http://127.0.0.1:18400", csrf: true);
        Assert.Same(command, pipeline.Reached);
        var noCsrf = await pipeline.SendAsync("POST", "/cmd/threads/send", cookie: $"noe_session={issued.Token}", origin: "http://127.0.0.1:18400");
        Assert.Equal(403, noCsrf.Response.StatusCode);
        Assert.Null(pipeline.Reached);
        var crossSite = await pipeline.SendAsync("POST", "/cmd/threads/send", cookie: $"noe_session={issued.Token}", origin: "https://evil.com", csrf: true);
        Assert.Equal(403, crossSite.Response.StatusCode);
        Assert.Null(pipeline.Reached);
    }

    [Fact]
    public async Task Middleware_MissingOrInvalidSession_Is401_AndClearsCookie()
    {
        var h = new Harness();
        var pipeline = new Pipeline(h);
        var missing = await pipeline.SendAsync("GET", "/");
        Assert.Equal(401, missing.Response.StatusCode);
        Assert.Null(pipeline.Reached);

        string bogus = IdentityTokens.Generate();
        var invalid = await pipeline.SendAsync("GET", "/", cookie: $"noe_session={bogus}");
        Assert.Equal(401, invalid.Response.StatusCode);
        string setCookie = invalid.Response.Headers.SetCookie.ToString();
        Assert.Contains("noe_session=;", setCookie, StringComparison.Ordinal);
        Assert.DoesNotContain(bogus, setCookie, StringComparison.Ordinal);

        // Malformed cookies (wrong alphabet, non-canonical, oversized) fail closed with 401, never an exception.
        foreach (var garbage in new[] { "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB", "!!!", new string('A', 4096), "%ZZ" })
        {
            Assert.Equal(401, (await pipeline.SendAsync("GET", "/", cookie: $"noe_session={garbage}")).Response.StatusCode);
        }

        var (_, revoked, actor) = await h.SignedInAsync("alice");
        Ok(await h.Service.RevokeSessionAsync(actor, revoked.Session.SessionId, Ct));
        Assert.Equal(401, (await pipeline.SendAsync("GET", "/", cookie: $"noe_session={revoked.Token}")).Response.StatusCode);

        var anonymous = await pipeline.SendAsync("GET", "/css/noe.css");
        Assert.Same(anonymous, pipeline.Reached);
        var bootstrapPage = await pipeline.SendAsync("GET", "/auth/bootstrap");
        Assert.Same(bootstrapPage, pipeline.Reached);
        Assert.Null(bootstrapPage.GetNoeSession());

        var redirecting = new Pipeline(h, middleware: o => o.LoginPath = "/auth/login");
        var navigation = await redirecting.SendAsync("GET", "/p/x", accept: "text/html,application/xhtml+xml");
        Assert.Equal(302, navigation.Response.StatusCode);
        Assert.Equal("/auth/login?next=%2Fp%2Fx", navigation.Response.Headers.Location.ToString());
        Assert.Equal(401, (await redirecting.SendAsync("GET", "/api/projects/x", accept: "text/html", csrf: true)).Response.StatusCode);
    }

    [Fact]
    public async Task Middleware_Https_ReadsOnlyTheHostPrefixedCookie()
    {
        var h = new Harness();
        var pipeline = new Pipeline(h);
        var (_, issued, _) = await h.SignedInAsync("alice");

        var plain = await pipeline.SendAsync("GET", "/", host: "noe.mesh.example:8443", scheme: "https", cookie: $"noe_session={issued.Token}");
        Assert.Equal(401, plain.Response.StatusCode);
        var prefixed = await pipeline.SendAsync("GET", "/", host: "noe.mesh.example:8443", scheme: "https", cookie: $"__Host-noe_session={issued.Token}");
        Assert.Same(prefixed, pipeline.Reached);
        Assert.Equal(issued.Session.SessionId, prefixed.GetNoeSession()!.SessionId);
    }

    [Fact]
    public async Task Middleware_Hooks_OnPublicSurface_SkipCsrfAndSession()
    {
        var pipeline = new Pipeline(new Harness(), middleware: o => o.ResolveSurface = _ => NoeRequestSurface.Public);
        var hook = await pipeline.SendAsync("POST", "/hooks/github", host: "hooks.example.com", scheme: "https");
        Assert.Same(hook, pipeline.Reached);
        Assert.Null(hook.GetNoeSession());
        Assert.Equal(404, (await pipeline.SendAsync("GET", "/p/x", host: "hooks.example.com", scheme: "https")).Response.StatusCode);

        var privateListener = new Pipeline(new Harness());
        Assert.Equal(403, (await privateListener.SendAsync("POST", "/hooks/github")).Response.StatusCode);
    }

    [Fact]
    public async Task Middleware_AnonymousDemo_OnlyWhenExplicitlyEnabled()
    {
        var closed = new Pipeline(new Harness());
        Assert.Equal(401, (await closed.SendAsync("GET", "/")).Response.StatusCode);

        var demo = new Pipeline(new Harness(), guards: o => o.AllowAnonymousLoopbackDemo = true);
        var context = await demo.SendAsync("GET", "/");
        Assert.Same(context, demo.Reached);
        Assert.True(context.IsNoeAnonymousDemo());
        Assert.Null(context.GetNoePrincipal());
    }

    [Fact]
    public void SessionCookie_IsHttpOnlyStrictAndSecureOverHttps()
    {
        var options = new NoeHostGuardOptions();
        var session = new DeviceSession(SessionId.New(), UserId.New(), "d", DateTimeOffset.UnixEpoch, DateTimeOffset.UnixEpoch,
            DateTimeOffset.UnixEpoch.AddDays(1), Ua);
        var issued = new IssuedDeviceSession(session, IdentityTokens.Generate(), DateTimeOffset.UnixEpoch.AddDays(30));

        var https = new DefaultHttpContext();
        https.Request.Scheme = "https";
        NoeHostGuards.AppendSessionCookie(https, issued, options);
        string secure = https.Response.Headers.SetCookie.ToString();
        Assert.StartsWith($"__Host-noe_session={issued.Token};", secure, StringComparison.Ordinal);
        Assert.Contains("path=/", secure, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("secure", secure, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", secure, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", secure, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("domain=", secure, StringComparison.OrdinalIgnoreCase);

        var loopback = new DefaultHttpContext();
        loopback.Request.Scheme = "http";
        NoeHostGuards.AppendSessionCookie(loopback, issued, options);
        string plain = loopback.Response.Headers.SetCookie.ToString();
        Assert.StartsWith($"noe_session={issued.Token};", plain, StringComparison.Ordinal);
        Assert.DoesNotContain("secure", plain, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("samesite=strict", plain, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("httponly", plain, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task AddNoeIdentitySessions_And_UseNoeHostGuards_WireEndToEnd()
    {
        var time = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        var services = new ServiceCollection();
        services.AddSingleton<TimeProvider>(time);
        services.AddNoeIdentitySessions(
            o => o.PassphraseIterations = PassphraseVerifier.MinimumIterations,
            o => o.AddLoopbackHosts(18400));
        using var provider = services.BuildServiceProvider();

        var service = provider.GetRequiredService<IdentitySessionService>();
        Assert.Same(service, provider.GetRequiredService<IIdentitySessionService>());
        Assert.Same(service, provider.GetRequiredService<IDeviceSessionTokenService>());
        Assert.IsType<InMemoryIdentityStore>(provider.GetRequiredService<IIdentityStore>());

        var alice = Ok(await service.CreateUserAsync(SystemActor, "Alice", "alice", Passphrase.AsMemory(), Ct));
        var code = Ok(await service.MintBootstrapCodeAsync(alice.UserId, null, null, Ct));
        var issued = Ok(await service.ExchangeBootstrapCodeWithTokenAsync(new BootstrapCodeExchange(code.Code, "desktop", Ua), Ct));

        HttpContext? reached = null;
        var app = new ApplicationBuilder(provider);
        app.UseNoeHostGuards();
        app.Run(ctx =>
        {
            reached = ctx;
            return Task.CompletedTask;
        });
        var pipeline = app.Build();

        var context = new DefaultHttpContext { RequestServices = provider };
        context.Request.Method = "GET";
        context.Request.Path = "/";
        context.Request.Scheme = "http";
        context.Request.Host = new HostString("[::1]:18400");
        context.Request.Headers.UserAgent = "Mozilla/5.0 (X11; Linux) NoeTest/1.0";
        context.Request.Headers.Cookie = $"noe_session={issued.Token}";
        context.Connection.RemoteIpAddress = IPAddress.IPv6Loopback;
        await pipeline(context);
        Assert.Same(context, reached);
        Assert.Equal(alice.UserId, context.GetNoePrincipal()!.UserId);

        var rebinding = new DefaultHttpContext { RequestServices = provider };
        rebinding.Request.Method = "GET";
        rebinding.Request.Path = "/";
        rebinding.Request.Host = new HostString("attacker.example:18400");
        reached = null;
        await pipeline(rebinding);
        Assert.Equal(421, rebinding.Response.StatusCode);
        Assert.Null(reached);
    }

    /// <summary>One page load makes many identity reads at once. They queue in memory instead of polling the lock file.</summary>
    [Fact]
    public async Task SharedStore_RunsConcurrentCallsOneAtATime_AndACancelledCallerReleasesTheQueue()
    {
        var root = Directory.CreateTempSubdirectory("noe-identity-queue-");
        try
        {
            var store = new SharedJsonIdentityStore(Path.Combine(root.FullName, "identity.json"));
            int active = 0, total = 0;
            await Task.WhenAll(Enumerable.Range(0, 64).Select(_ => Task.Run(async () => await store.ExecuteAsync(_ =>
            {
                Assert.Equal(1, Interlocked.Increment(ref active));
                total++;
                Interlocked.Decrement(ref active);
                return 0;
            }, Ct))));
            Assert.Equal(64, total);

            await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await store.ExecuteAsync(static _ => 0, new CancellationToken(true)));
            await Assert.ThrowsAsync<InvalidOperationException>(async () => await store.ExecuteAsync<int>(static _ => throw new InvalidOperationException(), Ct));
            Assert.Equal(7, await store.ExecuteAsync(static _ => 7, Ct));
        }
        finally
        {
            root.Delete(recursive: true);
        }
    }

    [Fact]
    public void HostGuard_AllowsHttp2WebSocketConnect_WithSameOrigin_ButStillRequiresCsrfOnPost()
    {
        var options = new NoeHostGuardOptions();
        options.AllowedHosts.Add("127.0.0.1:18434");
        var guard = new HostOriginCsrfGuard(options);

        var h2Ws = guard.Evaluate(new HostGuardRequest(
            "CONNECT", "/ws/pty", "http", "127.0.0.1:18434", "http://127.0.0.1:18434",
            NoeRequestSurface.Private, true, null, "same-origin", IsWebSocketUpgrade: true));
        Assert.Equal(HostGuardVerdict.Allow, h2Ws.Verdict);
        Assert.Equal(SessionRequirement.Required, h2Ws.Session);

        var h2WsCrossOrigin = guard.Evaluate(new HostGuardRequest(
            "CONNECT", "/ws/pty", "http", "127.0.0.1:18434", "https://evil.example",
            NoeRequestSurface.Private, true, null, "cross-site", IsWebSocketUpgrade: true));
        Assert.Equal(HostGuardVerdict.CrossOrigin, h2WsCrossOrigin.Verdict);

        var postWithUpgrade = guard.Evaluate(new HostGuardRequest(
            "POST", "/cmd/secrets", "http", "127.0.0.1:18434", "http://127.0.0.1:18434",
            NoeRequestSurface.Private, true, null, "same-origin", IsWebSocketUpgrade: true));
        Assert.Equal(HostGuardVerdict.MissingCsrfHeader, postWithUpgrade.Verdict);
    }
}
