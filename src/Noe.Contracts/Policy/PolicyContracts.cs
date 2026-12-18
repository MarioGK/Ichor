using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Policy;

public enum TrustGroup { Private, Public, Sensitive }
public enum PrincipalKind { User, Peer, Handler, System, Device, Specialist, External }

/// <summary>Only the trusted base and administrative overrides contribute to this snapshot.</summary>
public sealed record PolicySnapshot(
    ProjectId ProjectId,
    GitRevision TrustedBase,
    Sha256Digest Digest,
    MergePolicy MergePolicy,
    IReadOnlyList<string> ProtectedPaths,
    IReadOnlyDictionary<HandlerId, IReadOnlyList<Capability>> GrantedHandlerCapabilities,
    IReadOnlyList<OutboundDestination> OutboundAllowlist,
    TrustGroup TrustGroup = TrustGroup.Private);

public sealed record MergePolicy(
    bool AutoMerge,
    string Method,
    bool PreferMergeQueue,
    bool RequireStrictUpToDate,
    int MaxUpdateAttempts,
    IReadOnlyList<string> RequiredChecks,
    IReadOnlyList<ExternalCheck> ExternalChecks);

public sealed record ExternalCheck(string Name, string App);
public sealed record OutboundDestination(string AllowlistId, string Scheme, string Host, int Port);

/// <summary>
/// Resolved by the trusted host. Missing role and trust level convey no privileges.
/// <see cref="WorkspaceRole"/> applies only inside <see cref="WorkspaceId"/>: a role without a workspace grants
/// nothing workspace-scoped. <see cref="IsInstanceAdmin"/> is the distinct instance-level administrator flag; a
/// workspace <see cref="Noe.Primitives.WorkspaceRole.Owner"/> is never an instance administrator by virtue of that role.
/// </summary>
public sealed record Principal(
    [property: JsonRequired] PrincipalKind Kind,
    UserId? UserId = null,
    WorkspaceRole? WorkspaceRole = null,
    SessionId? SessionId = null,
    DateTimeOffset? StepUpVerifiedAt = null,
    PeerId? PeerId = null,
    PeerTrustLevel? PeerTrustLevel = null,
    HandlerVersionId? HandlerVersionId = null,
    HandlerRunId? HandlerRunId = null,
    string? DeviceId = null,
    string? SpecialistRole = null,
    RunId? RunId = null,
    string? ExternalLogin = null,
    WorkspaceId? WorkspaceId = null,
    bool IsInstanceAdmin = false);

/// <summary>Workspace scoping shared by every authorization surface.</summary>
public static class PrincipalWorkspaceScope
{
    /// <summary>
    /// True when <paramref name="principal"/> may act on resources of <paramref name="workspace"/>: trusted
    /// <see cref="PrincipalKind.System"/> code, an instance-administrator user, or a principal resolved for that
    /// workspace. A principal without a workspace is never in scope, and only users carry the instance flag.
    /// </summary>
    public static bool IsInWorkspace(this Principal principal, WorkspaceId workspace)
    {
        ArgumentNullException.ThrowIfNull(principal);
        return principal.Kind == PrincipalKind.System
            || (principal.Kind == PrincipalKind.User && principal.IsInstanceAdmin)
            || (principal.WorkspaceId is { } own && own != default && own == workspace);
    }
}

/// <summary>For example, "http:status" has name "http" and qualifier "status".</summary>
public sealed record Capability(string Name, string? Qualifier = null);

public sealed record ResourceRef(string Kind, string Id, ProjectId? ProjectId = null, WorkspaceId? WorkspaceId = null);

public sealed record Decision(
    bool Allowed = false,
    string Reason = "Denied",
    bool RequiresStepUp = false,
    bool RequiresOwnerApproval = false);

public sealed record ProtectedPathResult(
    [property: JsonRequired] bool Triggered,
    IReadOnlyList<string> MatchedPaths,
    [property: JsonRequired] bool RequiresOwnerApproval);

public sealed record GrantRequest(
    PeerId PeerId,
    ProjectId ProjectId,
    ProviderInstanceId ProviderInstanceId,
    RunId RunId,
    IReadOnlyList<Capability> Capabilities,
    TimeSpan RequestedTtl);

/// <summary>Grant metadata only. Sleep or a generation change invalidates a grant before expiry.</summary>
public sealed record ExecutionGrant(
    [property: JsonRequired] GrantId GrantId,
    [property: JsonRequired] PeerId PeerId,
    [property: JsonRequired] ProjectId ProjectId,
    [property: JsonRequired] ProviderInstanceId ProviderInstanceId,
    [property: JsonRequired] RunId RunId,
    [property: JsonRequired] Capability Capability,
    [property: JsonRequired] long Generation,
    DateTimeOffset IssuedAt,
    DateTimeOffset ExpiresAt)
{
    public DateTimeOffset IssuedAt { get; } = IssuedAt;
    public DateTimeOffset ExpiresAt { get; } =
        ExpiresAt > IssuedAt && ExpiresAt - IssuedAt <= TimeSpan.FromHours(12)
            ? ExpiresAt : throw new ArgumentOutOfRangeException(nameof(ExpiresAt));
}

public sealed record GrantSet(IReadOnlyList<ExecutionGrant> Grants);

/// <summary>Addresses are IP literals approved for this hop only.</summary>
public sealed record OutboundDecision(
    bool Allowed,
    string Reason,
    [property: JsonRequired] bool StripSecretHeaders,
    IReadOnlyList<string> ResolvedAddresses);
