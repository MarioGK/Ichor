using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Policy;

public sealed record SecretMetadata(
    SecretId SecretId,
    [property: JsonRequired] SecretScope Scope,
    string? ScopeId,
    string Name,
    long Version,
    VaultKeyId KeyId,
    DateTimeOffset UpdatedAt);

/// <summary>Ephemeral reference for the intended peer only. Never journal it or persist it as an answer.</summary>
public sealed record SecretRequestBinding(
    string RefId,
    RequestId RequestId,
    SessionId SessionId,
    ProjectId ProjectId,
    string Operation,
    string Consumer,
    PeerId ConsumerPeerId,
    DateTimeOffset ExpiresAt)
{
    public override string ToString() => nameof(SecretRequestBinding);
}
