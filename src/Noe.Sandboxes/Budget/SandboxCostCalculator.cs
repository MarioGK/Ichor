using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Budget;

/// <summary>
/// Exact <see cref="decimal"/> cost estimation and pro-rating calculator for Agent 37 sandboxes,
/// disks, and stored snapshots (§10.2, §10.10).
/// All storage calculations use <see cref="SandboxDefaults.DiskUsdPerGbMonth"/> and
/// <see cref="SandboxDefaults.SnapshotUsdPerGbMonth"/> ($0.08/GB-mo) with zero binary float arithmetic.
/// </summary>
public static class SandboxCostCalculator
{
    /// <summary>
    /// Precision used for pro-rated micro-accruals (6 decimal places, matching <see cref="SandboxCostEstimate"/>).
    /// </summary>
    public const int AccrualDecimalPlaces = 6;

    /// <summary>
    /// Precision used for full-month cost estimates (4 decimal places, preserving exact cent figures).
    /// </summary>
    public const int MonthlyDecimalPlaces = 4;

    private const decimal BytesPerGigabyte = 1_000_000_000m;
    private const decimal BaseUsdPerVCpuMonth = 0.80m;
    private const decimal BaseUsdPerRamGbMonth = 0.70m;
    private const decimal DefaultComputeMultiplier = 1m;
    private const decimal VmBaseComputeMultiplier = 2.5m;
    private const decimal PerformanceBaseComputeMultiplier = 4m;

    /// <summary>
    /// Resolves the monthly compute-only USD rate for a pool profile (§10.2).
    /// Matches Agent 37's verified linear base formula:
    /// <c>($0.80 * vCPU + $0.70 * RAM GB) * runtimeMultiplier</c>
    /// where <c>default = 1x</c>, <c>vm = 2.5x</c>, and <c>performance = 4x</c>.
    /// </summary>
    public static decimal ResolveMonthlyComputeRateUsd(SandboxPoolConfig pool)
    {
        ArgumentNullException.ThrowIfNull(pool);
        var shape = pool.Shape ?? throw new ArgumentException("SandboxPoolConfig.Shape is required.", nameof(pool));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(shape.VCpus);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(shape.MemoryGb);

        if (pool.EstimatedComputeUsdPerMonth is { } configured)
        {
            ArgumentOutOfRangeException.ThrowIfNegative(configured);
            return configured;
        }

        decimal baseCompute = (BaseUsdPerVCpuMonth * shape.VCpus) + (BaseUsdPerRamGbMonth * shape.MemoryGb);

        decimal multiplier = pool.RuntimeType switch
        {
            SandboxPoolType.Default => DefaultComputeMultiplier,
            SandboxPoolType.Vm => VmBaseComputeMultiplier,
            SandboxPoolType.Performance => PerformanceBaseComputeMultiplier,
            _ => DefaultComputeMultiplier
        };

        return Math.Round(baseCompute * multiplier, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
    }

    /// <summary>
    /// Computes full-month disk storage cost at the policy rate (default $0.08/GB-mo).
    /// </summary>
    public static decimal ComputeMonthlyDiskUsd(int diskGb, SandboxBudgetPolicy? policy = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        decimal rate = policy?.DiskUsdPerGbMonth ?? SandboxDefaults.DiskUsdPerGbMonth;
        return Math.Round(diskGb * rate, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
    }

    /// <summary>
    /// Computes full-month snapshot storage cost at the policy rate (default $0.08/GB-mo).
    /// </summary>
    public static decimal ComputeMonthlySnapshotUsd(decimal snapshotGb, SandboxBudgetPolicy? policy = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        decimal rate = policy?.SnapshotUsdPerGbMonth ?? SandboxDefaults.SnapshotUsdPerGbMonth;
        return Math.Round(snapshotGb * rate, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
    }

    /// <summary>
    /// Computes pro-rated compute cost for an elapsed awake duration within a UTC calendar month.
    /// </summary>
    public static decimal ComputeProratedComputeUsd(
        decimal monthlyComputeRateUsd,
        TimeSpan elapsedAwakeDuration,
        BillingPeriod period)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(monthlyComputeRateUsd);
        decimal fraction = period.FractionOfMonth(elapsedAwakeDuration);
        return Math.Round(monthlyComputeRateUsd * fraction, AccrualDecimalPlaces, MidpointRounding.AwayFromZero);
    }

    /// <summary>
    /// Computes pro-rated attached disk cost for an elapsed duration within a UTC calendar month
    /// using <see cref="SandboxBudgetPolicy.DiskUsdPerGbMonth"/> (default $0.08/GB-mo).
    /// </summary>
    public static decimal ComputeProratedDiskUsd(
        int diskGb,
        TimeSpan elapsedDuration,
        BillingPeriod period,
        SandboxBudgetPolicy? policy = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        decimal rate = policy?.DiskUsdPerGbMonth ?? SandboxDefaults.DiskUsdPerGbMonth;
        decimal fraction = period.FractionOfMonth(elapsedDuration);
        return Math.Round(diskGb * rate * fraction, AccrualDecimalPlaces, MidpointRounding.AwayFromZero);
    }

    /// <summary>
    /// Computes pro-rated stored snapshot cost for an elapsed duration within a UTC calendar month
    /// using <see cref="SandboxBudgetPolicy.SnapshotUsdPerGbMonth"/> (default $0.08/GB-mo).
    /// </summary>
    public static decimal ComputeProratedSnapshotUsd(
        decimal snapshotGb,
        TimeSpan elapsedDuration,
        BillingPeriod period,
        SandboxBudgetPolicy? policy = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        decimal rate = policy?.SnapshotUsdPerGbMonth ?? SandboxDefaults.SnapshotUsdPerGbMonth;
        decimal fraction = period.FractionOfMonth(elapsedDuration);
        return Math.Round(snapshotGb * rate * fraction, AccrualDecimalPlaces, MidpointRounding.AwayFromZero);
    }

    /// <summary>
    /// Computes pro-rated stored snapshot cost from raw byte count using decimal SI gigabytes (1e9 bytes/GB).
    /// </summary>
    public static decimal ComputeProratedSnapshotUsdFromBytes(
        long storedBytes,
        TimeSpan elapsedDuration,
        BillingPeriod period,
        SandboxBudgetPolicy? policy = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(storedBytes);
        decimal snapshotGb = storedBytes / BytesPerGigabyte;
        return ComputeProratedSnapshotUsd(snapshotGb, elapsedDuration, period, policy);
    }

    /// <summary>
    /// Estimates full-month sandbox cost: compute (scaled by <paramref name="awakeFraction"/>),
    /// attached disk (<c>diskGb * $0.08</c>), stored snapshots (<c>snapshotGb * $0.08</c>), and tokens.
    /// </summary>
    public static SandboxCostEstimate EstimateMonthlyCost(
        SandboxPoolConfig pool,
        decimal awakeFraction = 1m,
        decimal snapshotGb = 0m,
        decimal tokenUsd = 0m,
        SandboxBudgetPolicy? policy = null)
    {
        ArgumentNullException.ThrowIfNull(pool);
        var validation = pool.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(pool));

        decimal monthlyCompute = ResolveMonthlyComputeRateUsd(pool);
        return EstimateMonthlyCost(monthlyCompute, awakeFraction, pool.DiskGb, snapshotGb, tokenUsd, policy);
    }

    /// <summary>
    /// Estimates full-month sandbox cost from explicit compute rate, awake fraction, disk GB, snapshot GB, and tokens.
    /// </summary>
    public static SandboxCostEstimate EstimateMonthlyCost(
        decimal monthlyComputeRateUsd,
        decimal awakeFraction,
        int diskGb,
        decimal snapshotGb = 0m,
        decimal tokenUsd = 0m,
        SandboxBudgetPolicy? policy = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(monthlyComputeRateUsd);
        if (awakeFraction is < 0m or > 1m)
            throw new ArgumentOutOfRangeException(nameof(awakeFraction), "Awake fraction must be between 0 and 1.");
        ArgumentOutOfRangeException.ThrowIfNegative(diskGb);
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        ArgumentOutOfRangeException.ThrowIfNegative(tokenUsd);

        decimal diskRate = policy?.DiskUsdPerGbMonth ?? SandboxDefaults.DiskUsdPerGbMonth;
        decimal snapshotRate = policy?.SnapshotUsdPerGbMonth ?? SandboxDefaults.SnapshotUsdPerGbMonth;

        decimal compute = Math.Round(monthlyComputeRateUsd * awakeFraction, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        decimal disk = Math.Round(diskGb * diskRate, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        decimal snapshot = Math.Round(snapshotGb * snapshotRate, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);
        decimal tokens = Math.Round(tokenUsd, MonthlyDecimalPlaces, MidpointRounding.AwayFromZero);

        return new SandboxCostEstimate(compute, disk, snapshot, tokens);
    }

    /// <summary>
    /// Estimates projected placement cost for <paramref name="expectedAwakeDuration"/> pro-rated over
    /// the given UTC calendar <paramref name="period"/>.
    /// </summary>
    public static SandboxCostEstimate EstimatePlacementCost(
        SandboxPoolConfig pool,
        TimeSpan expectedAwakeDuration,
        decimal snapshotGb,
        decimal estimatedTokenUsd,
        BillingPeriod period,
        SandboxBudgetPolicy? policy = null)
    {
        ArgumentNullException.ThrowIfNull(pool);
        var validation = pool.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(pool));
        if (expectedAwakeDuration < TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(expectedAwakeDuration), "Expected awake duration cannot be negative.");
        ArgumentOutOfRangeException.ThrowIfNegative(snapshotGb);
        ArgumentOutOfRangeException.ThrowIfNegative(estimatedTokenUsd);

        decimal monthlyComputeRate = ResolveMonthlyComputeRateUsd(pool);
        decimal compute = ComputeProratedComputeUsd(monthlyComputeRate, expectedAwakeDuration, period);
        decimal disk = ComputeProratedDiskUsd(pool.DiskGb, expectedAwakeDuration, period, policy);
        decimal snapshot = ComputeProratedSnapshotUsd(snapshotGb, expectedAwakeDuration, period, policy);
        decimal tokens = Math.Round(estimatedTokenUsd, AccrualDecimalPlaces, MidpointRounding.AwayFromZero);

        return new SandboxCostEstimate(compute, disk, snapshot, tokens);
    }
}
