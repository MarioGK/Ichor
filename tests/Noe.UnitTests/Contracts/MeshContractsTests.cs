using System.Net;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;
using NSubstitute;

namespace Noe.UnitTests.Contracts;

public sealed class MeshContractsTests
{
    private static readonly JsonSerializerOptions Json = NoeJsonConventions.Options;
    private static readonly PeerIncarnation Anchor = new(new("anchor"), new("1234567890abcdef"));
    private static readonly ThreadOwnership Ownership = new(ThreadId.New(), Anchor.PeerId, OwnerEpoch.New());

    private static T RoundTrip<T>(T value) where T : notnull
    {
        string wire = JsonSerializer.Serialize(value, Json);
        var copy = JsonSerializer.Deserialize<T>(wire, Json);
        Assert.NotNull(copy);
        Assert.Equal(wire, JsonSerializer.Serialize(copy, Json));
        return copy;
    }

    [Fact]
    public void CapabilitiesUseIndependentBitsAndProtocolNames()
    {
        Assert.Equal(0, (int)MeshCapabilities.None);
        foreach (var flag in Enum.GetValues<MeshCapabilities>().Skip(1))
            Assert.True(int.IsPow2((int)flag));

        const MeshCapabilities flags = MeshCapabilities.PrivateProxy | MeshCapabilities.BoundedSetupKeys;
        Assert.Equal("\"privateProxy, boundedSetupKeys\"", JsonSerializer.Serialize(flags, Json));
        Assert.Equal(flags, RoundTrip(flags));
        Assert.Equal("\"cloudByop\"", JsonSerializer.Serialize(MeshDeploymentMode.CloudByop, Json));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<MeshCapabilities>("3", Json));
        Assert.Throws<JsonException>(() => JsonSerializer.Serialize((MeshCapabilities)64, Json));
    }

    [Theory]
    [InlineData(MeshDeploymentMode.CloudByop, MeshCapabilities.PublicRoute, true, true)]
    [InlineData(MeshDeploymentMode.Direct, MeshCapabilities.None, true, true)]
    [InlineData(MeshDeploymentMode.SelfHosted, MeshCapabilities.PublicRoute, true, false)]
    [InlineData(MeshDeploymentMode.SelfHosted, MeshCapabilities.PrivateProxy, false, false)]
    [InlineData(MeshDeploymentMode.SelfHosted, MeshCapabilities.PrivateProxy, true, true)]
    public void DeploymentChecksPrivateProxyAndCertificate(
        MeshDeploymentMode mode, MeshCapabilities flags, bool certificate, bool expected) =>
        Assert.Equal(expected, RoundTrip(new CapabilityReport(mode, flags, certificate)).IsReady);

    [Fact]
    public void EnrollmentIsPersistentSingleUseAndBoundToSandboxGeneration()
    {
        var id = SandboxId.New();
        var hour = TimeSpan.FromHours(1);
        var request = new EnrollmentRequest(id, 2, hour);
        var enrollment = new MeshEnrollment(request, SecretId.New(), DateTimeOffset.UnixEpoch);
        var options = RoundTrip(new MeshUpOptions(Anchor.PeerId, enrollment));
        Assert.Equal(enrollment, options.Enrollment);
        Assert.Equal(DateTimeOffset.UnixEpoch.AddHours(1), enrollment.ExpiresAt);
        Assert.False(request.Ephemeral);
        Assert.Equal(1, request.UsageLimit);
        Assert.Throws<ArgumentException>(() => new EnrollmentRequest(default, 1, hour));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EnrollmentRequest(id, 0, hour));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EnrollmentRequest(id, 1, TimeSpan.Zero));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EnrollmentRequest(id, 1, hour.Add(TimeSpan.FromTicks(1))));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EnrollmentRequest(id, 1, hour, 0));
        Assert.Throws<ArgumentOutOfRangeException>(() => new EnrollmentRequest(id, 1, hour, 2));
        string wire = JsonSerializer.Serialize(request, Json);
        Assert.Throws<ArgumentException>(() => JsonSerializer.Deserialize<EnrollmentRequest>(
            wire.Replace("\"ephemeral\":false", "\"ephemeral\":true"), Json));
    }

    [Fact]
    public void PublicRoutesCannotExposeThePrivateListener()
    {
        var ui = new RouteSpec(RouteKind.PrivateUi, "noe.example.org", "/");
        var hooks = new RouteSpec(RouteKind.PublicWebhook, "hooks.example.org", "/hooks/");
        Assert.Equal(ui, RoundTrip(ui));
        Assert.Equal(hooks, RoundTrip(new RouteResult(hooks, true)).Route);
        Assert.Throws<ArgumentException>(() => new RouteSpec(RouteKind.PrivateUi, ui.Host, hooks.PathPrefix));
        Assert.Throws<ArgumentException>(() => new RouteSpec(RouteKind.PublicWebhook, hooks.Host, "/"));
        Assert.Throws<ArgumentException>(() => new RouteSpec(RouteKind.PublicWebhook, hooks.Host, "/hooks/../"));
        Assert.Throws<ArgumentException>(() => new RouteSpec(RouteKind.PrivateUi, "https://noe.example.org/", "/"));
    }

    [Fact]
    public async Task ProviderResolvesIpAddressesAndUsesStringsOnTheWire()
    {
        var provider = Substitute.For<IMeshProvider>();
        var address = IPAddress.Parse("fd00::1");
        var identity = new MeshPeerIdentity(Anchor, "external", "fd00::01", Sha256Digest.New());
        var peer = new MeshPeer(identity, NodeRole.Anchor, PeerTrustLevel.TrustedAdmin, true);
        var status = new MeshStatus(MeshDeploymentMode.Direct, true, identity);
        var ct = CancellationToken.None;
        provider.GetStatusAsync(ct).Returns(status);
        provider.ResolvePeerByAddressAsync(address, ct).Returns(identity);
        provider.ListPeersAsync(ct).Returns(new[] { peer });
        Assert.Equal(identity, await provider.ResolvePeerByAddressAsync(address, ct));
        Assert.Equal(address.ToString(), RoundTrip(await provider.GetStatusAsync(ct)).LocalPeer?.MeshAddress);
        Assert.Equal(peer, RoundTrip(Assert.Single(await provider.ListPeersAsync(ct))));
        Assert.Equal(identity, RoundTrip(new MeshJoinResult(identity, true)).Identity);
        Assert.Throws<ArgumentException>(() => new MeshPeerIdentity(Anchor, "external", "host", identity.KeyFingerprint));
    }

    [Fact]
    public void AuthorityChangesRequireAHigherTermAndExplicitRecoveryConfirmation()
    {
        var term = new AuthorityTerm(42);
        var target = PeerId.New();
        var transfer = new AuthorityTransferRequest(term, Anchor.PeerId, target);
        var recover = new AuthorityRecoverRequest(term, Anchor.PeerId, target, UserId.New(), RequestId.New(), true);
        Assert.Equal(term.Next(), RoundTrip(transfer).NextTerm);
        Assert.Equal(term.Next(), RoundTrip(recover).NextTerm);
        Assert.Throws<ArgumentException>(() => new AuthorityRecoverRequest(
            term, Anchor.PeerId, target, recover.Owner, recover.StepUpReceipt, false));
        Assert.Throws<ArgumentException>(() => new AuthorityRecoverRequest(
            term, Anchor.PeerId, target, recover.Owner, default, true));
        Assert.Throws<ArgumentException>(() => new AuthorityRecoverRequest(
            term, Anchor.PeerId, target, default, recover.StepUpReceipt, true));
        var exhausted = transfer with { ExpectedTerm = new(long.MaxValue) };
        Assert.Throws<OverflowException>(() => exhausted.NextTerm);
    }

    private static CommittedCommand Commit()
    {
        var payload = JsonSerializer.SerializeToElement(new { frozen = false }, Json);
        var command = new AuthoritativeCommand(CommandId.New(), "unfreeze", Sha256Digest.Compute(payload.GetRawText()), payload);
        return new(17, AuthorityTerm.New(), Anchor.PeerId, command, 1000);
    }

    [Fact]
    public async Task AuthorityLogFollowsOnlyCommittedSubmissions()
    {
        var log = Substitute.For<IAuthorityLog>();
        var commit = Commit();
        var id = commit.Command.CommandId;
        var result = new CommandResult(id, CommandStatus.Committed, commit);
        var ct = CancellationToken.None;
        log.Mode.Returns(AuthorityMode.AnchorAuthoritative);
        log.CurrentTerm.Returns(commit.Term);
        log.IsAuthority.Returns(true);
        log.SubmitAsync(commit.Command, ct).Returns(result);
        log.FollowAsync(commit.Index - 1, ct).Returns(new[] { commit }.ToAsyncEnumerable());

        var submitted = RoundTrip(await log.SubmitAsync(commit.Command, ct));
        var followed = await log.FollowAsync(commit.Index - 1, ct).SingleAsync(ct);
        Assert.Equal(followed.Command.CommandId, submitted.Commit?.Command.CommandId);
        Assert.Equal(log.CurrentTerm, submitted.Commit?.Term);
        Assert.Equal(followed.Command.PayloadDigest, submitted.Commit?.Command.PayloadDigest);
        Assert.Null(RoundTrip(new CommandResult(id, CommandStatus.PendingAuthority)).Commit);
        var error = new NoeError(NoeErrorCode.StaleTerm, "stale");
        Assert.Equal(error, RoundTrip(new CommandResult(id, CommandStatus.Rejected, error: error)).Error);
        Assert.Throws<ArgumentException>(() => new CommandResult(id, CommandStatus.Committed));
        Assert.Throws<ArgumentException>(() => new CommandResult(CommandId.New(), CommandStatus.Committed, commit));
        Assert.Throws<ArgumentException>(() => new CommandResult(id, CommandStatus.PendingAuthority, commit));
    }

    [Fact]
    public void CursorsNeverSkipGapsOrCrossRestoresAndSnapshotsCoverMissingOrigins()
    {
        var restored = new PeerIncarnation(Anchor.PeerId, PeerIncarnationId.New());
        var cursor = new PeerCursor(Anchor, 4);
        var next = cursor.Advance(new(Anchor, 5));
        Assert.Equal(5, next.ContiguousSeq);
        Assert.Throws<ArgumentException>(() => cursor.Advance(new(Anchor, 6)));
        Assert.Throws<ArgumentException>(() => cursor.Advance(new(restored, 5)));
        var meta = RoundTrip(new OplogSnapshotMeta(SnapshotId.New(), 2, Sha256Digest.New(), [next]));
        Assert.True(meta.RequiresInstall([]));
        Assert.True(meta.RequiresInstall([cursor, new(restored, 8)]));
        Assert.False(meta.RequiresInstall([next]));
        var page = RoundTrip(new OplogPage([], meta));
        Assert.Equal(meta.SnapshotId, page.RequiredSnapshot?.SnapshotId);
        var entry = new OplogEntry(new(Anchor, 6), new(123, 0, "anchor"), "project", "id", new AddToSet("tag"));
        Assert.Throws<ArgumentException>(() => new OplogPage([entry], meta));
        var installed = RoundTrip(new SnapshotInstallResult([next], [new(restored, 1)]));
        Assert.Equal(restored, Assert.Single(installed.RebaseConflicts).Origin);
    }

    [Fact]
    public void OplogRoundTripsMergeRulesCausalDotsAndCommittedAuthority()
    {
        var value = JsonSerializer.SerializeToElement("title");
        var digest = Sha256Digest.Compute(value.GetRawText());
        var hlc = new HybridLogicalClock(Anchor.PeerId, Anchor.Incarnation).Tick(123, HybridLogicalClock.DefaultMaxSkew);
        OplogMutation[] changes =
        [
            new SetField("title", value), new AddToSet("tag"), new RemoveFromSet("tag", [new(Anchor, 1)]),
            new CompareExchange(null, digest, value), new AppendContent(digest, value), new ApplyCommit(Commit())
        ];
        foreach (var change in changes)
        {
            var entry = new OplogEntry(new(Anchor, 2), hlc, "thread", Ownership.ThreadId.Value, change, Ownership);
            var copy = RoundTrip(entry);
            Assert.Equal(change.GetType(), copy.Mutation.GetType());
            Assert.Equal(change.Consistency, copy.Mutation.Consistency);
            Assert.Equal(hlc, copy.Hlc);
            Assert.Equal(Ownership, copy.Ownership);
        }
    }

    [Fact]
    public void TransportPreservesDedupeKeyAndBindsAcknowledgementsToJournalGeneration()
    {
        ReadOnlyMemory<byte> bytes = new byte[] { 1, 2, 3 };
        var digest = Sha256Digest.Compute(bytes.Span);
        var envelope = new PeerEnvelope(Anchor, AuthorityTerm.New(), 2, PeerStream.Journals, 8, 3, RequestId.New(), bytes);
        Assert.Equal(envelope.DedupeKey, RoundTrip(envelope).DedupeKey);
        Assert.Throws<ArgumentOutOfRangeException>(() =>
            new PeerEnvelope(Anchor, envelope.AuthorityTerm, 0, PeerStream.Rpc, 1, 0, RequestId.New(), bytes));
        Assert.Throws<ArgumentException>(() =>
            new PeerEnvelope(Anchor, envelope.AuthorityTerm, 1, PeerStream.Rpc, 1, 0, default, bytes));

        var frame = RoundTrip(new JournalChunkFrame(Ownership, JournalGeneration.New(), 0, bytes, digest));
        Assert.Equal(frame.FrameDigest, Sha256Digest.Compute(frame.Bytes.Span));
        var ack = new JournalAck(Ownership, frame.Generation, bytes.Length, digest, PeerId.New());
        Assert.Equal(ack, RoundTrip(ack));
        Assert.NotEqual(ack, ack with { Generation = frame.Generation.Next() });
        Assert.NotEqual(ack, ack with { Ownership = Ownership with { OwnerEpoch = Ownership.OwnerEpoch.Next() } });
        var attachment = new AttachmentManifest(Ownership, frame.Generation, bytes.Length, digest);
        Assert.Equal(attachment, RoundTrip(attachment));
    }

    [Fact]
    public void RegistryMetadataPinsRepositoryRevisionsAndAssignsRefreshAuthorityPerGrant()
    {
        var skill = new SkillManifest(SkillId.New(), "review", SkillOrigin.Repository, Sha256Digest.New(),
            ["read"], ProjectId.New(), GitRevision.New());
        Assert.Equal(skill.Revision, RoundTrip(skill).Revision);
        Assert.Throws<ArgumentException>(() =>
            new SkillManifest(skill.SkillId, skill.Name, SkillOrigin.Repository, skill.Digest, skill.Permissions));
        var pin = new SkillPin(RunId.New(), skill.SkillId, skill.Digest);
        Assert.Equal(pin, RoundTrip(pin));

        var server = new McpServerRegistration(McpServerId.New(), "docs", McpTransport.Http, "https://docs.example.org/mcp");
        Assert.Equal(server, RoundTrip(server));
        var grant = new McpOAuthGrant(server.ServerId, GrantId.New(), Anchor.PeerId, SecretId.New());
        Assert.Equal(grant, RoundTrip(grant));
    }
}
