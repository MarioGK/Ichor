namespace Noe.Data.Entities;

/// <summary>
/// Mesh-synced MCP server registration with nullable scope uniqueness.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class McpServerEntity
{
    public string ServerId { get; set; } = "";
    public string Scope { get; set; } = "global";
    public string? ScopeId { get; set; }
    public string Name { get; set; } = "";
    public string Transport { get; set; } = "";
    public string Endpoint { get; set; } = "";
    public string? ArgsJson { get; set; }
    public string? SecretRef { get; set; }
    public string? CompatibilityJson { get; set; }
    public bool Enabled { get; set; } = true;
    public long Version { get; set; } = 1;
    public long AuthorityTerm { get; set; }
    public long HlcPhysicalMs { get; set; }
    public int HlcLogical { get; set; }
    public string OriginPeerId { get; set; } = "";
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? DeletedAtMs { get; set; }
}

/// <summary>
/// OAuth grant binding for an MCP server with a single authoritative refresh peer.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class McpOAuthGrantEntity
{
    public string GrantId { get; set; } = "";
    public string ServerId { get; set; } = "";
    public string RefreshAuthorityPeerId { get; set; } = "";
    public string SecretRef { get; set; } = "";
    public string? ScopesJson { get; set; }
    public long GrantGeneration { get; set; } = 1;
    public string State { get; set; } = "active";
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? ExpiresAtMs { get; set; }
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// Registered skill definition recording origin, content digest, permissions, and privileged approval state.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SkillEntity
{
    public string SkillId { get; set; } = "";
    public string Origin { get; set; } = "";
    public string? ScopeId { get; set; }
    public string Name { get; set; } = "";
    public string Digest { get; set; } = "";
    public string Permissions { get; set; } = "read";
    public bool IsPrivileged { get; set; }
    public string ApprovalState { get; set; } = "approved";
    public string? RepositoryRevision { get; set; }
    public string? ShadowsSkillId { get; set; }
    public string? ApprovedByUserId { get; set; }
    public long Version { get; set; } = 1;
    public long AuthorityTerm { get; set; }
    public long HlcPhysicalMs { get; set; }
    public int HlcLogical { get; set; }
    public string OriginPeerId { get; set; } = "";
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? ApprovedAtMs { get; set; }
    public long? DeletedAtMs { get; set; }
}

/// <summary>
/// Immutable pin binding a specific skill digest to an executing run.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class SkillPinEntity
{
    public string RunId { get; set; } = "";
    public string SkillId { get; set; } = "";
    public string Digest { get; set; } = "";
    public long PinnedAtMs { get; set; }
}
