using System.Collections.Immutable;
using Noe.Primitives;

namespace Noe.Contracts.Mesh;

public enum SkillOrigin { BuiltIn, Global, Project, Repository }

public sealed record SkillManifest(
    SkillId SkillId, string Name, SkillOrigin Origin, Sha256Digest Digest, ImmutableArray<string> Permissions,
    ProjectId? ProjectId = null, GitRevision? Revision = null)
{
    public SkillOrigin Origin { get; } = Origin;
    public GitRevision? Revision { get; } = Origin != SkillOrigin.Repository || Revision is not null
        ? Revision : throw new ArgumentException("Repository skills require a commit.", nameof(Revision));
}

public sealed record SkillPin(RunId RunId, SkillId SkillId, Sha256Digest Digest);

public enum McpTransport { Stdio, Http, Sse }

/// <summary>Endpoint names a URL or executable. Credentials are resolved separately by the vault.</summary>
public sealed record McpServerRegistration(McpServerId ServerId, string Name, McpTransport Transport, string Endpoint);

/// <summary>Only the assigned peer refreshes this grant. Consumers request short-lived access over RPC.</summary>
public sealed record McpOAuthGrant(McpServerId ServerId, GrantId GrantId, PeerId RefreshAuthorityPeerId, SecretId SecretRef);
