namespace Noe.Data.Entities;

/// <summary>
/// Provisioned sandbox instance metadata and runtime settings.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SandboxEntity
{
    public string SandboxId { get; set; } = "";
    public string ExternalId { get; set; } = "";
    public string Provider { get; set; } = "agent37";
    public string Pool { get; set; } = "";
    public string RuntimeType { get; set; } = "";
    public string Shape { get; set; } = "";
    public string Region { get; set; } = "";
    public int DiskGb { get; set; }
    public long Generation { get; set; }
    public long OwnerEpoch { get; set; }
    public string State { get; set; } = "";
    public long StateVersion { get; set; }
    public string TrustGroup { get; set; } = "private";
    public bool AutoSleep { get; set; } = true;
    public int IdleTimeoutSeconds { get; set; } = 3600;
    public bool AutoWake { get; set; }
    public int? AutoDeleteSeconds { get; set; }
    public int GuestPort { get; set; } = 18420;
    public string? SourceSnapshotId { get; set; }
    public string? MeshPeerId { get; set; }
    public string? ReadinessStage { get; set; }
    public string? MetadataJson { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? LastActivityAtMs { get; set; }
    public long? DeletedAtMs { get; set; }
}

/// <summary>
/// Durable idempotent sandbox provisioning intent sent with <c>Idempotency-Key</c>.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SandboxIntentEntity
{
    public string IntentId { get; set; } = "";
    public string SandboxId { get; set; } = "";
    public string IdempotencyKey { get; set; } = "";
    public string Pool { get; set; } = "";
    public string RuntimeType { get; set; } = "";
    public string Shape { get; set; } = "";
    public string Region { get; set; } = "";
    public int DiskGb { get; set; }
    public string TrustGroup { get; set; } = "private";
    public string RequestDigest { get; set; } = "";
    public string RequestJson { get; set; } = "";
    public string State { get; set; } = "planned";
    public string? ExternalId { get; set; }
    public int? HttpStatusCode { get; set; }
    public bool Replayed { get; set; }
    public string? LastError { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? ExpiresAtMs { get; set; }
}

/// <summary>
/// Atomic placement reservation for CPU turn slots, RAM, disk growth, and budget prior to dispatch.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class PlacementReservationEntity
{
    public string ReservationId { get; set; } = "";
    public string? SandboxId { get; set; }
    public string? HostPeerId { get; set; }
    public string ProjectId { get; set; } = "";
    public string ThreadId { get; set; } = "";
    public string TrustGroup { get; set; } = "private";
    public int TurnSlots { get; set; }
    public long EstimatedRamMb { get; set; }
    public double EstimatedDiskGrowthGib { get; set; }
    public decimal ReservedBudgetUsd { get; set; }
    public string State { get; set; } = "active";
    public long AuthorityTerm { get; set; }
    public long OwnerEpoch { get; set; }
    public long CreatedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? ReleasedAtMs { get; set; }
}

/// <summary>
/// Protected hold preventing sandbox idle sleep and driving guest heartbeat while active.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class LifecycleHoldEntity
{
    public string HoldId { get; set; } = "";
    public string SandboxId { get; set; } = "";
    public string Kind { get; set; } = "";
    public string OwnerRef { get; set; } = "";
    public string? ThreadId { get; set; }
    public string? Reason { get; set; }
    public string State { get; set; } = "active";
    public long AuthorityTerm { get; set; }
    public long AcquiredAtMs { get; set; }
    public long? ExpiresAtMs { get; set; }
    public long? ReleasedAtMs { get; set; }
}

/// <summary>
/// Generation-bound evacuation manifest required prior to destructive sandbox deletion.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EvacuationManifestEntity
{
    public string ManifestId { get; set; } = "";
    public string SandboxId { get; set; } = "";
    public string ExternalId { get; set; } = "";
    public long SandboxGeneration { get; set; }
    public long OwnerEpoch { get; set; }
    public string ManifestDigest { get; set; } = "";
    public string ThreadsJson { get; set; } = "[]";
    public string ScratchDirectoriesJson { get; set; } = "[]";
    public string RetainedArtifactDigestsJson { get; set; } = "[]";
    public string UserApprovedExclusionsJson { get; set; } = "[]";
    public bool HasUnresolvedGaps { get; set; }
    public bool AllMandatoryAccountedFor { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// Generation-bound replication acknowledgement for an evacuation manifest.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class EvacuationAckEntity
{
    public string AckId { get; set; } = "";
    public string ManifestId { get; set; } = "";
    public string SandboxId { get; set; } = "";
    public long SandboxGeneration { get; set; }
    public string ManifestDigest { get; set; } = "";
    public string ReplicatedToPeerId { get; set; } = "";
    public bool AnchorReachable { get; set; }
    public bool AllTransfersCertain { get; set; }
    public string AcknowledgedThreadsJson { get; set; } = "[]";
    public long? JournalByteLength { get; set; }
    public string? JournalSha256 { get; set; }
    public long AuthorityTerm { get; set; }
    public long AcknowledgedAtMs { get; set; }
}

/// <summary>
/// Persisted receipt authorizing destructive sandbox deletion and tracking independent mesh cleanup.
/// [ConsistencyClass.ImmutableAppend]
/// </summary>
public sealed class DeletionReceiptEntity
{
    public string ReceiptId { get; set; } = "";
    public string SandboxId { get; set; } = "";
    public string ExternalId { get; set; } = "";
    public long SandboxGeneration { get; set; }
    public string EvacuationManifestId { get; set; } = "";
    public string EvacuationManifestDigest { get; set; } = "";
    public string VerificationAckId { get; set; } = "";
    public bool NetBirdPeerCleanupScheduled { get; set; }
    public string? IssuedBy { get; set; }
    public long AuthorityTerm { get; set; }
    public long IssuedAtMs { get; set; }
    public long? ConfirmedDeletedAtMs { get; set; }
}

/// <summary>
/// Content-addressed base golden snapshot built in credential-free builder mode.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class BaseSnapshotEntity
{
    public string SnapshotId { get; set; } = "";
    public string StampDigest { get; set; } = "";
    public string PoolName { get; set; } = "";
    public string Mode { get; set; } = "filesystem";
    public string RuntimeType { get; set; } = "";
    public string Region { get; set; } = "";
    public string Architecture { get; set; } = "";
    public int DiskGb { get; set; }
    public long StoredBytes { get; set; }
    public string TemplateDigest { get; set; } = "";
    public string SetupScriptDigest { get; set; } = "";
    public string NoeVersion { get; set; } = "";
    public string CliVersionsJson { get; set; } = "{}";
    public string? TemplateSettingsJson { get; set; }
    public string? SourceSandboxExternalId { get; set; }
    public string? ExternalSnapshotRef { get; set; }
    public string State { get; set; } = "building";
    public bool CredentialFreeVerified { get; set; }
    public bool HygienePassed { get; set; }
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long UpdatedAtMs { get; set; }
    public long? RetiredAtMs { get; set; }
}

/// <summary>
/// Tracks live dependents preventing orphan reaping of a base snapshot.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class SnapshotDependencyEntity
{
    public string SnapshotId { get; set; } = "";
    public string DependentKind { get; set; } = "";
    public string DependentId { get; set; } = "";
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long? ReleasedAtMs { get; set; }
}

/// <summary>
/// Projected-cost reservation protecting in-flight turns and sandbox placements under budget caps.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class BudgetReservationEntity
{
    public string ReservationId { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string? ThreadId { get; set; }
    public string? SandboxId { get; set; }
    public decimal ReservedUsd { get; set; }
    public decimal? ActualUsd { get; set; }
    public string Purpose { get; set; } = "";
    public string State { get; set; } = "active";
    public long AuthorityTerm { get; set; }
    public long CreatedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? SettledAtMs { get; set; }
}

/// <summary>
/// Renewable account-level quota slice leased to an execution node across shared provider accounts.
/// [ConsistencyClass.AuthoritativeSerialized]
/// </summary>
public sealed class QuotaLeaseEntity
{
    public string LeaseId { get; set; } = "";
    public string ProviderAccountId { get; set; } = "";
    public string PeerId { get; set; } = "";
    public int RpmQuota { get; set; }
    public long TpmQuota { get; set; }
    public int ConcurrencyQuota { get; set; }
    public decimal? CostCapUsd { get; set; }
    public string State { get; set; } = "active";
    public long AuthorityTerm { get; set; }
    public long IssuedAtMs { get; set; }
    public long RenewedAtMs { get; set; }
    public long ExpiresAtMs { get; set; }
    public long? ReleasedAtMs { get; set; }
}
