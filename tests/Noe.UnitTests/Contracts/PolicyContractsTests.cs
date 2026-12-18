using System.Text.Json;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Contracts;

public sealed class PolicyContractsTests
{
    private static readonly JsonSerializerOptions Options = NoeJsonConventions.Options;
    private static readonly DateTimeOffset Now = DateTimeOffset.UnixEpoch;

    private static T RoundTrip<T>(T value) where T : class
    {
        string json = JsonSerializer.Serialize(value, Options);
        var copy = Assert.IsType<T>(JsonSerializer.Deserialize<T>(json, Options));
        Assert.Equal(json, JsonSerializer.Serialize(copy, Options));
        return copy;
    }

    [Fact]
    public void EffectivePolicyPreservesTrustedRevisionHandlerKeysAndDestinations()
    {
        var handler = HandlerId.New();
        var capability = new Capability("http", "status");
        var policy = new PolicySnapshot(
            ProjectId.New(), GitRevision.New(), Sha256Digest.New(),
            new MergePolicy(true, "squash", true, true, 3, ["build"], [new("ci", "github-actions")]),
            [".noe/**"], new Dictionary<HandlerId, IReadOnlyList<Capability>> { [handler] = [capability] },
            [new("status", "https", "status.example.org", 443)]);

        var copy = RoundTrip(policy);
        Assert.Equal(policy.TrustedBase, copy.TrustedBase);
        Assert.Equal(TrustGroup.Private, copy.TrustGroup);
        Assert.Equal(capability, Assert.Single(copy.GrantedHandlerCapabilities[handler]));
        Assert.Equal(443, Assert.Single(copy.OutboundAllowlist).Port);
        RoundTrip(new ProtectedPathResult(true, [".noe/policy.toml"], true));
        RoundTrip(new OutboundDecision(true, "approved", true, ["192.0.2.1", "2001:db8::1"]));
    }

    [Fact]
    public void MissingDecisionOrPrincipalPrivilegesFailClosed()
    {
        var decision = JsonSerializer.Deserialize<Decision>("{}", Options);
        Assert.NotNull(decision);
        Assert.Equal(new Decision(), decision);
        Assert.False(decision.Allowed);
        Assert.False(JsonSerializer.Deserialize<Decision>("""{"requiresStepUp":true}""", Options)!.Allowed);
        var user = RoundTrip(new Principal(PrincipalKind.User, UserId.New(), SessionId: SessionId.New()));
        Assert.Null(user.WorkspaceRole);
        Assert.Null(user.PeerTrustLevel);
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<WorkspaceMember>("{}", Options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<OutboundDecision>("""{"allowed":true}""", Options));
    }

    [Fact]
    public void ExecutionGrantsPreserveScopeAndBoundExpiry()
    {
        var request = RoundTrip(new GrantRequest(PeerId.New(), ProjectId.New(), ProviderInstanceId.New(),
            RunId.New(), [new("gates.run")], TimeSpan.FromHours(12)));
        ExecutionGrant Issue(TimeSpan ttl) => new(GrantId.New(), request.PeerId, request.ProjectId,
            request.ProviderInstanceId, request.RunId, request.Capabilities[0], 2, Now, Now + ttl);

        var grant = Issue(request.RequestedTtl);
        Assert.Equal(grant, Assert.Single(RoundTrip(new GrantSet([grant])).Grants));
        var unscoped = JsonSerializer.SerializeToNode(grant, Options)!.AsObject();
        foreach (string key in new[] { "projectId", "providerInstanceId", "runId" })
        {
            var value = unscoped[key];
            Assert.True(unscoped.Remove(key));
            Assert.Throws<JsonException>(() => unscoped.Deserialize<ExecutionGrant>(Options));
            unscoped[key] = value;
        }
        Assert.Throws<ArgumentOutOfRangeException>(() => Issue(TimeSpan.Zero));
        Assert.Throws<ArgumentOutOfRangeException>(() => Issue(request.RequestedTtl + TimeSpan.FromTicks(1)));
    }

    [Fact]
    public void UncertainEffectRetainsTheIntentAndDispatchFenceForRecovery()
    {
        var intent = RoundTrip(new EffectIntent(IntentKey.New(), "comment", ProjectId.New(), "{}", "trace-1"));
        var term = AuthorityTerm.New();
        var record = new EffectRecord(EffectId.New(), intent.IntentKey, intent.EffectKind, EffectState.OutcomeUnknown,
            term, term.Next(), 1, null, "timeout", Now, Now.AddSeconds(10),
            intent.ProjectId, intent.PayloadJson, intent.CorrelationId);
        Assert.Equal(record, RoundTrip(record));
        Assert.Contains("\"effectState\":\"outcomeUnknown\"", JsonSerializer.Serialize(record, Options));
        RoundTrip(new ReconcileResult(ReconcileOutcome.Confirmed, new ExternalReceipt("{}", 200)));
        RoundTrip(new ReconcileResult(ReconcileOutcome.Failed, Failure: new EffectFailure("rejected", 403)));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<ReconcileResult>("{}", Options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<EffectRecord>("{}", Options));
    }

    [Fact]
    public void ReplayValidationChangesDoNotChangeCallIdentity()
    {
        var run = HandlerRunId.New();
        var identity = CallIdentity.Create(run, "check", "item");
        var validation = new StoredValidation("github.check", Sha256Digest.Compute("{}"),
            Sha256Digest.New(), Sha256Digest.New(), Sha256Digest.New());
        var cached = new CallReplay(identity, CallReplayStatus.Cached, validation, new CallResult("true", EffectId.New()));
        Assert.Equal(cached, RoundTrip(cached));

        StoredValidation[] changed =
        [
            validation with { Operation = "github.label" },
            validation with { InputDigest = Sha256Digest.New() },
            validation with { ScriptDigest = Sha256Digest.New() },
            validation with { ManifestDigest = Sha256Digest.New() },
            validation with { PolicyDigest = Sha256Digest.New() }
        ];
        foreach (var other in changed)
        {
            var replay = RoundTrip(new CallReplay(CallIdentity.Create(run, "check", "item"),
                CallReplayStatus.ValidationMismatch, other));
            Assert.Equal(cached.Identity, replay.Identity);
            Assert.NotEqual(cached.Validation, replay.Validation);
            Assert.Null(replay.Result);
        }
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<StoredValidation>("{}", Options));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<CallReplay>("{}", Options));
    }

    [Fact]
    public void DeviceMembershipClaimsAndAuditRetainAttribution()
    {
        var user = UserId.New();
        var workspace = WorkspaceId.New();
        var digest = Sha256Digest.New();
        RoundTrip(new UserAccount(user, "Ana", "ana", "blue", Now));
        RoundTrip(new WorkspaceDescriptor(workspace, "team", user, "blue", Now));
        RoundTrip(new WorkspaceMember(workspace, user, WorkspaceRole.Owner, null, Now));
        var invite = RoundTrip(new IssuedInvite(new WorkspaceInvite("i", workspace,
            WorkspaceRole.Collaborator, user, Now.AddHours(24)), "invite-token"));
        Assert.DoesNotContain(invite.Token, invite.ToString());
        var bootstrap = RoundTrip(new BootstrapCodeExchange("bootstrap-code", "device", digest));
        Assert.DoesNotContain(bootstrap.Code, bootstrap.ToString());
        RoundTrip(new DeviceSession(SessionId.New(), user, bootstrap.DeviceId, Now, Now, Now.AddHours(2),
            digest, PeerId.New(), StepUpVerifiedAt: Now));
        var actor = new ActorAttribution(user, UserId.New(), RunAsPolicy.ExplicitGrant, AuthorityTerm.New(), GrantId.New());
        var claim = RoundTrip(new NeedsYouClaimResult(RequestId.New(), NeedsYouState.Claimed, 2, user, Now, Now.AddMinutes(10)));
        var target = new ResourceRef("request", claim.RequestId.Value, ProjectId.New(), workspace);
        var entry = RoundTrip(new AuditLogEntry("audit", workspace, actor, "claim", target, digest, Now));
        Assert.Equal(claim.ClaimedBy, entry.Attribution.ActorUserId);
        Assert.NotEqual(claim.ClaimedBy, entry.Attribution.RunAsUserId);
        RoundTrip(new DriveLearningProposal("proposal", ProjectId.New(), "TEAM.md", 5, "patch", user,
            ThreadId.New(), LearningProposalState.Open));
    }

    [Fact]
    public void SnapshotDefaultsToPrivateAndRetainsFrozenDigestAndRevocation()
    {
        var request = RoundTrip(new ShareSnapshotRequest(WorkspaceId.New(), ShareSnapshotKind.ThreadExcerpt, "thread"));
        Assert.False(request.PublicRoute);
        var snapshot = new ShareSnapshotRecord(ShareSnapshotId.New(), request.WorkspaceId, request.Kind,
            request.SourceRef, "cas:html", null, Sha256Digest.New(), UserId.New(), null, Now, false, 1);
        Assert.Equal(snapshot, RoundTrip(snapshot));
    }

    [Fact]
    public void SecretMetadataAndRequestBindingExposeOnlyMetadataAndReferences()
    {
        var project = ProjectId.New();
        var metadata = RoundTrip(new SecretMetadata(SecretId.New(), SecretScope.Project, project.Value,
            "api-key", 1, VaultKeyId.New(), Now));
        var json = JsonSerializer.SerializeToElement(metadata, Options);
        Assert.Equal(["keyId", "name", "scope", "scopeId", "secretId", "updatedAt", "version"],
            json.EnumerateObject().Select(p => p.Name).Order(StringComparer.Ordinal));
        var binding = new SecretRequestBinding("one-use", RequestId.New(), SessionId.New(), project,
            "deploy", "runner", PeerId.New(), Now.AddMinutes(1));
        Assert.Equal(binding, RoundTrip(binding));
        Assert.DoesNotContain(binding.RefId, binding.ToString());
    }

    [Fact]
    public void PolicyEngineSignaturesMatchSection22()
    {
        Assert.Equal(6, typeof(IPolicyEngine).GetMethods().Length);
        Check<IPolicyEngine, ValueTask<PolicySnapshot>>("GetEffectiveAsync", typeof(ProjectId), typeof(GitRevision));
        Check<IPolicyEngine, ValueTask<Decision>>("AuthorizeAsync", typeof(Principal), typeof(Capability), typeof(ResourceRef));
        Check<IPolicyEngine, ValueTask<Decision>>("AuthorizeHandlerAsync", typeof(HandlerVersionId), typeof(Capability), typeof(ResourceRef));
        Check<IPolicyEngine, ValueTask<ProtectedPathResult>>("EvaluateProtectedPathsAsync", typeof(RoundKey), typeof(IReadOnlyList<string>));
        Check<IPolicyEngine, ValueTask<GrantSet>>("IssueExecutionGrantsAsync", typeof(GrantRequest));
        Check<IPolicyEngine, ValueTask<OutboundDecision>>("AuthorizeOutboundAsync", typeof(HandlerVersionId), typeof(Uri));
    }

    [Fact]
    public void LedgerSignaturesMatchSection22()
    {
        Assert.Equal(9, typeof(IExecutionLedger).GetMethods().Length);
        Check<IExecutionLedger, ValueTask<EffectRecord>>("PlanAsync", typeof(EffectIntent));
        Check<IExecutionLedger, ValueTask<EffectRecord>>("MarkDispatchedAsync", typeof(EffectId), typeof(AuthorityTerm));
        Check<IExecutionLedger, ValueTask<EffectRecord>>("ConfirmAsync", typeof(EffectId), typeof(ExternalReceipt));
        Check<IExecutionLedger, ValueTask<EffectRecord>>("FailAsync", typeof(EffectId), typeof(EffectFailure));
        Check<IExecutionLedger, ValueTask<EffectRecord>>("MarkOutcomeUnknownAsync", typeof(EffectId), typeof(string));
        Check<IExecutionLedger, ValueTask<ReconcileResult>>("ReconcileAsync", typeof(EffectId));
        Check<IExecutionLedger, IAsyncEnumerable<EffectRecord>>("ListUnsettledAsync");
        Check<IExecutionLedger, ValueTask<CallReplay>>("BeginCallAsync", typeof(CallIdentity), typeof(StoredValidation), typeof(bool));
        Check<IExecutionLedger, ValueTask>("CompleteCallAsync", typeof(CallIdentity), typeof(CallResult));
        Check<IEffectReconciler, ValueTask<ReconcileResult>>("ReconcileAsync", typeof(EffectRecord));
    }

    private static void Check<TService, TResult>(string name, params Type[] parameters)
    {
        var method = typeof(TService).GetMethod(name, [.. parameters, typeof(CancellationToken)]);
        Assert.NotNull(method);
        Assert.Equal(typeof(TResult), method.ReturnType);
    }
}
