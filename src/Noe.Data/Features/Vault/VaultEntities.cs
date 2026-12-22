namespace Noe.Data.Entities;

/// <summary>
/// Versioned vault encryption key generation supporting bounded overlap rotation.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class VaultKeyGenerationEntity
{
    public string KeyId { get; set; } = "";
    public long Generation { get; set; }
    public int FormatVersion { get; set; } = 1;
    public string Algorithm { get; set; } = "AES-256-GCM";
    public string State { get; set; } = "active";
    public bool PasswordWrapped { get; set; }
    public byte[]? WrappedKeyCiphertext { get; set; }
    public byte[]? WrapSalt { get; set; }
    public byte[]? WrapNonce { get; set; }
    public byte[]? WrapTag { get; set; }
    public int? WrapIterations { get; set; }
    public byte[]? SentinelCiphertext { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long? OverlapUntilMs { get; set; }
    public long? RetiredAtMs { get; set; }
}

/// <summary>
/// Encrypted vault secret record authenticated by <c>aad_identity</c> and scoped with nullable uniqueness.
/// Scope values: <c>global|project|provider|mcp|webhook</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SecretEntity
{
    public string SecretId { get; set; } = "";
    public string KeyId { get; set; } = "";
    public int FormatVersion { get; set; } = 1;
    public byte[] Nonce { get; set; } = [];
    public byte[] Ciphertext { get; set; } = [];
    public byte[] Tag { get; set; } = [];
    public string AadIdentity { get; set; } = "";
    public string Scope { get; set; } = "global";
    public string? ScopeId { get; set; }
    public string Name { get; set; } = "";
    public long Version { get; set; } = 1;
    public byte[]? FingerprintHmac { get; set; }
    public long AuthorityTerm { get; set; }
    public string? UpdatedByUserId { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? DeletedAtMs { get; set; }
}

/// <summary>
/// Scoped execution grant metadata authorizing a peer/worker/sandbox to receive short-lived capabilities.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SecretGrantEntity
{
    public string GrantId { get; set; } = "";
    public string SecretId { get; set; } = "";
    public string PeerId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string ProviderInstanceId { get; set; } = "";
    public string RunId { get; set; } = "";
    public string CapabilityName { get; set; } = "";
    public string? CapabilityQualifier { get; set; }
    public long Generation { get; set; }
    public long AuthorityTerm { get; set; }
    public long IssuedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// Monotonic grant generation counter per peer or scope bumped on revocation.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class GrantGenerationEntity
{
    public string ScopeKey { get; set; } = "";
    public long Generation { get; set; }
    public string? Reason { get; set; }
    public string? UpdatedByUserId { get; set; }
    public long AuthorityTerm { get; set; }
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// Administrative and trusted-base effective policy snapshot version.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class PolicyVersionEntity
{
    public string PolicyVersionId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public long Version { get; set; }
    public string TrustedBaseSha { get; set; } = "";
    public string PolicyDigest { get; set; } = "";
    public string PolicyJson { get; set; } = "{}";
    public string TrustGroup { get; set; } = "private";
    public bool AutoMergeFrozen { get; set; }
    public bool AllowEmptyProtectedPaths { get; set; }
    public string? AuthorUserId { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long? SupersededAtMs { get; set; }
}

/// <summary>
/// Immutable capability manifest declared by a handler version or principal.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class CapabilityManifestEntity
{
    public string ManifestDigest { get; set; } = "";
    public string SubjectKind { get; set; } = "";
    public string SubjectId { get; set; } = "";
    public string CapabilitiesJson { get; set; } = "[]";
    public string? OutboundAllowlistJson { get; set; }
    public bool RequiresOwnerApproval { get; set; }
    public string? ApprovedByUserId { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long? ApprovedAtMs { get; set; }
}

/// <summary>
/// Project protected-path glob set evaluated against the trusted base revision.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ProtectedPathSetEntity
{
    public string PathSetId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public long Version { get; set; }
    public string PathsJson { get; set; } = "[]";
    public bool AllowEmpty { get; set; }
    public string Source { get; set; } = "default";
    public string Digest { get; set; } = "";
    public string? UpdatedByUserId { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// One-use ephemeral binding for a <c>request_secret</c> card. Stores only ref id and hash — NEVER plaintext secrets.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SecretRequestBindingEntity
{
    public string RefId { get; set; } = "";
    public string RefHash { get; set; } = "";
    public string RequestId { get; set; } = "";
    public string SessionId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string Operation { get; set; } = "";
    public string Consumer { get; set; } = "";
    public string ConsumerPeerId { get; set; } = "";
    public bool Consumed { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? ConsumedAtMs { get; set; }
}
