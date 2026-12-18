using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Configuration for <see cref="SandboxSnapshotPipeline"/> (§10.7–§10.8, F04, S05).
/// </summary>
public sealed class SnapshotPipelineOptions
{
    public const string DefaultBuilderRole = "builder";
    public const string DefaultArchitecture = "linux/amd64";

    /// <summary>
    /// Compute shape used when spawning ephemeral credential-free builder and hygiene child sandboxes.
    /// </summary>
    public SandboxShape BuilderShape { get; set; } = SandboxShape.Small4x16;

    /// <summary>
    /// Default base OCI template reference passed to the provider when creating a builder sandbox
    /// if no explicit template reference is provided on the build options or stamp settings.
    /// </summary>
    public string? DefaultBuilderTemplateRef { get; set; }

    /// <summary>
    /// Whether the pipeline invokes <see cref="FixedRecoveryAction.SyncFilesystem"/> on the builder
    /// before taking a <see cref="SnapshotMode.Filesystem"/> snapshot when supported by the provider.
    /// </summary>
    public bool SyncFilesystemBeforeSnapshot { get; set; } = true;

    /// <summary>
    /// Optional non-secret default environment variables propagated to builder sandboxes (validated by <see cref="BuilderCredentialGuard"/>).
    /// </summary>
    public Dictionary<string, string> DefaultBuilderEnvironment { get; set; } =
        new(StringComparer.Ordinal);

    /// <summary>
    /// Golden image decimal byte thresholds from F04 (12 GB warning, 15 GB hard cap).
    /// </summary>
    public long SizeWarningThresholdBytes { get; set; } = SnapshotSizeBudgetEvaluator.DefaultWarningBytes;

    /// <summary>
    /// Golden image decimal byte hard cap from F04 (15,000,000,000 bytes). Snapshots at or above this cap are refused.
    /// </summary>
    public long SizeHardCapBytes { get; set; } = SnapshotSizeBudgetEvaluator.DefaultHardCapBytes;

    /// <summary>
    /// Retention policy for <see cref="SandboxSnapshotPipeline.ReapOrphanedSnapshotsAsync"/>.
    /// </summary>
    public SnapshotRetentionPolicy Retention { get; set; } = new();

    /// <summary>
    /// Verification policy for two-child hygiene checks (<see cref="SnapshotHygieneVerifier"/>).
    /// </summary>
    public SnapshotHygieneOptions Hygiene { get; set; } = new();

    /// <summary>
    /// Authority term recorded on snapshot catalog writes.
    /// </summary>
    public AuthorityTerm AuthorityTerm { get; set; } = new(1);

    public NoeResult<SnapshotPipelineOptions> Validate()
    {
        if (BuilderShape is null)
            return NoeResult<SnapshotPipelineOptions>.Failure(NoeErrorCode.ValidationFailed, "BuilderShape is required.");

        NoeResult<SandboxShape> shapeResult = BuilderShape.Validate();
        if (!shapeResult.IsSuccess)
            return NoeResult<SnapshotPipelineOptions>.Failure(shapeResult.Error);

        if (SizeWarningThresholdBytes <= 0)
        {
            return NoeResult<SnapshotPipelineOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "SizeWarningThresholdBytes must be positive.");
        }

        if (SizeHardCapBytes <= SizeWarningThresholdBytes)
        {
            return NoeResult<SnapshotPipelineOptions>.Failure(
                NoeErrorCode.ValidationFailed,
                "SizeHardCapBytes must be strictly greater than SizeWarningThresholdBytes.");
        }

        if (Retention is null)
            return NoeResult<SnapshotPipelineOptions>.Failure(NoeErrorCode.ValidationFailed, "Retention policy is required.");

        NoeResult<SnapshotRetentionPolicy> retentionResult = Retention.Validate();
        if (!retentionResult.IsSuccess)
            return NoeResult<SnapshotPipelineOptions>.Failure(retentionResult.Error);

        if (Hygiene is null)
            return NoeResult<SnapshotPipelineOptions>.Failure(NoeErrorCode.ValidationFailed, "Hygiene options are required.");

        NoeResult<bool> envValidation = BuilderCredentialGuard.ValidateBuilderEnvironment(DefaultBuilderEnvironment);
        if (!envValidation.IsSuccess)
            return NoeResult<SnapshotPipelineOptions>.Failure(envValidation.Error);

        return NoeResult<SnapshotPipelineOptions>.Success(this);
    }
}

/// <summary>
/// Retention windows for orphan base snapshot reaping (§10.8, S05).
/// </summary>
public sealed record SnapshotRetentionPolicy(
    int KeepLatestPerPool = SnapshotRetentionPolicy.DefaultKeepLatestPerPool,
    int GracePeriodDays = SnapshotRetentionPolicy.DefaultGracePeriodDays)
{
    public const int DefaultKeepLatestPerPool = 2;
    public const int DefaultGracePeriodDays = 7;

    public TimeSpan GracePeriod => TimeSpan.FromDays(GracePeriodDays);

    public NoeResult<SnapshotRetentionPolicy> Validate()
    {
        if (KeepLatestPerPool < 1)
        {
            return NoeResult<SnapshotRetentionPolicy>.Failure(
                NoeErrorCode.ValidationFailed,
                "KeepLatestPerPool must be at least 1 so the active base snapshot is always retained.");
        }

        if (GracePeriodDays < 0)
        {
            return NoeResult<SnapshotRetentionPolicy>.Failure(
                NoeErrorCode.ValidationFailed,
                "GracePeriodDays cannot be negative.");
        }

        return NoeResult<SnapshotRetentionPolicy>.Success(this);
    }
}

/// <summary>
/// Configuration governing two-child hygiene probes (<see cref="SnapshotHygieneVerifier"/>).
/// </summary>
public sealed class SnapshotHygieneOptions
{
    public static IReadOnlyList<string> DefaultRequiredToolchains { get; } =
    [
        "/opt/dotnet",
        "/opt/go",
        "/opt/node",
        "/opt/noe/bin/noe",
        "/usr/local/bin/gh",
        "/usr/local/bin/rg"
    ];

    /// <summary>
    /// Baked toolchain prefixes or binary paths that must be present on both hygiene children.
    /// </summary>
    public IReadOnlyList<string> RequiredToolchains { get; set; } = DefaultRequiredToolchains;

    /// <summary>
    /// Additional forbidden path prefixes checked on hygiene children beyond the built-in Astra H11 list.
    /// </summary>
    public IReadOnlyList<string> AdditionalForbiddenPaths { get; set; } = [];

    /// <summary>
    /// Compute shape used when booting the two ephemeral hygiene child sandboxes.
    /// </summary>
    public SandboxShape ChildShape { get; set; } = SandboxShape.Small4x16;
}

/// <summary>
/// Per-build execution options supplementing <see cref="SnapshotBuildRequest"/>.
/// </summary>
public sealed record SnapshotBuildOptions(
    SandboxShape? BuilderShape = null,
    string? BaseTemplateRef = null,
    IReadOnlyDictionary<string, string>? BuilderEnvironment = null,
    Func<SandboxInfo, CancellationToken, ValueTask>? WarmupAction = null,
    bool ForceRebuild = false);

/// <summary>
/// Structured warning emitted when a built golden snapshot exceeds the 12 GB CI warning threshold
/// (while remaining below the 15 GB decimal hard cap).
/// </summary>
public sealed record SnapshotBudgetWarning(
    SnapshotId SnapshotId,
    string PoolName,
    long StoredBytes,
    long WarningThresholdBytes,
    long HardCapBytes,
    string Message,
    DateTimeOffset EmittedAtUtc);

/// <summary>
/// Optional sink receiving size-budget and toolchain-pin warnings emitted by the snapshot pipeline.
/// </summary>
public interface ISnapshotWarningSink
{
    ValueTask OnSizeBudgetWarningAsync(SnapshotBudgetWarning warning, CancellationToken ct);
}

/// <summary>
/// Confirmation status returned by <see cref="IConfirmedSnapshotArtifactCleaner"/> when deleting a remote snapshot artifact (T19-M7).
/// </summary>
public enum SnapshotArtifactDeletionStatus
{
    Deleted,
    AlreadyAbsent,
    NotDeleted,
    Unconfirmed
}

/// <summary>
/// Optional cleaner invoked when the orphan reaper or size-cap gate deletes a remote snapshot artifact.
/// </summary>
public interface ISnapshotArtifactCleaner
{
    ValueTask DeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct);
}

/// <summary>
/// Extended artifact cleaner that explicitly reports whether remote deletion or absence (404) was confirmed (T19-M7).
/// </summary>
public interface IConfirmedSnapshotArtifactCleaner : ISnapshotArtifactCleaner
{
    ValueTask<SnapshotArtifactDeletionStatus> TryDeleteSnapshotArtifactAsync(SnapshotOutcome snapshot, CancellationToken ct);
}

/// <summary>
/// Optional issuer for zero-thread ephemeral builder and hygiene-probe sandbox deletion receipts.
/// </summary>
public interface IBuilderDeletionReceiptIssuer
{
    ValueTask<DeletionReceiptId> IssueEphemeralReceiptAsync(
        SandboxId sandboxId,
        SandboxExternalId externalId,
        string purpose,
        CancellationToken ct);
}
