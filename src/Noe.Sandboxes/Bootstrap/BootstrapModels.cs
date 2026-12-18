using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Entities;
using Noe.Primitives;
using Noe.Sandboxes.Agent37;
using Noe.Sandboxes.StaticHost;

namespace Noe.Sandboxes.Bootstrap;

/// <summary>
/// Configuration options for guest bootstrap, four-stage readiness polling, wake-before-dial,
/// Agent 37 webhooks, and orphan reconciliation (S02).
/// </summary>
public sealed class SandboxBootstrapOptions
{
    public const string DefaultManagedMetadataKey = "noe_managed";
    public const string DefaultManagedMetadataValue = "true";

    /// <summary>
    /// Lifetime of a single-use <c>NOE_BOOTSTRAP_TOKEN</c>. Defaults to 15 minutes (bounded to 1 hour max).
    /// </summary>
    public TimeSpan BootstrapTokenTtl { get; set; } = TimeSpan.FromMinutes(15);

    /// <summary>
    /// Default overall deadline for <see cref="SandboxBootstrapCoordinator.WaitForReadyAsync"/>.
    /// </summary>
    public TimeSpan DefaultReadinessDeadline { get; set; } = TimeSpan.FromSeconds(60);

    /// <summary>
    /// Default overall deadline for <see cref="SandboxBootstrapCoordinator.EnsureAwakeAndReadyAsync"/> wake/relocation waiting.
    /// </summary>
    public TimeSpan DefaultWakeDeadline { get; set; } = TimeSpan.FromSeconds(90);

    /// <summary>
    /// Initial backoff delay between readiness / wake polls.
    /// </summary>
    public TimeSpan PollInitialBackoff { get; set; } = TimeSpan.FromMilliseconds(250);

    /// <summary>
    /// Maximum backoff delay between readiness / wake polls.
    /// </summary>
    public TimeSpan PollMaxBackoff { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Relative jitter factor in <c>[0.0, 0.5]</c> applied to poll backoff intervals.
    /// </summary>
    public double PollJitterFactor { get; set; } = 0.2;

    /// <summary>
    /// Dynamic getter returning the active Agent 37 Standard Webhooks signing secret (<c>whsec_...</c>).
    /// </summary>
    public Func<string>? WebhookSigningSecretProvider { get; set; }

    /// <summary>
    /// Optional static-host provider configuration registered alongside bootstrap services.
    /// </summary>
    public StaticHostProviderOptions? StaticHosts { get; set; }

    public NoeResult<SandboxBootstrapOptions> Validate()
    {
        if (BootstrapTokenTtl <= TimeSpan.Zero || BootstrapTokenTtl > TimeSpan.FromHours(1))
        {
            return NoeResult<SandboxBootstrapOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "BootstrapTokenTtl must be greater than zero and at most 1 hour.");
        }

        if (DefaultReadinessDeadline <= TimeSpan.Zero)
        {
            return NoeResult<SandboxBootstrapOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "DefaultReadinessDeadline must be positive.");
        }

        if (DefaultWakeDeadline <= TimeSpan.Zero)
        {
            return NoeResult<SandboxBootstrapOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "DefaultWakeDeadline must be positive.");
        }

        if (PollInitialBackoff < TimeSpan.Zero)
        {
            return NoeResult<SandboxBootstrapOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "PollInitialBackoff cannot be negative.");
        }

        if (PollMaxBackoff < PollInitialBackoff)
        {
            return NoeResult<SandboxBootstrapOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "PollMaxBackoff must be greater than or equal to PollInitialBackoff.");
        }

        if (double.IsNaN(PollJitterFactor) || double.IsInfinity(PollJitterFactor) || PollJitterFactor is < 0.0 or > 0.5)
        {
            return NoeResult<SandboxBootstrapOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "PollJitterFactor must be between 0.0 and 0.5.");
        }

        if (StaticHosts is not null)
        {
            NoeResult<StaticHostProviderOptions> staticValidation = StaticHosts.Validate();
            if (!staticValidation.IsSuccess)
                return NoeResult<SandboxBootstrapOptions>.Failure(staticValidation.Error);
        }

        return NoeResult<SandboxBootstrapOptions>.Success(this);
    }
}

/// <summary>
/// Parameters for minting a single-use <c>NOE_BOOTSTRAP_TOKEN</c> bound to <c>(SandboxId, PeerId, Generation)</c>.
/// </summary>
public sealed record BootstrapTokenRequest(
    SandboxId SandboxId,
    PeerId PeerId,
    JournalGeneration Generation,
    SandboxExternalId? ExternalId = null,
    string? MeshSetupKeyId = null,
    TimeSpan? TimeToLive = null);

/// <summary>
/// One-time issuance result returned to the create caller.
/// <see cref="ToString"/> intentionally redacts <see cref="RawToken"/> so raw secrets never enter logs.
/// </summary>
public sealed record BootstrapTokenIssuance(
    SandboxId SandboxId,
    SandboxExternalId? ExternalId,
    PeerId PeerId,
    JournalGeneration Generation,
    Sha256Digest TokenHash,
    string RawToken,
    DateTimeOffset IssuedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    string? MeshSetupKeyId = null)
{
    public override string ToString() =>
        $"BootstrapTokenIssuance {{ SandboxId = {SandboxId}, ExternalId = {ExternalId}, PeerId = {PeerId}, Generation = {Generation}, TokenHash = {TokenHash}, RawToken = [REDACTED], IssuedAtUtc = {IssuedAtUtc:O}, ExpiresAtUtc = {ExpiresAtUtc:O} }}";
}

/// <summary>
/// Server-side stored bootstrap token metadata. Holds ONLY the SHA-256 hash — NEVER the raw token.
/// </summary>
public sealed record BootstrapTokenRecord(
    SandboxId SandboxId,
    SandboxExternalId? ExternalId,
    PeerId PeerId,
    JournalGeneration Generation,
    Sha256Digest TokenHash,
    DateTimeOffset IssuedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    string? MeshSetupKeyId,
    bool IsRedeemed,
    DateTimeOffset? RedeemedAtUtc = null);

/// <summary>
/// Atomic verification outcome from <see cref="IBootstrapTokenStore.TryRedeemAsync"/>.
/// </summary>
public enum BootstrapRedemptionStatus
{
    Succeeded = 0,
    NotFound,
    InvalidToken,
    AlreadyRedeemed,
    Expired,
    BindingMismatch
}

/// <summary>
/// Result of atomically verifying and invalidating a bootstrap token in <see cref="IBootstrapTokenStore"/>.
/// </summary>
public sealed record BootstrapRedemptionResult(
    BootstrapRedemptionStatus Status,
    BootstrapTokenRecord? Record = null,
    string? FailureReason = null)
{
    public bool Succeeded => Status == BootstrapRedemptionStatus.Succeeded;
}

/// <summary>
/// Outcome of completing guest bootstrap, including server-side invalidation, optional NetBird setup-key revocation,
/// and <c>PATCH /v1/instances/{id}</c> unsetting <c>NOE_BOOTSTRAP_TOKEN: null</c>.
/// </summary>
public sealed record BootstrapCompletionResult(
    bool Succeeded,
    BootstrapRedemptionStatus Status,
    SandboxId SandboxId,
    SandboxExternalId? ExternalId,
    PeerId? PeerId,
    JournalGeneration? Generation,
    bool EnvUnsetAttempted,
    bool EnvUnsetSucceeded,
    Exception? EnvUnsetError,
    bool MeshSetupKeyRevokeAttempted,
    bool MeshSetupKeyRevoked,
    Exception? MeshSetupKeyRevokeError,
    DateTimeOffset CompletedAtUtc,
    string? DiagnosticMessage = null);

/// <summary>
/// Locally tracked lifecycle and cold-wake state for a sandbox instance, updated by wakes and webhooks.
/// </summary>
public sealed record TrackedSandboxState(
    SandboxExternalId ExternalId,
    SandboxState State,
    DateTimeOffset UpdatedAtUtc,
    SandboxId? SandboxId = null,
    DateTimeOffset? LastStatusTimestampUtc = null,
    bool MemoryNotRestored = false,
    bool InMemoryProcessesLost = false,
    bool RequiresColdWakeResync = false,
    GuestReadinessStage LastReadinessStage = GuestReadinessStage.Unknown,
    string? LastStatusReasonCode = null,
    string? LastStatusReasonMessage = null);

/// <summary>
/// Result of <see cref="SandboxBootstrapCoordinator.EnsureAwakeAndReadyAsync"/> wake-before-dial orchestration.
/// </summary>
public sealed record EnsureAwakeResult(
    SandboxExternalId ExternalId,
    bool IsReady,
    bool WakeTriggered,
    bool WasAsyncRelocation,
    bool MemoryNotRestored,
    bool InMemoryProcessesLost,
    bool ColdWakeResyncTriggered,
    SandboxState FinalState,
    WakeOutcome? WakeOutcome,
    GuestReadiness Readiness,
    string? DiagnosticMessage = null);

/// <summary>
/// Processing disposition for an inbound Agent 37 Standard Webhooks delivery.
/// </summary>
public enum Agent37WebhookProcessingStatus
{
    Processed = 0,
    Deduplicated,
    IgnoredStale,
    IgnoredUnsupportedEvent,
    Rejected
}

/// <summary>
/// Result returned by <see cref="Agent37WebhookHandler.HandleAsync"/>.
/// </summary>
public sealed record Agent37WebhookHandleResult(
    Agent37WebhookProcessingStatus Status,
    bool Accepted,
    bool StateUpdated,
    bool Deduplicated,
    bool MemoryNotRestored,
    string? WebhookId = null,
    SandboxExternalId? ExternalId = null,
    SandboxState? AppliedState = null,
    InboxReceiptEntity? Receipt = null,
    Agent37WebhookVerificationFailure VerificationFailure = Agent37WebhookVerificationFailure.None,
    string? DiagnosticMessage = null);

/// <summary>
/// Known local registry row supplied to <see cref="SandboxReconciler"/> for orphan and drift detection.
/// </summary>
public sealed record KnownSandboxRecord(
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    SandboxState State,
    PeerId? MeshPeerId = null,
    string? ExternalMeshPeerId = null,
    DeletionReceiptId? DeletionReceiptId = null);

/// <summary>
/// Provider instance flagged as orphaned by <see cref="SandboxReconciler"/>. Never auto-deleted.
/// </summary>
public sealed record OrphanedSandboxFinding(
    SandboxInfo Instance,
    string Reason,
    bool HasVerifiedDeletionReceipt,
    bool DeletionRequiresVerifiedReceipt = true,
    bool AutoDeleted = false);

/// <summary>
/// Mesh peer flagged as orphaned by <see cref="SandboxReconciler"/>. Never auto-deleted.
/// </summary>
public sealed record OrphanedMeshPeerFinding(
    MeshPeer Peer,
    string Reason,
    bool HasVerifiedDeletionReceipt,
    bool DeletionRequiresVerifiedReceipt = true,
    bool AutoDeleted = false);

/// <summary>
/// State divergence between a known local registry row and the live sandbox provider.
/// </summary>
public sealed record SandboxStateDriftFinding(
    KnownSandboxRecord RegistryRecord,
    SandboxInfo? LiveInstance,
    string Reason);

/// <summary>
/// Read-only reconciliation report produced by <see cref="SandboxReconciler.ReconcileAsync"/>.
/// </summary>
public sealed record SandboxReconciliationReport(
    DateTimeOffset ReconciledAtUtc,
    IReadOnlyList<OrphanedSandboxFinding> OrphanedInstances,
    IReadOnlyList<OrphanedMeshPeerFinding> OrphanedMeshPeers,
    IReadOnlyList<SandboxStateDriftFinding> StateDrifts,
    int InspectedProviderInstances,
    int InspectedMeshPeers,
    int KnownRegistryRows)
{
    public bool HasFindings =>
        OrphanedInstances.Count > 0 ||
        OrphanedMeshPeers.Count > 0 ||
        StateDrifts.Count > 0;
}
