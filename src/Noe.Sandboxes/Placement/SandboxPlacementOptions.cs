using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Configuration for sandbox placement scoring, admission headroom guards, pool profiles, and pre-wake queueing (§10.9, §24.1, S03).
/// </summary>
public sealed class SandboxPlacementOptions
{
    public const string DefaultLifecycleQueueName = "sandbox_lifecycle";

    /// <summary>
    /// Configured sandbox pool profiles separating pool name from runtime type, shape, disk, and trust groups (§24.1).
    /// </summary>
    public IReadOnlyList<SandboxPoolConfig> Pools { get; set; } = CreateDefaultPools();

    /// <summary>
    /// Maximum concurrent turn slots per vCPU (default 2, §10.9).
    /// </summary>
    public int MaxTurnsPerVCpu { get; set; } = SandboxDefaults.MaxTurnsPerVCpu;

    /// <summary>
    /// Exclusive upper bound on projected host RAM utilization percent including active reservations (default 80%, §10.9).
    /// </summary>
    public double MaxMemoryUtilizationPercent { get; set; } = SandboxDefaults.MaxMemoryUtilizationPercent;

    /// <summary>
    /// Minimum projected free disk in GiB including active reservations (default 4 GiB, §10.9).
    /// </summary>
    public double MinFreeDiskGiB { get; set; } = SandboxDefaults.MinFreeDiskGiB;

    /// <summary>
    /// Inclusive upper bound on projected disk utilization percent including active reservations (default 85%).
    /// </summary>
    public double MaxDiskUtilizationPercent { get; set; } = 85.0;

    /// <summary>
    /// Optional minimum interval between scale-up decisions for the same pool (§10.9).
    /// </summary>
    public TimeSpan ScaleUpCooldown { get; set; } = TimeSpan.Zero;

    /// <summary>
    /// Queue name used for explicit sandbox lifecycle wake items (§5.7).
    /// </summary>
    public QueueName LifecycleQueueName { get; set; } = new(DefaultLifecycleQueueName);

    /// <summary>
    /// Queue lane used for pre-wake lifecycle commands.
    /// </summary>
    public QueueLane PreWakeQueueLane { get; set; } = QueueLane.Control;

    /// <summary>
    /// Priority assigned to pre-wake lifecycle queue items.
    /// </summary>
    public int PreWakePriority { get; set; } = 10;

    /// <summary>
    /// Independent bounded timeout used to release a reserved budget lease if placement commit fails or is cancelled (RMERGE-M9).
    /// </summary>
    public TimeSpan BudgetRollbackTimeout { get; set; } = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Default canonical pools matching §24.1 (<c>default</c> 4x16 40 GB, <c>public</c> 4x16 40 GB, <c>vm</c> 4x32 80 GB &lt;= 100 GB).
    /// </summary>
    public static IReadOnlyList<SandboxPoolConfig> CreateDefaultPools() =>
    [
        new SandboxPoolConfig(
            Name: "default",
            RuntimeType: SandboxPoolType.Default,
            Region: "us",
            Shape: SandboxShape.Small4x16,
            DiskGb: SandboxDefaults.DefaultDiskGb,
            TrustGroups: [TrustGroup.Private, TrustGroup.Sensitive],
            SupportsUnixUidIsolation: false,
            EstimatedComputeUsdPerMonth: SandboxDefaults.DefaultPoolComputeUsdPerMonth),
        new SandboxPoolConfig(
            Name: "public",
            RuntimeType: SandboxPoolType.Default,
            Region: "us",
            Shape: SandboxShape.Small4x16,
            DiskGb: SandboxDefaults.DefaultDiskGb,
            TrustGroups: [TrustGroup.Public],
            SupportsUnixUidIsolation: false,
            EstimatedComputeUsdPerMonth: SandboxDefaults.DefaultPoolComputeUsdPerMonth),
        new SandboxPoolConfig(
            Name: "vm",
            RuntimeType: SandboxPoolType.Vm,
            Region: "eu",
            Shape: SandboxShape.Medium4x32,
            DiskGb: 80,
            TrustGroups: [TrustGroup.Private, TrustGroup.Sensitive],
            SupportsUnixUidIsolation: false,
            EstimatedComputeUsdPerMonth: null)
    ];

    public NoeResult<SandboxPlacementOptions> Validate()
    {
        if (Pools is null || Pools.Count == 0)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "At least one sandbox pool must be configured.");

        var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var pool in Pools)
        {
            if (pool is null)
                return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "Pool configuration entries cannot be null.");

            var validation = pool.Validate();
            if (!validation.IsSuccess)
                return NoeResult<SandboxPlacementOptions>.Failure(validation.Error);

            if (!seenNames.Add(pool.Name))
            {
                return NoeResult<SandboxPlacementOptions>.Failure(
                    NoeErrorCode.ValidationFailed,
                    $"Duplicate sandbox pool name '{pool.Name}'.");
            }
        }

        if (MaxTurnsPerVCpu <= 0)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "MaxTurnsPerVCpu must be positive.");

        if (MaxMemoryUtilizationPercent is <= 0d or > 100d)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "MaxMemoryUtilizationPercent must be in (0, 100].");

        if (MinFreeDiskGiB < 0d)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "MinFreeDiskGiB cannot be negative.");

        if (MaxDiskUtilizationPercent is <= 0d or > 100d)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "MaxDiskUtilizationPercent must be in (0, 100].");

        if (ScaleUpCooldown < TimeSpan.Zero)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "ScaleUpCooldown cannot be negative.");

        if (string.IsNullOrWhiteSpace(LifecycleQueueName.Value))
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "LifecycleQueueName is required.");

        if (BudgetRollbackTimeout <= TimeSpan.Zero)
            return NoeResult<SandboxPlacementOptions>.Failure(NoeErrorCode.ValidationFailed, "BudgetRollbackTimeout must be positive.");

        return NoeResult<SandboxPlacementOptions>.Success(this);
    }
}
