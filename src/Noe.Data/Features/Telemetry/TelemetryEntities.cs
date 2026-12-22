namespace Noe.Data.Entities;

/// <summary>
/// PII-free execution telemetry fact replacing upstream <c>StatisticsArchiveStore</c>.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class RunFactEntity
{
    public string FactId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string? ThreadId { get; set; }
    public string? RunId { get; set; }
    public string? SpecialistRole { get; set; }
    public string Provider { get; set; } = "";
    public string ModelId { get; set; } = "";
    public string Outcome { get; set; } = "";
    public long InputTokens { get; set; }
    public long OutputTokens { get; set; }
    public long CacheHitTokens { get; set; }
    public long CacheMissTokens { get; set; }
    public decimal CostUsd { get; set; }
    public long DurationMs { get; set; }
    public string? FaultKind { get; set; }
    public string? EnvDigest { get; set; }
    public long RecordedAtMs { get; set; }
}

/// <summary>
/// Actionable human attention request card. Stores NO plaintext secret values or one-use secret handles.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class NeedsYouEntity
{
    public string RequestId { get; set; } = "";
    public string WorkspaceId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string? ThreadId { get; set; }
    public string Kind { get; set; } = "";
    public string State { get; set; } = "open";
    public string Title { get; set; } = "";
    public string? Summary { get; set; }
    public string? OptionsJson { get; set; }
    public bool Urgent { get; set; }
    public long Version { get; set; } = 1;
    public string? ClaimedByUserId { get; set; }
    public long? ClaimedAtMs { get; set; }
    public string? AnsweredByUserId { get; set; }
    public string? AnswerRef { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? ExpiresAtMs { get; set; }
    public long? ResolvedAtMs { get; set; }
}

/// <summary>
/// Atomic first-responder claim record enforcing <c>UNIQUE(request_id)</c> on multiplayer <c>Needs you</c> cards.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class NeedsYouClaimEntity
{
    public string ClaimId { get; set; } = "";
    public string RequestId { get; set; } = "";
    public string ClaimedByUserId { get; set; } = "";
    public long AuthorityTerm { get; set; }
    public long ClaimedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? ReleasedAtMs { get; set; }
}

/// <summary>
/// Versioned model routing profile stored as data (never code).
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ModelProfileEntity
{
    public string ProfileId { get; set; } = "";
    public int Version { get; set; }
    public string Provider { get; set; } = "";
    public string ModelId { get; set; } = "";
    public string Tier { get; set; } = "";
    public long? ContextWindowTokens { get; set; }
    public long? MaxOutputTokens { get; set; }
    public string? ReasoningEffort { get; set; }
    public string CapabilitiesJson { get; set; } = "{}";
    public bool Active { get; set; } = true;
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// Versioned provider endpoint profile with pricing, wire API, and capability metadata.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class ProviderProfileEntity
{
    public string ProviderProfileId { get; set; } = "";
    public string Provider { get; set; } = "";
    public string Endpoint { get; set; } = "";
    public int Version { get; set; }
    public string ModelIdFormat { get; set; } = "bare";
    public string WireApi { get; set; } = "";
    public string? ReasoningParamPath { get; set; }
    public string PricingJson { get; set; } = "{}";
    public string CapabilitiesJson { get; set; } = "{}";
    public long EffectiveFromMs { get; set; }
    public long? EffectiveUntilMs { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// Web Push (VAPID) subscription bound to a user device.
/// [ConsistencyClass.Lww]
/// </summary>
public sealed class PushSubscriptionEntity
{
    public string SubscriptionId { get; set; } = "";
    public string UserId { get; set; } = "";
    public string DeviceId { get; set; } = "";
    public string Endpoint { get; set; } = "";
    public string P256dhKey { get; set; } = "";
    public string AuthKey { get; set; } = "";
    public bool Active { get; set; } = true;
    public long HlcPhysicalMs { get; set; }
    public int HlcLogical { get; set; }
    public string OriginPeerId { get; set; } = "";
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// Recorded result of an automated backup restore drill or evacuation restore test.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class RestoreDrillEntity
{
    public string DrillId { get; set; } = "";
    public string BackupManifestId { get; set; } = "";
    public string TargetKind { get; set; } = "empty_node";
    public string Outcome { get; set; } = "";
    public long DurationMs { get; set; }
    public long VerifiedRows { get; set; }
    public bool IntegrityOk { get; set; }
    public bool NewIncarnationMinted { get; set; }
    public string? DiagnosticsJson { get; set; }
    public string? RunByUserId { get; set; }
    public long ExecutedAtMs { get; set; }
}

/// <summary>
/// Immutable manifest describing a verified backup snapshot of SQLite databases, journals, and CAS metadata.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class BackupManifestEntity
{
    public string ManifestId { get; set; } = "";
    public string PeerId { get; set; } = "";
    public long Incarnation { get; set; }
    public string SchemaVersion { get; set; } = "";
    public string DbFileRef { get; set; } = "";
    public string DbSha256 { get; set; } = "";
    public long DbSizeBytes { get; set; }
    public string? JournalsManifestDigest { get; set; }
    public long TotalSizeBytes { get; set; }
    public bool Encrypted { get; set; }
    public string? KeyId { get; set; }
    public string? StorageLocation { get; set; }
    public long CreatedAtMs { get; set; }
    public long? ExpiresAtMs { get; set; }
}
