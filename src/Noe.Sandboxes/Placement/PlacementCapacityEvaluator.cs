using Noe.Contracts.Sandboxes;

namespace Noe.Sandboxes.Placement;

internal readonly record struct CapacityFit(
    int MaxTurnSlots,
    int RemainingTurnSlots,
    double ProjectedMemoryPercent,
    double ProjectedFreeDiskGiB);

/// <summary>
/// Overflow-safe capacity evaluator enforcing turn-slot, RAM headroom, and disk headroom guards (§10.9, R-REVPN H3, M15).
/// </summary>
internal static class PlacementCapacityEvaluator
{
    public static bool TryEvaluateCapacity(
        ReservationRequest request,
        SandboxPlacementOptions options,
        SandboxHostMetrics metrics,
        SandboxShape shape,
        int diskGb,
        int? maxTurnSlotsOverride,
        IReadOnlyList<StoredPlacementReservation> activeReservations,
        out CapacityFit fit)
    {
        fit = default;

        int effectiveVCpus = metrics.VCpus > 0 ? metrics.VCpus : shape.VCpus;
        if (effectiveVCpus <= 0 || shape.MemoryGb <= 0)
            return false;

        long computedMaxTurns;
        try
        {
            computedMaxTurns = maxTurnSlotsOverride ?? checked((long)effectiveVCpus * options.MaxTurnsPerVCpu);
        }
        catch (OverflowException)
        {
            return false;
        }

        if (computedMaxTurns <= 0 || computedMaxTurns > int.MaxValue)
            return false;

        double totalRamMb = shape.MemoryGb * 1024d;
        return TryEvaluateCapacityCore(
            requestTurnSlots: request.TurnSlots,
            requestEstimatedRamMb: request.EstimatedRamMb,
            requestEstimatedDiskGrowthGiB: request.EstimatedDiskGrowthGiB,
            maxTurnSlots: (int)computedMaxTurns,
            activeTurnSlots: metrics.ActiveTurnSlots,
            hostReportedReservedTurnSlots: metrics.ReservedTurnSlots,
            totalRamMb: totalRamMb,
            memoryUtilizationPercent: metrics.MemoryUtilizationPercent,
            maxMemoryUtilizationPercent: options.MaxMemoryUtilizationPercent,
            diskGb: diskGb,
            freeDiskGiB: metrics.FreeDiskGiB,
            minFreeDiskGiB: options.MinFreeDiskGiB,
            maxDiskUtilizationPercent: options.MaxDiskUtilizationPercent,
            storedActiveReservations: activeReservations,
            rawActiveReservations: null,
            out fit);
    }

    public static bool TryEvaluateCapacityCore(
        int requestTurnSlots,
        long requestEstimatedRamMb,
        double requestEstimatedDiskGrowthGiB,
        int maxTurnSlots,
        int activeTurnSlots,
        int hostReportedReservedTurnSlots,
        double totalRamMb,
        double memoryUtilizationPercent,
        double maxMemoryUtilizationPercent,
        int diskGb,
        double freeDiskGiB,
        double minFreeDiskGiB,
        double maxDiskUtilizationPercent,
        IReadOnlyList<SandboxReservation> activeReservations,
        out CapacityFit fit) =>
        TryEvaluateCapacityCore(
            requestTurnSlots,
            requestEstimatedRamMb,
            requestEstimatedDiskGrowthGiB,
            maxTurnSlots,
            activeTurnSlots,
            hostReportedReservedTurnSlots,
            totalRamMb,
            memoryUtilizationPercent,
            maxMemoryUtilizationPercent,
            diskGb,
            freeDiskGiB,
            minFreeDiskGiB,
            maxDiskUtilizationPercent,
            storedActiveReservations: null,
            rawActiveReservations: activeReservations,
            out fit);

    public static bool CanNewSandboxInPoolFit(
        ReservationRequest request,
        SandboxPlacementOptions options,
        SandboxPoolConfig pool)
    {
        if (request.TurnSlots <= 0 ||
            request.EstimatedRamMb < 0 ||
            request.EstimatedDiskGrowthGiB < 0d ||
            !double.IsFinite(request.EstimatedDiskGrowthGiB))
        {
            return false;
        }

        long maxTurnSlots;
        try
        {
            maxTurnSlots = checked((long)pool.Shape.VCpus * options.MaxTurnsPerVCpu);
        }
        catch (OverflowException)
        {
            return false;
        }

        if (maxTurnSlots <= 0 || request.TurnSlots > maxTurnSlots)
            return false;

        double totalRamMb = pool.Shape.MemoryGb * 1024d;
        double projectedMemoryPercent = (request.EstimatedRamMb / totalRamMb) * 100d;
        if (totalRamMb <= 0d || !double.IsFinite(projectedMemoryPercent) || projectedMemoryPercent >= options.MaxMemoryUtilizationPercent)
            return false;

        double projectedFreeDiskGiB = pool.DiskGb - request.EstimatedDiskGrowthGiB;
        if (!double.IsFinite(projectedFreeDiskGiB) || projectedFreeDiskGiB < options.MinFreeDiskGiB)
            return false;

        double projectedDiskUsedPercent = (request.EstimatedDiskGrowthGiB / pool.DiskGb) * 100d;
        return double.IsFinite(projectedDiskUsedPercent) && projectedDiskUsedPercent <= options.MaxDiskUtilizationPercent;
    }

    private static bool TryEvaluateCapacityCore(
        int requestTurnSlots,
        long requestEstimatedRamMb,
        double requestEstimatedDiskGrowthGiB,
        int maxTurnSlots,
        int activeTurnSlots,
        int hostReportedReservedTurnSlots,
        double totalRamMb,
        double memoryUtilizationPercent,
        double maxMemoryUtilizationPercent,
        int diskGb,
        double freeDiskGiB,
        double minFreeDiskGiB,
        double maxDiskUtilizationPercent,
        IReadOnlyList<StoredPlacementReservation>? storedActiveReservations,
        IReadOnlyList<SandboxReservation>? rawActiveReservations,
        out CapacityFit fit)
    {
        fit = default;

        if (requestTurnSlots <= 0 ||
            requestEstimatedRamMb < 0 ||
            requestEstimatedDiskGrowthGiB < 0d ||
            !double.IsFinite(requestEstimatedDiskGrowthGiB) ||
            maxTurnSlots <= 0 ||
            activeTurnSlots < 0 ||
            hostReportedReservedTurnSlots < 0 ||
            !double.IsFinite(totalRamMb) ||
            totalRamMb <= 0d ||
            !double.IsFinite(memoryUtilizationPercent) ||
            !double.IsFinite(freeDiskGiB))
        {
            return false;
        }

        long storeReservedTurns = 0;
        Int128 storeReservedRamMb = 0;
        double storeReservedDiskGiB = 0d;

        try
        {
            if (storedActiveReservations is not null)
            {
                for (int i = 0; i < storedActiveReservations.Count; i++)
                {
                    if (!AccumulateReservation(storedActiveReservations[i].Reservation, ref storeReservedTurns, ref storeReservedRamMb, ref storeReservedDiskGiB))
                        return false;
                }
            }
            else if (rawActiveReservations is not null)
            {
                for (int i = 0; i < rawActiveReservations.Count; i++)
                {
                    if (!AccumulateReservation(rawActiveReservations[i], ref storeReservedTurns, ref storeReservedRamMb, ref storeReservedDiskGiB))
                        return false;
                }
            }

            long effectiveReservedTurns = Math.Max((long)hostReportedReservedTurnSlots, storeReservedTurns);
            long projectedTurns = checked((long)activeTurnSlots + effectiveReservedTurns + requestTurnSlots);
            if (projectedTurns > maxTurnSlots)
                return false;

            Int128 totalReservedRamMb = checked(storeReservedRamMb + requestEstimatedRamMb);
            double reservedRamPct = ((double)totalReservedRamMb / totalRamMb) * 100d;
            double projectedMemoryPercent = memoryUtilizationPercent + reservedRamPct;
            if (!double.IsFinite(projectedMemoryPercent) || projectedMemoryPercent >= maxMemoryUtilizationPercent)
                return false;

            double projectedFreeDiskGiB = freeDiskGiB - storeReservedDiskGiB - requestEstimatedDiskGrowthGiB;
            if (!double.IsFinite(projectedFreeDiskGiB) || projectedFreeDiskGiB < minFreeDiskGiB)
                return false;

            if (diskGb > 0)
            {
                double projectedDiskUsedPercent = ((diskGb - projectedFreeDiskGiB) / diskGb) * 100d;
                if (!double.IsFinite(projectedDiskUsedPercent) || projectedDiskUsedPercent > maxDiskUtilizationPercent)
                    return false;
            }

            fit = new CapacityFit(
                MaxTurnSlots: maxTurnSlots,
                RemainingTurnSlots: checked((int)(maxTurnSlots - projectedTurns)),
                ProjectedMemoryPercent: projectedMemoryPercent,
                ProjectedFreeDiskGiB: projectedFreeDiskGiB);
            return true;
        }
        catch (OverflowException)
        {
            return false;
        }
    }

    private static bool AccumulateReservation(
        SandboxReservation active,
        ref long storeReservedTurns,
        ref Int128 storeReservedRamMb,
        ref double storeReservedDiskGiB)
    {
        if (active.TurnSlots < 0 ||
            active.EstimatedRamMb < 0 ||
            active.EstimatedDiskGrowthGiB < 0d ||
            !double.IsFinite(active.EstimatedDiskGrowthGiB))
        {
            return false;
        }

        storeReservedTurns = checked(storeReservedTurns + active.TurnSlots);
        storeReservedRamMb = checked(storeReservedRamMb + active.EstimatedRamMb);
        storeReservedDiskGiB += active.EstimatedDiskGrowthGiB;
        return double.IsFinite(storeReservedDiskGiB);
    }
}
