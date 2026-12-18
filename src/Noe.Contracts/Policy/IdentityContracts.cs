using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Policy;

public sealed record UserAccount(
    UserId UserId,
    string DisplayName,
    string Handle,
    string AvatarAccent,
    DateTimeOffset CreatedAt,
    string? NetBirdUserRef = null,
    DateTimeOffset? DisabledAt = null);

public sealed record WorkspaceDescriptor(
    WorkspaceId WorkspaceId,
    string Name,
    UserId OwnerUserId,
    string DefaultAccent,
    DateTimeOffset CreatedAt);

public sealed record WorkspaceMember(
    WorkspaceId WorkspaceId,
    UserId UserId,
    [property: JsonRequired] WorkspaceRole Role,
    UserId? InvitedBy,
    DateTimeOffset JoinedAt,
    DateTimeOffset? RemovedAt = null);

public sealed record WorkspaceInvite(
    string InviteId,
    WorkspaceId WorkspaceId,
    [property: JsonRequired] WorkspaceRole Role,
    UserId CreatedBy,
    DateTimeOffset ExpiresAt,
    DateTimeOffset? UsedAt = null);

/// <summary>Returned only to the issuer. Persist just the invite and a hash of the token.</summary>
public sealed record IssuedInvite(WorkspaceInvite Invite, string Token)
{
    public override string ToString() => nameof(IssuedInvite);
}

public sealed record DeviceSession(
    SessionId SessionId,
    UserId UserId,
    string DeviceId,
    DateTimeOffset CreatedAt,
    DateTimeOffset LastSeenAt,
    DateTimeOffset ExpiresAt,
    Sha256Digest UserAgentDigest,
    PeerId? MeshPeerRef = null,
    DateTimeOffset? RevokedAt = null,
    DateTimeOffset? StepUpVerifiedAt = null);

/// <summary>One-use loopback POST body. The server determines expiry from the original issuance.</summary>
public sealed record BootstrapCodeExchange(string Code, string DeviceId, Sha256Digest UserAgentDigest)
{
    public override string ToString() => nameof(BootstrapCodeExchange);
}
