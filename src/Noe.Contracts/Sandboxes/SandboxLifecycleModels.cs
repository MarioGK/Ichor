using System.Text;
using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

/// <summary>
/// Request payload to provision a sandbox instance with verified Agent 37 defaults (§10.2, §22).
/// </summary>
public sealed record SandboxCreateRequest(
    SandboxId SandboxId,
    string PoolName,
    SandboxPoolType RuntimeType,
    string Region,
    SandboxShape Shape,
    int DiskGb = SandboxDefaults.DefaultDiskGb,
    SnapshotId? FromSnapshotId = null,
    bool AutoSleep = SandboxDefaults.NativeAutoSleep,
    int IdleTimeoutSeconds = SandboxDefaults.NativeIdleTimeoutSeconds,
    bool AutoWake = SandboxDefaults.NativeAutoWake,
    int? AutoDeleteSeconds = null,
    int GuestPort = SandboxDefaults.DefaultGuestPort,
    string? BootstrapEnrollmentToken = null,
    IReadOnlyDictionary<string, string>? Metadata = null)
{
    public NoeResult<SandboxCreateRequest> Validate()
    {
        if (string.IsNullOrEmpty(SandboxId.Value))
            return NoeResult<SandboxCreateRequest>.Failure(NoeErrorCode.ValidationFailed, "SandboxId is required.");

        if (string.IsNullOrWhiteSpace(PoolName))
            return NoeResult<SandboxCreateRequest>.Failure(NoeErrorCode.ValidationFailed, "PoolName is required.");

        if (string.IsNullOrWhiteSpace(Region))
            return NoeResult<SandboxCreateRequest>.Failure(NoeErrorCode.ValidationFailed, "Region is required.");

        if (Shape is null)
            return NoeResult<SandboxCreateRequest>.Failure(NoeErrorCode.ValidationFailed, "Shape is required.");

        var shapeValidation = Shape.Validate();
        if (!shapeValidation.IsSuccess)
            return NoeResult<SandboxCreateRequest>.Failure(shapeValidation.Error);

        if (DiskGb <= 0)
            return NoeResult<SandboxCreateRequest>.Failure(NoeErrorCode.ValidationFailed, "DiskGb must be positive.");

        if (RuntimeType == SandboxPoolType.Vm && DiskGb > SandboxDefaults.VmMaxDiskGb)
        {
            return NoeResult<SandboxCreateRequest>.Failure(
                NoeErrorCode.ValidationFailed,
                $"VM sandbox disk_gb ({DiskGb}) exceeds the maximum of {SandboxDefaults.VmMaxDiskGb} GB.");
        }

        if (AutoWake)
        {
            return NoeResult<SandboxCreateRequest>.Failure(
                NoeErrorCode.ValidationFailed, "auto_wake must be false on user-work sandboxes.");
        }

        if (AutoDeleteSeconds is not null)
        {
            return NoeResult<SandboxCreateRequest>.Failure(
                NoeErrorCode.ValidationFailed, "auto_delete_seconds must be null; provider auto-delete is disabled.");
        }

        if (IdleTimeoutSeconds <= 0)
        {
            return NoeResult<SandboxCreateRequest>.Failure(
                NoeErrorCode.ValidationFailed, "idle_timeout_seconds must be positive.");
        }

        if (GuestPort is < 1 or > 65535 || SandboxDefaults.IsReservedGuestPort(GuestPort))
        {
            return NoeResult<SandboxCreateRequest>.Failure(
                NoeErrorCode.ValidationFailed, $"Guest port {GuestPort} is invalid or reserved.");
        }

        return NoeResult<SandboxCreateRequest>.Success(this);
    }

    private bool PrintMembers(StringBuilder builder)
    {
        builder.Append("SandboxId = ");
        builder.Append(SandboxId);
        builder.Append(", PoolName = ");
        builder.Append(PoolName);
        builder.Append(", RuntimeType = ");
        builder.Append(RuntimeType);
        builder.Append(", Region = ");
        builder.Append(Region);
        builder.Append(", Shape = ");
        builder.Append(Shape);
        builder.Append(", DiskGb = ");
        builder.Append(DiskGb);
        builder.Append(", FromSnapshotId = ");
        builder.Append(FromSnapshotId);
        builder.Append(", AutoSleep = ");
        builder.Append(AutoSleep);
        builder.Append(", IdleTimeoutSeconds = ");
        builder.Append(IdleTimeoutSeconds);
        builder.Append(", AutoWake = ");
        builder.Append(AutoWake);
        builder.Append(", AutoDeleteSeconds = ");
        builder.Append(AutoDeleteSeconds);
        builder.Append(", GuestPort = ");
        builder.Append(GuestPort);
        builder.Append(", BootstrapEnrollmentToken = ");
        builder.Append(BootstrapEnrollmentToken is null ? "null" : "[REDACTED]");
        builder.Append(", Metadata = ");
        builder.Append(Metadata);
        return true;
    }
}

public enum SandboxCreateStatus
{
    Created,
    Replayed
}

/// <summary>
/// Result of an idempotent sandbox creation call (HTTP 201 Created vs HTTP 200 Replayed within 24 h).
/// </summary>
public sealed record SandboxCreateOutcome(
    SandboxInfo Sandbox,
    SandboxCreateStatus Status,
    bool Replayed,
    int HttpStatusCode,
    string IdempotencyKey,
    Sha256Digest RequestDigest,
    DateTimeOffset RecordedAtUtc)
{
    public static SandboxCreateOutcome Created(
        SandboxInfo sandbox,
        string idempotencyKey,
        Sha256Digest requestDigest,
        DateTimeOffset recordedAtUtc) =>
        new(sandbox, SandboxCreateStatus.Created, Replayed: false, HttpStatusCode: 201, idempotencyKey, requestDigest, recordedAtUtc);

    public static SandboxCreateOutcome ReplayedFrom(
        SandboxInfo sandbox,
        string idempotencyKey,
        Sha256Digest requestDigest,
        DateTimeOffset recordedAtUtc) =>
        new(sandbox, SandboxCreateStatus.Replayed, Replayed: true, HttpStatusCode: 200, idempotencyKey, requestDigest, recordedAtUtc);
}

/// <summary>
/// Authoritative view of a sandbox instance returned by a provider or catalog.
/// </summary>
public sealed record SandboxInfo(
    SandboxId SandboxId,
    SandboxExternalId ExternalId,
    string PoolName,
    SandboxPoolType RuntimeType,
    string Region,
    SandboxShape Shape,
    int DiskGb,
    SandboxState State,
    long StateVersion,
    JournalGeneration Generation,
    OwnerEpoch OwnerEpoch,
    bool AutoSleep,
    int IdleTimeoutSeconds,
    bool AutoWake,
    int? AutoDeleteSeconds,
    int GuestPort,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc,
    DateTimeOffset? LastActivityAtUtc = null,
    SnapshotId? SourceSnapshotId = null,
    PeerId? MeshPeerId = null,
    IReadOnlyList<TrustGroup>? TrustGroups = null,
    IReadOnlyDictionary<string, string>? Metadata = null);

/// <summary>
/// Outcome of an explicit <c>StartAsync</c> wake operation, including <see cref="MemoryNotRestored"/>
/// signaling cold resume requiring guest readiness re-verification (§10.2, §10.4, S02).
/// </summary>
public sealed record WakeOutcome(
    SandboxExternalId ExternalId,
    SandboxState PreviousState,
    SandboxState CurrentState,
    bool MemoryNotRestored,
    bool RequiresGuestRebootstrap,
    TimeSpan Elapsed,
    DateTimeOffset CompletedAtUtc,
    string? DiagnosticMessage = null);

/// <summary>
/// Allowlisted fixed recovery actions permitted via provider <c>exec</c>; free-form shell and secrets are prohibited (§10.3, §22).
/// </summary>
public enum FixedRecoveryAction
{
    RestartGuestDaemon,
    CollectDiagnostics,
    ReloadMeshTransport,
    SyncFilesystem
}

/// <summary>
/// Bounded output from executing a <see cref="FixedRecoveryAction"/> on a sandbox guest.
/// </summary>
public sealed record ExecOutcome(
    SandboxExternalId ExternalId,
    FixedRecoveryAction Action,
    int ExitCode,
    string StandardOutput,
    string StandardError,
    bool TimedOut,
    TimeSpan Duration,
    DateTimeOffset CompletedAtUtc)
{
    public bool Succeeded => !TimedOut && ExitCode == 0;
}

/// <summary>
/// Per-stage readiness probe detail for four-stage guest bootstrap (§10.3).
/// </summary>
public sealed record GuestReadinessCheck(
    GuestReadinessStage Stage,
    bool Passed,
    DateTimeOffset? ReachedAtUtc = null,
    string? Detail = null);

/// <summary>
/// Four-stage guest readiness snapshot: <c>ProcessAlive</c> -> <c>Authenticated</c> -> <c>StateSynchronized</c> -> <c>ExecutionReady</c> (§10.3, §22).
/// </summary>
public sealed record GuestReadiness(
    SandboxExternalId ExternalId,
    GuestReadinessStage Stage,
    bool LivezOk,
    bool BootstrapAuthenticated,
    bool StateSynchronized,
    bool ExecutionReady,
    DateTimeOffset CheckedAtUtc,
    IReadOnlyList<GuestReadinessCheck>? StageDetails = null,
    string? BlockingReason = null)
{
    public bool IsPlacementEligible =>
        Stage == GuestReadinessStage.ExecutionReady &&
        LivezOk &&
        BootstrapAuthenticated &&
        StateSynchronized &&
        ExecutionReady;

    public bool HasReached(GuestReadinessStage requiredStage) => Stage >= requiredStage;
}
