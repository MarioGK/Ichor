using Noe.Primitives;

namespace Noe.Contracts.Sandboxes;

public enum SandboxBudgetState
{
    Nominal,
    SoftCapReached,
    DispatchCapReached
}

/// <summary>
/// Monthly sandbox spend policy with soft warning cap (default 80%) and dispatch cap (100%) (§10.10, §24.1).
/// </summary>
public sealed record SandboxBudgetPolicy(
    decimal MonthlyBudgetUsd = SandboxDefaults.DefaultMonthlyBudgetUsd,
    int SoftCapPercent = SandboxDefaults.DefaultSoftCapPercent,
    int DispatchCapPercent = SandboxDefaults.DefaultDispatchCapPercent,
    decimal DiskUsdPerGbMonth = SandboxDefaults.DiskUsdPerGbMonth,
    decimal SnapshotUsdPerGbMonth = SandboxDefaults.SnapshotUsdPerGbMonth)
{
    public decimal SoftCapUsd => Math.Round(MonthlyBudgetUsd * SoftCapPercent / 100m, 4, MidpointRounding.AwayFromZero);
    public decimal DispatchCapUsd => Math.Round(MonthlyBudgetUsd * DispatchCapPercent / 100m, 4, MidpointRounding.AwayFromZero);

    public NoeResult<SandboxBudgetPolicy> Validate()
    {
        if (MonthlyBudgetUsd <= 0m)
            return NoeResult<SandboxBudgetPolicy>.Failure(NoeErrorCode.ValidationFailed, "MonthlyBudgetUsd must be positive.");
        if (SoftCapPercent is < 1 or > 100)
            return NoeResult<SandboxBudgetPolicy>.Failure(NoeErrorCode.ValidationFailed, "SoftCapPercent must be between 1 and 100.");
        if (DispatchCapPercent < SoftCapPercent || DispatchCapPercent > 100)
            return NoeResult<SandboxBudgetPolicy>.Failure(NoeErrorCode.ValidationFailed, "DispatchCapPercent must be between SoftCapPercent and 100.");
        if (DiskUsdPerGbMonth < 0m || SnapshotUsdPerGbMonth < 0m)
            return NoeResult<SandboxBudgetPolicy>.Failure(NoeErrorCode.ValidationFailed, "Storage pricing rates cannot be negative.");

        return NoeResult<SandboxBudgetPolicy>.Success(this);
    }
}

/// <summary>
/// Breakdown of estimated or accrued sandbox costs using verified $0.08/GB-mo disk and snapshot pricing (§10.2, §10.10).
/// </summary>
public sealed record SandboxCostEstimate(
    decimal ComputeUsd,
    decimal DiskUsd,
    decimal SnapshotUsd,
    decimal TokenUsd = 0m)
{
    public const decimal DiskUsdPerGbMonth = SandboxDefaults.DiskUsdPerGbMonth;
    public const decimal SnapshotUsdPerGbMonth = SandboxDefaults.SnapshotUsdPerGbMonth;

    public decimal TotalUsd => ComputeUsd + DiskUsd + SnapshotUsd + TokenUsd;

    public static decimal ComputeDiskUsd(int diskGb, decimal months = 1m)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        ArgumentOutOfRangeException.ThrowIfNegative(months);
        return Math.Round(diskGb * DiskUsdPerGbMonth * months, 6, MidpointRounding.AwayFromZero);
    }

    public static decimal ComputeStorageUsd(long bytes, decimal months = 1m)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(bytes);
        ArgumentOutOfRangeException.ThrowIfNegative(months);
        decimal gb = bytes / 1_000_000_000m;
        return Math.Round(gb * SnapshotUsdPerGbMonth * months, 6, MidpointRounding.AwayFromZero);
    }

    public static SandboxCostEstimate EstimateMonthly(
        decimal monthlyComputeRateUsd,
        decimal awakeFraction,
        int diskGb,
        decimal snapshotGb = 0m,
        decimal tokenUsd = 0m)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(monthlyComputeRateUsd);
        if (awakeFraction is < 0m or > 1m)
            throw new ArgumentOutOfRangeException(nameof(awakeFraction), "Awake fraction must be between 0 and 1.");
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        ArgumentOutOfRangeException.ThrowIfNegative(tokenUsd);

        decimal compute = Math.Round(monthlyComputeRateUsd * awakeFraction, 4, MidpointRounding.AwayFromZero);
        decimal disk = Math.Round(diskGb * DiskUsdPerGbMonth, 4, MidpointRounding.AwayFromZero);
        decimal snapshot = Math.Round(snapshotGb * SnapshotUsdPerGbMonth, 4, MidpointRounding.AwayFromZero);
        return new SandboxCostEstimate(compute, disk, snapshot, tokenUsd);
    }
}

/// <summary>
/// Current billing-period spend, active projected reservations, and committed monthly disk/snapshot floor (§10.10).
/// </summary>
public sealed record SandboxBudgetSnapshot(
    DateTimeOffset PeriodStartUtc,
    DateTimeOffset PeriodEndUtc,
    SandboxBudgetPolicy Policy,
    decimal AccruedComputeUsd,
    decimal AccruedDiskUsd,
    decimal AccruedSnapshotUsd,
    decimal AccruedTokenUsd,
    decimal ActiveReservedUsd,
    decimal CommittedMonthlyFloorUsd,
    DateTimeOffset CapturedAtUtc)
{
    public decimal TotalAccruedUsd => AccruedComputeUsd + AccruedDiskUsd + AccruedSnapshotUsd + AccruedTokenUsd;
    public decimal ProjectedUsd => TotalAccruedUsd + ActiveReservedUsd;
    public decimal RemainingDispatchBudgetUsd => Math.Max(0m, Policy.DispatchCapUsd - ProjectedUsd);

    public SandboxBudgetState State =>
        ProjectedUsd >= Policy.DispatchCapUsd ? SandboxBudgetState.DispatchCapReached
        : ProjectedUsd >= Policy.SoftCapUsd ? SandboxBudgetState.SoftCapReached
        : SandboxBudgetState.Nominal;

    public bool CanAcceptNewReservation(decimal requestedUsd) =>
        requestedUsd >= 0m && ProjectedUsd + requestedUsd <= Policy.DispatchCapUsd;
}

/// <summary>
/// Request to reserve projected budget before starting new turns or sandbox placements (§10.10).
/// </summary>
public sealed record BudgetReservationRequest(
    ProjectId ProjectId,
    ThreadId? ThreadId,
    SandboxId? SandboxId,
    decimal ReservedUsd,
    TimeSpan Ttl,
    AuthorityTerm AuthorityTerm,
    string Purpose)
{
    public NoeResult<BudgetReservationRequest> Validate()
    {
        if (string.IsNullOrEmpty(ProjectId.Value))
            return NoeResult<BudgetReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "ProjectId is required.");
        if (ReservedUsd < 0m)
            return NoeResult<BudgetReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "ReservedUsd cannot be negative.");
        if (Ttl <= TimeSpan.Zero)
            return NoeResult<BudgetReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "Budget reservation Ttl must be positive.");
        if (string.IsNullOrWhiteSpace(Purpose))
            return NoeResult<BudgetReservationRequest>.Failure(NoeErrorCode.ValidationFailed, "Purpose is required.");

        return NoeResult<BudgetReservationRequest>.Success(this);
    }
}

/// <summary>
/// Committed projected-cost reservation protecting in-flight work up to its reserved bound (§10.10).
/// </summary>
public sealed record BudgetReservation(
    LeaseId ReservationId,
    ProjectId ProjectId,
    ThreadId? ThreadId,
    SandboxId? SandboxId,
    decimal ReservedUsd,
    AuthorityTerm AuthorityTerm,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset ExpiresAtUtc,
    string Purpose)
{
    public bool IsExpired(DateTimeOffset nowUtc) => nowUtc >= ExpiresAtUtc;
}
