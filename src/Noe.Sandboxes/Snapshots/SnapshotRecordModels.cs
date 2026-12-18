using System.Globalization;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Lifecycle state of a tracked golden base snapshot in <c>base_snapshots</c>.
/// </summary>
public enum BaseSnapshotState
{
    Building,
    Active,
    Superseded,
    Quarantined,
    FailedHygiene,
    Deprecated,
    ReapPending,
    Reaped
}

/// <summary>
/// Authoritative catalog record for a content-addressed golden base snapshot.
/// </summary>
public sealed record BaseSnapshotRecord(
    SnapshotOutcome Outcome,
    string PoolName,
    SnapshotStamp Stamp,
    BaseSnapshotState State,
    bool HygienePassed,
    DateTimeOffset UpdatedAtUtc,
    DateTimeOffset? RetiredAtUtc = null,
    SnapshotHygieneReport? LastHygieneReport = null,
    IReadOnlyList<string>? Warnings = null,
    AuthorityTerm AuthorityTerm = default)
{
    /// <summary>
    /// A snapshot is eligible for production reuse ONLY when it is Active AND backed by
    /// passing credential-free hygiene verification (R-REVPN H6).
    /// </summary>
    public bool IsReusableActive =>
        State == BaseSnapshotState.Active &&
        Outcome.CredentialFreeVerified &&
        HygienePassed;
}

/// <summary>
/// Dependency link in <c>snapshot_dependencies</c> preventing orphan reaping while active.
/// </summary>
public sealed record SnapshotDependency(
    SnapshotId SnapshotId,
    string DependentKind,
    string DependentId,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset? ReleasedAtUtc = null,
    AuthorityTerm AuthorityTerm = default)
{
    public bool IsActive => ReleasedAtUtc is null;
}

/// <summary>
/// Outcome of evaluating a golden snapshot size against F04 decimal byte thresholds.
/// </summary>
public enum SnapshotSizeBudgetStatus
{
    Ok,
    Warning,
    HardCapExceeded
}

/// <summary>
/// Result of evaluating a snapshot's stored byte count against the 12 GB warning and 15 GB decimal hard cap.
/// </summary>
public sealed record SnapshotSizeBudgetEvaluation(
    SnapshotSizeBudgetStatus Status,
    long StoredBytes,
    decimal StoredDecimalGb,
    long WarningThresholdBytes,
    long HardCapBytes,
    string? Message = null)
{
    public bool IsAllowed => Status != SnapshotSizeBudgetStatus.HardCapExceeded;
    public bool HasWarning => Status == SnapshotSizeBudgetStatus.Warning;
}

/// <summary>
/// Enforces F04 golden image size caps using decimal bytes (1 GB = 1,000,000,000 bytes).
/// </summary>
public static class SnapshotSizeBudgetEvaluator
{
    public const long DecimalBytesPerGb = 1_000_000_000L;
    public const long DefaultWarningBytes = SandboxDefaults.ImageSizeWarningGb * DecimalBytesPerGb; // 12,000,000,000
    public const long DefaultHardCapBytes = SandboxDefaults.ImageSizeHardCapGb * DecimalBytesPerGb; // 15,000,000,000

    public static SnapshotSizeBudgetEvaluation Evaluate(
        long storedBytes,
        long warningThresholdBytes = DefaultWarningBytes,
        long hardCapBytes = DefaultHardCapBytes)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(storedBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(warningThresholdBytes);
        if (hardCapBytes <= warningThresholdBytes)
            throw new ArgumentOutOfRangeException(nameof(hardCapBytes), "Hard cap must exceed warning threshold.");

        decimal storedGb = Math.Round(storedBytes / (decimal)DecimalBytesPerGb, 4, MidpointRounding.AwayFromZero);
        decimal warningGb = warningThresholdBytes / (decimal)DecimalBytesPerGb;
        decimal hardCapGb = hardCapBytes / (decimal)DecimalBytesPerGb;

        if (storedBytes >= hardCapBytes)
        {
            string message = string.Create(
                CultureInfo.InvariantCulture,
                $"Golden snapshot size {storedGb:0.###} GB ({storedBytes:N0} bytes) meets or exceeds the {hardCapGb:0.###} GB ({hardCapBytes:N0} bytes) decimal hard cap; promotion refused.");
            return new SnapshotSizeBudgetEvaluation(
                SnapshotSizeBudgetStatus.HardCapExceeded,
                storedBytes,
                storedGb,
                warningThresholdBytes,
                hardCapBytes,
                message);
        }

        if (storedBytes >= warningThresholdBytes)
        {
            string message = string.Create(
                CultureInfo.InvariantCulture,
                $"Golden snapshot size {storedGb:0.###} GB ({storedBytes:N0} bytes) exceeds the {warningGb:0.###} GB ({warningThresholdBytes:N0} bytes) CI warning threshold (hard cap: {hardCapGb:0.###} GB).");
            return new SnapshotSizeBudgetEvaluation(
                SnapshotSizeBudgetStatus.Warning,
                storedBytes,
                storedGb,
                warningThresholdBytes,
                hardCapBytes,
                message);
        }

        return new SnapshotSizeBudgetEvaluation(
            SnapshotSizeBudgetStatus.Ok,
            storedBytes,
            storedGb,
            warningThresholdBytes,
            hardCapBytes);
    }
}

/// <summary>
/// Reason an existing base snapshot was retained rather than reaped during an orphan sweep.
/// </summary>
public enum SnapshotReapSkipReason
{
    ActiveSnapshot,
    WithinKeepLatestWindow,
    WithinGracePeriod,
    HasActiveDependencies,
    NotEligibleState,
    ExternalCleanupFailed,
    CleanerNotConfigured,
    ExternalCleanupUnconfirmed
}

/// <summary>
/// Record of a single orphaned base snapshot reaped and its reclaimed storage cost at $0.08/GB-mo.
/// </summary>
public sealed record ReapedSnapshotEntry(
    SnapshotId SnapshotId,
    string PoolName,
    long StoredBytes,
    decimal ReclaimedGb,
    decimal ReclaimedMonthlyUsd,
    DateTimeOffset ReapedAtUtc);

/// <summary>
/// Diagnostic record explaining why a snapshot was not reaped during an orphan sweep.
/// </summary>
public sealed record SkippedSnapshotEntry(
    SnapshotId SnapshotId,
    string PoolName,
    SnapshotReapSkipReason Reason,
    string Detail);

/// <summary>
/// Summary report produced by <see cref="SandboxSnapshotPipeline.ReapOrphanedSnapshotsAsync"/>.
/// </summary>
public sealed record SnapshotReapReport(
    DateTimeOffset EvaluatedAtUtc,
    IReadOnlyList<ReapedSnapshotEntry> Reaped,
    IReadOnlyList<SkippedSnapshotEntry> Skipped,
    long TotalReclaimedBytes,
    decimal TotalReclaimedGb,
    decimal EstimatedMonthlySavingsUsd);
