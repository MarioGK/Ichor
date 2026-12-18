using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Masking;
using Noe.Secrets.Service;
using NSubstitute;

namespace Noe.UnitTests.Secrets;

public sealed class VaultServiceTests : IDisposable
{
    private const string Value = "sk_sample_private_payload";
    private static readonly byte[] Payload = Encoding.UTF8.GetBytes(Value);
    private static readonly Principal Admin = new(PrincipalKind.System);
    private static readonly WorkspaceId WorkspaceA = WorkspaceId.New();
    private static readonly WorkspaceId WorkspaceB = WorkspaceId.New();
    private static readonly Principal User = new(PrincipalKind.User, UserId.New(), WorkspaceRole.Collaborator, SessionId.New(),
        WorkspaceId: WorkspaceA);
    private static readonly ProjectId Project = new("p1");
    private static readonly ProviderInstanceId Provider = new("provider1");
    private static readonly Principal Peer = new(PrincipalKind.Peer, PeerId: PeerId.New(),
        PeerTrustLevel: PeerTrustLevel.Sandbox, RunId: RunId.New());
    private static readonly TimeSpan Ttl = TimeSpan.FromHours(12);

    private readonly FakeTimeProvider _clock = new();
    private readonly InMemoryVaultStore _store = new();
    private readonly VaultKeyRing _keys;
    private readonly VaultService _vault;

    public VaultServiceTests()
    {
        _keys = new(VaultKeyMaterial.Generate(clock: _clock), _clock);
        _vault = new(_keys, _store, _clock, AllowAll());
    }

    /// <summary>The vault fails closed without a policy engine, so tests that exercise vault rules supply one that allows.</summary>
    private static IPolicyEngine AllowAll()
    {
        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(new Decision(true)));
        return policy;
    }

    public void Dispose()
    {
        _vault.Dispose();
        _keys.Dispose();
    }

    private async Task<SecretMetadata> Write(string name = "token", SecretScope scope = SecretScope.Global,
        string? scopeId = null, bool adminOnly = false) =>
        (await _vault.WriteAsync(Admin, scope, scopeId, name, Payload, adminOnly, default)).Value;

    private async Task<string> Read(SecretMetadata metadata)
    {
        string? result = null;
        var read = await _vault.ReadAsync(Admin, metadata.Scope, metadata.ScopeId, metadata.SecretId,
            bytes => result = Encoding.UTF8.GetString(bytes), default);
        Assert.True(read.IsSuccess);
        return Assert.IsType<string>(result);
    }

    private SecretRequestTarget Target() => new(RequestId.New(), 3, User.UserId!.Value, User.SessionId!.Value, Project,
        "deploy", ThreadId.New(), Peer.RunId!.Value, Peer.PeerId!.Value, _clock.GetUtcNow().AddMinutes(5));

    private async Task<SecretRequestBinding> Answer(SecretRequestTarget target)
    {
        Assert.True((await _vault.CreateSecretRequestBindingAsync(Admin, target, default)).IsSuccess);
        return (await _vault.BindSecretRequestAsync(User, target.RequestId, target.Version, Payload, default)).Value;
    }

    [Theory]
    [InlineData(SecretScope.Global, null)]
    [InlineData(SecretScope.Project, "p1")]
    [InlineData(SecretScope.Provider, "provider1")]
    [InlineData(SecretScope.Mcp, "server:42")]
    [InlineData(SecretScope.Webhook, "hook")]
    public async Task CrudUsesAuthenticatedEncryptedEnvelopesAndScopedUpserts(SecretScope scope, string? scopeId)
    {
        var first = await Write("abc|name:1", scope, scopeId);
        Assert.Equal(Value, await Read(first));
        Assert.DoesNotContain(Value, first.ToString());
        var row = _store.Load()!.Records[first.SecretId];
        Assert.Equal(first.KeyId.Value, row.Envelope.KeyId);
        Assert.Equal(VaultCipher.FormatVersion, row.Envelope.FormatVersion);
        Assert.NotEqual(Payload, row.Envelope.Ciphertext);
        Assert.Contains(first.SecretId.Value, row.Envelope.AadIdentity);
        Assert.False((await _vault.ReadAsync(Admin, scope, "wrong", first.SecretId, _ => { }, default)).IsSuccess);

        var next = (await _vault.WriteAsync(Admin, scope, scopeId, first.Name, "replacement"u8.ToArray(), default)).Value;
        Assert.Equal(first.SecretId, next.SecretId);
        Assert.Equal(2, next.Version);
        Assert.Equal(next, Assert.Single((await _vault.ListAsync(Admin, scope, scopeId, default)).Value));
        Assert.Equal("replacement", await Read(next));
        Assert.True((await _vault.DeleteAsync(Admin, scope, scopeId, next.SecretId, default)).IsSuccess);
        Assert.Empty((await _vault.ListAsync(Admin, scope, scopeId, default)).Value);
        Assert.Equal(NoeErrorCode.NotFound,
            (await _vault.ReadAsync(Admin, scope, scopeId, next.SecretId, _ => { }, default)).Error?.Code);
    }

    [Fact]
    public async Task ConcurrentNullableScopeUpsertsPreserveEveryVersionAndIsolateNames()
    {
        var writes = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() => Write())));
        Assert.Single(writes.Select(w => w.SecretId).Distinct());
        Assert.Equal(Enumerable.Range(1, 16).Select(i => (long)i), writes.Select(w => w.Version).Order());
        await Write(scope: SecretScope.Project);
        await Write(scope: SecretScope.Project, scopeId: "p1");
        await Write(scope: SecretScope.Project, scopeId: "p2");
        Assert.Equal(4, _store.Load()!.Records.Count);
    }

    [Fact]
    public async Task ReopeningRejectsRelabeledRowsAndDowngradedClassification()
    {
        var m = await Write(adminOnly: true);
        var snapshot = _store.Load()!;
        var row = snapshot.Records[m.SecretId];
        foreach (var invalid in new[]
        {
            row with { Metadata = m with { Version = 2 } },
            row with { Metadata = m with { ScopeId = "changed" } },
            row with { Metadata = m with { Name = "changed" } },
            row with { AdminOnly = false },
            row with { Envelope = row.Envelope with { AadIdentity = "changed" } }
        })
        {
            _store.Commit(snapshot with { Records = snapshot.Records.SetItem(m.SecretId, invalid) });
            var error = Assert.ThrowsAny<CryptographicException>(() => new VaultService(_keys, _store, _clock));
            Assert.DoesNotContain(Value, error.ToString());
        }
    }

    [Fact]
    public async Task FileStoreReopensEncryptedStateAndRestoresMasksWithoutRequestMaterial()
    {
        var folder = Directory.CreateTempSubdirectory();
        try
        {
            var path = Path.Combine(folder.FullName, "vault.json");
            var store = new FileVaultStore(path);
            SecretMetadata metadata;
            var target = Target();
            string reference;
            using (var vault = new VaultService(_keys, store, _clock, AllowAll()))
            {
                metadata = (await vault.WriteAsync(Admin, SecretScope.Global, null, "key", Payload, default)).Value;
                await vault.CreateSecretRequestBindingAsync(Admin, target, default);
                reference = (await vault.FulfillSecretRequestAsync(User, target.RequestId, 3, Payload, default)).Value;
                await vault.RevokePeerGrantsAsync(Admin, PeerId.New(), default);
            }
            var json = await File.ReadAllTextAsync(path);
            Assert.DoesNotContain(Value, json);
            Assert.DoesNotContain(reference, json);
            Assert.DoesNotContain(target.RequestId.Value, json);
            Assert.Single(folder.GetFiles());
            using var reopened = new VaultService(_keys, new FileVaultStore(path), _clock, AllowAll());
            Assert.Equal(metadata, Assert.Single((await reopened.ListAsync(Admin, SecretScope.Global, null, default)).Value));
            Assert.Equal("***", Mask(reopened.CreateMasker(), Value));
        }
        finally
        {
            folder.Delete(recursive: true);
        }
    }

    private static string Mask(VaultStreamMasker masker, string text) =>
        masker.ProcessChunk(text.AsSpan(0, 3)) + masker.ProcessChunk(text.AsSpan(3)) + masker.Flush();

    [Fact]
    public async Task OpenStreamPicksUpNewAndShortValuesWithoutFlushingEarlierChunks()
    {
        var stream = _vault.CreateMasker();
        Assert.Equal("start ", stream.ProcessChunk("start "));
        await Write();
        var output = stream.ProcessChunk("sk_sam");
        await _vault.WriteAsync(Admin, SecretScope.Global, null, "later", "later-value"u8.ToArray(), default);
        output += stream.ProcessChunk("ple_private_payload later-");
        await _vault.WriteAsync(Admin, SecretScope.Global, null, "short", "xyz"u8.ToArray(), default);
        output += stream.ProcessChunk("value x");
        output += stream.ProcessChunk("y");
        output += stream.ProcessChunk("z") + stream.Flush();
        Assert.Equal("*** *** ***", output);
        Assert.Equal("***", stream.ProcessChunk("x") + stream.ProcessChunk("y") + stream.ProcessChunk("z") + stream.Flush());
    }

    [Fact]
    public async Task DiResolvesSharedVaultAndPerStreamMasksWithIndependentRegistrations()
    {
        using var services = new ServiceCollection()
            .AddSingleton(AllowAll())
            .AddSingleton<TimeProvider>(_clock)
            .AddNoeVaultService().BuildServiceProvider();
        var vault = services.GetRequiredService<VaultService>();
        Assert.Same(vault, services.GetRequiredService<IVaultService>());
        Assert.Same(services.GetRequiredService<OAuthRefreshCoordinator>(), services.GetRequiredService<OAuthRefreshCoordinator>());
        var one = (await vault.WriteAsync(Admin, SecretScope.Global, null, "a", Payload, default)).Value;
        var two = (await vault.WriteAsync(Admin, SecretScope.Global, null, "b", Payload, default)).Value;
        await vault.DeleteAsync(Admin, SecretScope.Global, null, one.SecretId, default);
        Assert.Equal("x***y", Mask(services.GetRequiredService<VaultStreamMasker>(), $"x{Value}y"));
        var snapshot = services.GetRequiredService<StreamingSecretMasker>();
        Assert.Equal("***", snapshot.ProcessChunk(Value) + snapshot.Flush());
        await vault.DeleteAsync(Admin, SecretScope.Global, null, two.SecretId, default);
        // A deleted value stays masked for the retirement grace, then is released.
        Assert.Equal("***", Mask(vault.CreateMasker(), Value));
        _clock.Advance(TimeSpan.FromHours(24));
        Assert.Equal(Value, Mask(vault.CreateMasker(), Value));
    }

    [Fact]
    public async Task RotationMigratesEntireInventoryAndRetiresOnlyAfterOverlap()
    {
        var old = _keys.Active;
        foreach (var scope in Enum.GetValues<SecretScope>())
            await Write(scope: scope);
        var before = _store.Load()!;
        var current = (await _vault.RotateKeyAsync(Admin)).Value;
        Assert.NotEqual(old.KeyId, current.Value);
        Assert.Equal(VaultKeyStatus.DecryptOnly, old.Status);
        Assert.Equal(_clock.GetUtcNow().AddHours(72), _keys.OverlapEndsAt);
        Assert.False((await _vault.RotateKeyAsync(Admin)).IsSuccess);
        var after = _store.Load()!;
        EncryptionSentinel.Verify(_keys, after.Sentinel);
        Assert.Equal(current.Value, after.Sentinel.KeyId);
        foreach (var (id, row) in before.Records)
        {
            var migrated = after.Records[id];
            Assert.Equal(current, migrated.Metadata.KeyId);
            Assert.Equal(current.Value, migrated.Envelope.KeyId);
            Assert.NotEqual(row.Envelope.Ciphertext, migrated.Envelope.Ciphertext);
            Assert.Equal(Value, await Read(migrated.Metadata));
            Assert.Equal(Payload, VaultCipher.Decrypt(_keys, row.Envelope, row.Envelope.AadIdentity));
            await _vault.DeleteAsync(Admin, row.Metadata.Scope, row.Metadata.ScopeId, id, default);
        }
        Assert.Equal("***", Mask(_vault.CreateMasker(), Value));
        _clock.Advance(TimeSpan.FromHours(72));
        Assert.Equal(VaultKeyStatus.Retired, old.Status);
        Assert.ThrowsAny<CryptographicException>(() => EncryptionSentinel.Verify(_keys, before.Sentinel));
        Assert.Equal(Value, Mask(_vault.CreateMasker(), Value));
        Assert.True((await _vault.RotateGenerationAsync(Admin, TimeSpan.FromHours(1), default)).IsSuccess);
    }

    [Theory]
    [InlineData(PeerTrustLevel.Worker)]
    [InlineData(PeerTrustLevel.Sandbox)]
    public async Task ExecutionPeersCannotReceiveReservedOrExplicitAdminCredentials(PeerTrustLevel tier)
    {
        var recipient = Peer with { PeerTrustLevel = tier };
        foreach (var name in new[] { "vault_master", "GITHUB_APP_PRIVATE_KEY", "agent37_api_key", "netbird_admin_token", "private" })
        {
            var row = await Write(name, adminOnly: name == "private");
            await Write(name); // Ordinary writes cannot clear the classification.
            var result = await _vault.IssueGrantAsync(Admin, row.SecretId, recipient, Project, Provider, Ttl, default);
            Assert.Equal(NoeErrorCode.PolicyDenied, result.Error?.Code);
            Assert.False((await _vault.ReadAsync(recipient, row.Scope, null, row.SecretId, _ => { }, default)).IsSuccess);
            Assert.False((await _vault.IssueGrantAsync(recipient, row.SecretId, recipient, Project, Provider, Ttl, default)).IsSuccess);
            var trusted = Peer with { PeerTrustLevel = PeerTrustLevel.TrustedAdmin };
            var grant = (await _vault.IssueGrantAsync(Admin, row.SecretId, trusted, Project, Provider, Ttl, default)).Value;
            Assert.False((await _vault.ResolveGrantAsync(recipient, grant, Project, Provider, _ => { }, default)).IsSuccess);
        }
    }

    [Fact]
    public async Task SandboxGrantChecksFullScopeExpiryGenerationAndCurrentAssignment()
    {
        var secret = (await Write(scope: SecretScope.Project, scopeId: Project.Value)).SecretId;
        ValueTask<NoeResult<ExecutionGrant>> Issue(Principal peer, TimeSpan ttl) =>
            _vault.IssueGrantAsync(Admin, secret, peer, Project, Provider, ttl, default);
        Assert.False((await Issue(Peer, Ttl.Add(TimeSpan.FromTicks(1)))).IsSuccess);
        Assert.False((await Issue(Peer, TimeSpan.Zero)).IsSuccess);
        Assert.False((await Issue(Peer with { RunId = null }, Ttl)).IsSuccess);
        Assert.False((await _vault.IssueGrantAsync(Admin, secret, Peer, ProjectId.New(), Provider, Ttl, default)).IsSuccess);
        Assert.False((await _vault.IssueGrantAsync(Admin, secret, Peer, Project, default, Ttl, default)).IsSuccess);

        var grant = (await Issue(Peer, Ttl)).Value;
        var second = (await Issue(Peer, Ttl)).Value;
        var otherPeer = Peer with { PeerId = PeerId.New() };
        var other = (await Issue(otherPeer, Ttl)).Value;
        string? received = null;
        ValueTask<NoeResult<bool>> Resolve(Principal actor, ExecutionGrant presented) =>
            _vault.ResolveGrantAsync(actor, presented, Project, Provider, b => received = Encoding.UTF8.GetString(b), default);
        Assert.False((await Resolve(Peer with { RunId = RunId.New() }, grant)).IsSuccess);
        Assert.False((await Resolve(otherPeer, grant)).IsSuccess);
        Assert.False((await Resolve(Peer, grant with { Generation = 42 })).IsSuccess);
        Assert.False((await _vault.ResolveGrantAsync(Peer, grant, Project, ProviderInstanceId.New(), _ => { }, default)).IsSuccess);
        Assert.Null(received);
        Assert.True((await Resolve(Peer, grant)).IsSuccess);
        Assert.Equal(Value, received);

        var generation = (await _vault.RevokePeerGrantsAsync(Admin, grant.PeerId, default)).Value;
        Assert.Equal(grant.Generation + 1, generation);
        Assert.Equal(generation, _store.Load()!.GrantGenerations[grant.PeerId]);
        Assert.False((await Resolve(Peer, grant)).IsSuccess);
        Assert.False((await Resolve(Peer, second)).IsSuccess);
        Assert.True((await Resolve(otherPeer, other)).IsSuccess);
        var fresh = (await Issue(Peer, Ttl)).Value;
        Assert.Equal(generation, fresh.Generation);
        _clock.Advance(Ttl);
        Assert.False((await Resolve(Peer, fresh)).IsSuccess);
    }

    [Fact]
    public async Task RevocationFencesIssuanceAlreadyWaitingOnPolicy()
    {
        var id = (await Write()).SecretId;
        var policy = Substitute.For<IPolicyEngine>();
        var pending = new TaskCompletionSource<Decision>(TaskCreationOptions.RunContinuationsAsynchronously);
        policy.AuthorizeAsync(Arg.Any<Principal>(), Arg.Any<Capability>(), Arg.Any<ResourceRef>(), default)
            .Returns(call => call.Arg<Capability>().Name == "vault.grant"
                ? new ValueTask<Decision>(pending.Task) : ValueTask.FromResult(new Decision(true)));
        using var guarded = new VaultService(_keys, _store, _clock, policy);
        var issue = guarded.IssueGrantAsync(Admin, id, Peer, Project, Provider, Ttl, default).AsTask();
        Assert.False(issue.IsCompleted);
        Assert.True((await guarded.RevokePeerGrantsAsync(Admin, Peer.PeerId!.Value, default)).IsSuccess);
        pending.SetResult(new(true));
        Assert.Equal(NoeErrorCode.PolicyDenied, (await issue).Error?.Code);
    }

    [Fact]
    public async Task FailedRotationCommitRetriesSameGenerationBeforeFurtherWrites()
    {
        var store = new FailOnceStore();
        var saved = new HashSet<string>();
        using var vault = new VaultService(_keys, store, _clock, AllowAll(), persistKey: key => saved.Add(key.KeyId));
        var row = (await vault.WriteAsync(Admin, SecretScope.Global, null, "key", Payload, default)).Value;
        store.FailNext = true;
        await Assert.ThrowsAsync<IOException>(() => vault.RotateKeyAsync(Admin).AsTask());
        Assert.Equal(row.KeyId.Value, store.Load()!.Sentinel.KeyId);
        var activated = _keys.Active.KeyId;
        Assert.Contains(activated, saved);
        Assert.NotEqual(row.KeyId.Value, activated);
        await vault.WriteAsync(Admin, SecretScope.Global, null, "second", Payload, default);
        var committed = store.Load()!;
        Assert.Equal(2, committed.Records.Count);
        Assert.All(committed.Records.Values, record => Assert.Equal(activated, record.Envelope.KeyId));
        _clock.Advance(TimeSpan.FromHours(72));
        Assert.Null(_keys.OverlapEndsAt);
        string? result = null;
        await vault.ReadAsync(Admin, row.Scope, null, row.SecretId, b => result = Encoding.UTF8.GetString(b), default);
        Assert.Equal(Value, result);
    }

    private sealed class FailOnceStore : IVaultStore
    {
        private readonly InMemoryVaultStore _inner = new();
        public bool FailNext { get; set; }
        public VaultSnapshot? Load() => _inner.Load();
        public void Commit(VaultSnapshot snapshot)
        {
            if (FailNext)
            {
                FailNext = false;
                throw new IOException("Simulated commit failure.");
            }
            _inner.Commit(snapshot);
        }
    }

    [Fact]
    public async Task ReadRequiresOwnerStepUpAndPolicyCanDenyOtherwiseAuthorizedOperations()
    {
        var m = (await _vault.WriteAsync(User, SecretScope.Project, Project.Value, "key", Payload, default)).Value;
        var owner = User with { WorkspaceRole = WorkspaceRole.Owner };
        ValueTask<NoeResult<SecretMetadata>> Reveal(Principal actor) =>
            _vault.ReadAsync(actor, m.Scope, m.ScopeId, m.SecretId, _ => { }, default);
        Assert.False((await Reveal(User)).IsSuccess);
        Assert.False((await Reveal(owner)).IsSuccess);
        owner = owner with { StepUpVerifiedAt = _clock.GetUtcNow() };
        Assert.True((await Reveal(owner)).IsSuccess);
        _clock.Advance(TimeSpan.FromMinutes(11));
        Assert.False((await Reveal(owner)).IsSuccess);

        var policy = Substitute.For<IPolicyEngine>();
        policy.AuthorizeAsync(Admin, Arg.Any<Capability>(), Arg.Any<ResourceRef>(), default)
            .Returns(new Decision(false, Value));
        using var guarded = new VaultService(_keys, _store, _clock, policy);
        var denied = await guarded.WriteAsync(Admin, SecretScope.Global, null, "key", Payload, default);
        Assert.Equal(NoeErrorCode.PolicyDenied, denied.Error?.Code);
        Assert.DoesNotContain(Value, denied.Error!.Message);
    }

    private Principal OwnerIn(WorkspaceId workspace, bool instanceAdmin = false) =>
        new(PrincipalKind.User, UserId.New(), WorkspaceRole.Owner, SessionId.New(), StepUpVerifiedAt: _clock.GetUtcNow(),
            WorkspaceId: workspace, IsInstanceAdmin: instanceAdmin);

    [Fact]
    public async Task WorkspaceOwnerCannotReachAnotherWorkspacesSecrets()
    {
        var ownerA = OwnerIn(WorkspaceA);
        var ownerB = OwnerIn(WorkspaceB);
        var row = (await _vault.WriteAsync(ownerA, SecretScope.Project, Project.Value, "deploy_token", Payload, default)).Value;

        string? revealed = null;
        var foreignRead = await _vault.ReadAsync(ownerB, row.Scope, row.ScopeId, row.SecretId,
            b => revealed = Encoding.UTF8.GetString(b), default);
        Assert.Equal(NoeErrorCode.PolicyDenied, foreignRead.Error?.Code);
        Assert.Null(revealed);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.WriteAsync(ownerB, SecretScope.Project, Project.Value, "deploy_token", "evil"u8.ToArray(), default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.DeleteAsync(ownerB, row.Scope, row.ScopeId, row.SecretId, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.IssueGrantAsync(ownerB, row.SecretId, Peer, Project, Provider, Ttl, default)).Error?.Code);
        Assert.Empty((await _vault.ListAsync(ownerB, SecretScope.Project, Project.Value, default)).Value);

        // A principal claiming no workspace is not an owner of anything.
        var unscoped = ownerA with { WorkspaceId = null };
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.ReadAsync(unscoped, row.Scope, row.ScopeId, row.SecretId, _ => { }, default)).Error?.Code);

        // The owning workspace and an instance admin still can.
        Assert.True((await _vault.ReadAsync(ownerA, row.Scope, row.ScopeId, row.SecretId,
            b => revealed = Encoding.UTF8.GetString(b), default)).IsSuccess);
        Assert.Equal(Value, revealed);
        Assert.Equal(["deploy_token"], (await _vault.ListAsync(ownerA, SecretScope.Project, Project.Value, default)).Value.Select(m => m.Name));
        Assert.True((await _vault.ReadAsync(OwnerIn(WorkspaceB, instanceAdmin: true), row.Scope, row.ScopeId, row.SecretId,
            _ => { }, default)).IsSuccess);
        Assert.True((await _vault.IssueGrantAsync(ownerA, row.SecretId, Peer, Project, Provider, Ttl, default)).IsSuccess);
    }

    [Fact]
    public async Task NonAdminWorkspaceOwnerCannotTouchReservedOrGlobalSecrets()
    {
        var reserved = (await _vault.WriteAsync(Admin, SecretScope.Global, null, "github_app_private_key", Payload, default)).Value;
        var global = (await _vault.WriteAsync(Admin, SecretScope.Global, null, "shared_api", Payload, default)).Value;
        var creator = OwnerIn(WorkspaceB);

        foreach (var row in new[] { reserved, global })
        {
            string? leaked = null;
            var read = await _vault.ReadAsync(creator, row.Scope, row.ScopeId, row.SecretId, b => leaked = Encoding.UTF8.GetString(b), default);
            Assert.Equal(NoeErrorCode.PolicyDenied, read.Error?.Code);
            Assert.Null(leaked);
            Assert.Equal(NoeErrorCode.PolicyDenied, (await _vault.DeleteAsync(creator, row.Scope, row.ScopeId, row.SecretId, default)).Error?.Code);
            Assert.Equal(NoeErrorCode.PolicyDenied,
                (await _vault.IssueGrantAsync(creator, row.SecretId, Peer, Project, Provider, Ttl, default)).Error?.Code);
        }

        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.WriteAsync(creator, SecretScope.Global, null, "github_app_private_key", "evil"u8.ToArray(), default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.WriteAsync(creator, SecretScope.Project, Project.Value, "vault_master", Payload, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.WriteAsync(creator, SecretScope.Project, Project.Value, "pinned", Payload, adminOnly: true, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await _vault.ListAsync(creator, SecretScope.Global, null, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await _vault.RotateKeyAsync(creator)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await _vault.RevokePeerGrantsAsync(creator, Peer.PeerId!.Value, default)).Error?.Code);

        // An instance admin needs step-up too.
        var admin = OwnerIn(WorkspaceB, instanceAdmin: true);
        Assert.True((await _vault.ReadAsync(admin, reserved.Scope, null, reserved.SecretId, _ => { }, default)).IsSuccess);
        _clock.Advance(TimeSpan.FromMinutes(11));
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await _vault.ReadAsync(admin, reserved.Scope, null, reserved.SecretId, _ => { }, default)).Error?.Code);
    }

    [Fact]
    public async Task MembershipCheckerRevokesStaleWorkspaceClaims()
    {
        var membership = Substitute.For<IWorkspaceMembershipChecker>();
        var ownerA = OwnerIn(WorkspaceA);
        membership.IsActiveMemberAsync(ownerA.UserId!.Value, WorkspaceA, WorkspaceRole.Owner, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));
        using var vault = new VaultService(_keys, new InMemoryVaultStore(), _clock, AllowAll(), membership: membership);
        var row = (await vault.WriteAsync(ownerA, SecretScope.Project, Project.Value, "ci_token", Payload, default)).Value;
        Assert.True((await vault.ReadAsync(ownerA, row.Scope, row.ScopeId, row.SecretId, _ => { }, default)).IsSuccess);

        membership.IsActiveMemberAsync(ownerA.UserId!.Value, WorkspaceA, WorkspaceRole.Owner, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(false));
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await vault.ReadAsync(ownerA, row.Scope, row.ScopeId, row.SecretId, _ => { }, default)).Error?.Code);
    }

    [Fact]
    public async Task RRet15aL7_BindSecretRequest_RechecksTheClaimantsMembership()
    {
        var membership = Substitute.For<IWorkspaceMembershipChecker>();
        membership.IsActiveMemberAsync(User.UserId!.Value, WorkspaceA, WorkspaceRole.Collaborator, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(false));
        using var vault = new VaultService(_keys, new InMemoryVaultStore(), _clock, AllowAll(), membership: membership);
        var target = Target();
        Assert.True((await vault.CreateSecretRequestBindingAsync(Admin, target, default)).IsSuccess);

        // A removed or demoted member cannot answer the request it once claimed.
        var stale = await vault.BindSecretRequestAsync(User, target.RequestId, target.Version, Payload, default);
        Assert.Equal(NoeErrorCode.PolicyDenied, stale.Error?.Code);
        // Nor can a claimant that names no workspace at all.
        var unscoped = await vault.BindSecretRequestAsync(User with { WorkspaceId = null }, target.RequestId, target.Version, Payload, default);
        Assert.Equal(NoeErrorCode.PolicyDenied, unscoped.Error?.Code);

        membership.IsActiveMemberAsync(User.UserId!.Value, WorkspaceA, WorkspaceRole.Collaborator, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult(true));
        var bound = await vault.BindSecretRequestAsync(User, target.RequestId, target.Version, Payload, default);
        Assert.True(bound.IsSuccess);
        Assert.Equal(64, bound.Value.RefId.Length);
    }

    [Fact]
    public async Task RRet15aL7_RegisteredScopeOwnership_RefusesForeignAndUnknownScopesOnWrite()
    {
        var ownership = Substitute.For<IVaultScopeOwnership>();
        var foreignProject = new ProjectId("p-foreign");
        ownership.GetOwningWorkspaceAsync(SecretScope.Project, Project.Value, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<WorkspaceId?>(WorkspaceA));
        ownership.GetOwningWorkspaceAsync(SecretScope.Project, foreignProject.Value, Arg.Any<CancellationToken>())
            .Returns(ValueTask.FromResult<WorkspaceId?>(WorkspaceB));
        using var vault = new VaultService(_keys, new InMemoryVaultStore(), _clock, AllowAll(), scopeOwnership: ownership);
        var ownerA = OwnerIn(WorkspaceA);

        Assert.True((await vault.WriteAsync(ownerA, SecretScope.Project, Project.Value, "ci_token", Payload, default)).IsSuccess);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await vault.WriteAsync(ownerA, SecretScope.Project, foreignProject.Value, "ci_token", Payload, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied,
            (await vault.WriteAsync(ownerA, SecretScope.Provider, "unregistered", "api_key", Payload, default)).Error?.Code);
        // An instance administrator is not bound to the ownership source.
        Assert.True((await vault.WriteAsync(OwnerIn(WorkspaceB, instanceAdmin: true), SecretScope.Provider, "unregistered", "api_key",
            Payload, default)).IsSuccess);
    }

    [Fact]
    public async Task RRet15aL9_ConsumedRequestAnswer_StaysMaskedForTheRetirementGraceAfterTheRequestExpires()
    {
        const string answer = "one-use-request-answer-value";
        var target = Target();
        Assert.True((await _vault.CreateSecretRequestBindingAsync(Admin, target, default)).IsSuccess);
        var binding = (await _vault.BindSecretRequestAsync(User, target.RequestId, target.Version,
            Encoding.UTF8.GetBytes(answer), default)).Value;
        Assert.True((await _vault.ConsumeSecretRequestAsync(Peer, binding, _ => { }, default)).IsSuccess);
        Assert.Equal("***", Mask(_vault.CreateMasker(), answer));

        // The request tombstone expires after five minutes; its answer is still masked for the 24-hour grace.
        _clock.Advance(TimeSpan.FromMinutes(6));
        Assert.Equal("***", Mask(_vault.CreateMasker(), answer));
        _clock.Advance(TimeSpan.FromHours(24) - TimeSpan.FromMinutes(2));
        Assert.Equal("***", Mask(_vault.CreateMasker(), answer));
        _clock.Advance(TimeSpan.FromMinutes(3));
        Assert.Equal(answer, Mask(_vault.CreateMasker(), answer));
    }

    [Fact]
    public async Task MissingPolicyEngineFailsClosed()
    {
        using var unguarded = new VaultService(_keys, new InMemoryVaultStore(), _clock);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await unguarded.WriteAsync(Admin, SecretScope.Global, null, "key", Payload, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await unguarded.ListAsync(Admin, SecretScope.Global, null, default)).Error?.Code);
        Assert.Equal(NoeErrorCode.PolicyDenied, (await unguarded.RotateKeyAsync(Admin)).Error?.Code);
    }

    [Fact]
    public async Task OverwrittenValueStaysMaskedForTheRetirementGrace()
    {
        var row = await Write();
        await _vault.WriteAsync(Admin, row.Scope, row.ScopeId, row.Name, "replacement-value"u8.ToArray(), default);
        Assert.Equal("***", Mask(_vault.CreateMasker(), Value));
        Assert.Equal("***", Mask(_vault.CreateMasker(), "replacement-value"));

        _clock.Advance(TimeSpan.FromHours(24) - TimeSpan.FromSeconds(1));
        Assert.Equal("***", Mask(_vault.CreateMasker(), Value));
        _clock.Advance(TimeSpan.FromSeconds(1));
        Assert.Equal(Value, Mask(_vault.CreateMasker(), Value));
        Assert.Equal("***", Mask(_vault.CreateMasker(), "replacement-value"));
    }

    [Fact]
    public async Task OneUseRefChecksClaimVersionSessionThreadRunAndPeerBeforeBurning()
    {
        var target = Target();
        var pending = (await _vault.CreateSecretRequestBindingAsync(Admin, target, default)).Value;
        Assert.Empty(pending.RefId);
        ValueTask<NoeResult<string>> Fulfill(Principal actor, long version) =>
            _vault.FulfillSecretRequestAsync(actor, target.RequestId, version, Payload, default);
        Assert.False((await Fulfill(User, target.Version - 1)).IsSuccess);
        Assert.False((await Fulfill(User with { SessionId = SessionId.New() }, target.Version)).IsSuccess);
        Assert.False((await Fulfill(User with { UserId = UserId.New() }, target.Version)).IsSuccess);
        var reference = (await Fulfill(User, target.Version)).Value;
        Assert.Equal(64, reference.Length);
        Assert.DoesNotContain(Value, reference);
        Assert.False((await Fulfill(User, target.Version)).IsSuccess);
        Assert.DoesNotContain(reference, JsonSerializer.Serialize(_store.Load()));
        Assert.Equal("***", Mask(_vault.CreateMasker(), Value));

        string? received = null;
        ValueTask<NoeResult<bool>> Spend(Principal peer, ThreadId thread) =>
            _vault.ConsumeSecretRequestAsync(peer, reference, thread, b => received = Encoding.UTF8.GetString(b), default);
        Assert.False((await Spend(Peer with { PeerId = PeerId.New() }, target.TargetThreadId)).IsSuccess);
        Assert.False((await Spend(Peer with { RunId = RunId.New() }, target.TargetThreadId)).IsSuccess);
        Assert.False((await Spend(Peer, ThreadId.New())).IsSuccess);
        Assert.Null(received);
        Assert.True((await _vault.RotateKeyAsync(Admin, TimeSpan.FromMinutes(1))).IsSuccess);
        _clock.Advance(TimeSpan.FromMinutes(2));
        Assert.True((await Spend(Peer, target.TargetThreadId)).IsSuccess);
        Assert.Equal(Value, received);
        Assert.Equal(NoeErrorCode.NotFound, (await Spend(Peer, target.TargetThreadId)).Error?.Code);
    }

    [Fact]
    public async Task InterfaceBindingCannotBeAlteredOrConsumedConcurrentlyMoreThanOnce()
    {
        IVaultService service = _vault;
        var binding = await Answer(Target());
        Assert.DoesNotContain(Value, binding.ToString());
        Assert.DoesNotContain(binding.RefId, binding.ToString());
        var deliveries = 0;
        async Task<bool> Spend(SecretRequestBinding presented) =>
            (await service.ConsumeSecretRequestAsync(Peer, presented, _ => Interlocked.Increment(ref deliveries), default)).IsSuccess;
        foreach (var tampered in new[]
        {
            binding with { Operation = "other" }, binding with { Consumer = "other" },
            binding with { ConsumerPeerId = PeerId.New() }, binding with { SessionId = SessionId.New() },
            binding with { RequestId = RequestId.New() }, binding with { ProjectId = ProjectId.New() },
            binding with { ExpiresAt = binding.ExpiresAt.AddDays(1) }
        })
            Assert.False(await Spend(tampered));
        var attempts = await Task.WhenAll(Enumerable.Range(0, 16).Select(_ => Task.Run(() => Spend(binding))));
        Assert.Single(attempts, success => success);
        Assert.Equal(1, deliveries);
    }

    [Fact]
    public async Task CallbackFailureIsRedactedAndBurnsHandleAndExpiredAnswersAreUnavailable()
    {
        var binding = await Answer(Target());
        var failed = await _vault.ConsumeSecretRequestAsync(Peer, binding,
            bytes => throw new InvalidOperationException(Encoding.UTF8.GetString(bytes)), default);
        Assert.False(failed.IsSuccess);
        Assert.DoesNotContain(Value, failed.Error.ToString());
        Assert.Equal(NoeErrorCode.NotFound,
            (await _vault.ConsumeSecretRequestAsync(Peer, binding, _ => { }, default)).Error?.Code);
        var expired = await Answer(Target());
        _clock.Advance(TimeSpan.FromMinutes(5));
        Assert.False((await _vault.ConsumeSecretRequestAsync(Peer, expired, _ => { }, default)).IsSuccess);
        // An expired answer stays masked for the retirement grace (R-RET15A L9), and only then is forgotten.
        Assert.Equal("***", Mask(_vault.CreateMasker(), Value));
        _clock.Advance(TimeSpan.FromHours(24) + TimeSpan.FromMinutes(1));
        Assert.Equal(Value, Mask(_vault.CreateMasker(), Value));
    }

    [Fact]
    public async Task OAuthOnlyAuthorityRefreshesAndTransferWaitsForOneSharedExchange()
    {
        var coordinator = new OAuthRefreshCoordinator();
        var grant = new OAuthGrantId("provider-grant");
        var anchor = PeerId.New();
        var laptop = PeerId.New();
        Assert.True(coordinator.RegisterAuthority(grant, anchor));
        Assert.False(coordinator.RegisterAuthority(grant, laptop));
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var calls = 0;
        Task Exchange(CancellationToken _)
        {
            Interlocked.Increment(ref calls);
            return release.Task;
        }

        Assert.Equal(new DelegatedToAuthority(anchor), await coordinator.RefreshIfAuthorityAsync(grant, laptop, Exchange));
        Assert.Equal(0, calls);
        var refreshes = Enumerable.Range(0, 10)
            .Select(_ => coordinator.RefreshIfAuthorityAsync(grant, anchor, Exchange)).ToArray();
        var transfer = coordinator.TransferAuthorityAsync(grant, anchor, laptop).AsTask();
        Assert.False(transfer.IsCompleted);
        Assert.Equal(1, calls);
        release.SetResult();
        Assert.All(await Task.WhenAll(refreshes), status => Assert.IsType<Refreshed>(status));
        Assert.True(await transfer);
        Assert.False(await coordinator.TransferAuthorityAsync(grant, anchor, PeerId.New()));
        Assert.Equal(new DelegatedToAuthority(laptop), await coordinator.RefreshIfAuthorityAsync(grant, anchor, Exchange));
        Assert.IsType<Refreshed>(await coordinator.RefreshIfAuthorityAsync(grant, laptop, Exchange));
        Assert.Equal(2, calls);
    }

    [Fact]
    public async Task OAuthFailedExchangeIsSanitizedAndCanBeRetried()
    {
        var coordinator = new OAuthRefreshCoordinator();
        var grant = new OAuthGrantId("mcp");
        var anchor = PeerId.New();
        coordinator.RegisterAuthority(grant, anchor);
        var failure = await coordinator.RefreshIfAuthorityAsync(grant, anchor, _ => throw new Exception(Value));
        Assert.IsType<RefreshFailed>(failure);
        Assert.DoesNotContain(Value, failure.ToString());
        Assert.IsType<Refreshed>(await coordinator.RefreshIfAuthorityAsync(grant, anchor, _ => Task.CompletedTask));
    }

    [Fact]
    public async Task OAuthHungExchangeTimesOutAndFreesTheFlightForARetry()
    {
        var coordinator = new OAuthRefreshCoordinator(_clock);
        var grant = new OAuthGrantId("hung");
        var anchor = PeerId.New();
        coordinator.RegisterAuthority(grant, anchor);
        var hung = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var observed = CancellationToken.None;
        var calls = 0;

        var first = coordinator.RefreshIfAuthorityAsync(grant, anchor, token =>
        {
            Interlocked.Increment(ref calls);
            observed = token;
            return hung.Task; // Ignores the token, like a stuck upstream.
        });
        var joined = coordinator.RefreshIfAuthorityAsync(grant, anchor, _ => Task.CompletedTask);
        Assert.False(first.IsCompleted);
        Assert.Equal(1, calls);

        _clock.Advance(OAuthRefreshCoordinator.DefaultExchangeTimeout - TimeSpan.FromMilliseconds(1));
        Assert.False(first.IsCompleted);
        _clock.Advance(TimeSpan.FromMilliseconds(1));
        Assert.IsType<RefreshFailed>(await first.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.IsType<RefreshFailed>(await joined.WaitAsync(TimeSpan.FromSeconds(10)));
        Assert.True(observed.IsCancellationRequested);

        Assert.IsType<Refreshed>(await coordinator.RefreshIfAuthorityAsync(grant, anchor, _ =>
        {
            Interlocked.Increment(ref calls);
            return Task.CompletedTask;
        }));
        Assert.Equal(2, calls);
        hung.SetException(new InvalidOperationException(Value)); // A late fault of the abandoned exchange is observed.
        Assert.True(await coordinator.TransferAuthorityAsync(grant, anchor, PeerId.New()));
        Assert.Throws<ArgumentOutOfRangeException>(() => new OAuthRefreshCoordinator(_clock, TimeSpan.Zero));
    }
}
