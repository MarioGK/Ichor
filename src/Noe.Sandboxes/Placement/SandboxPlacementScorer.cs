using Noe.Contracts.Sandboxes;
using Noe.Policy.Engine;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

internal sealed record ScoredPlacementPlan(
    bool IsPlaced,
    PlacementCandidateKind? CandidateKind,
    SandboxId? SandboxId,
    PeerId? HostPeerId,
    string? PoolName,
    SandboxPoolType RuntimeType,
    OwnerEpoch OwnerEpoch,
    bool RequiresWake,
    bool RequiresProvisioning,
    SandboxPoolConfig? SelectedPool,
    string Reason,
    NoeErrorCode? DenialCode = null,
    JournalGeneration? ExpectedSandboxGeneration = null);

/// <summary>
/// Deterministic placement scorer implementing §10.9 priority classes, §7.6 trust-group enforcement via
/// <see cref="TrustGroupPlacementRule"/>, admission headroom guards, and best-fit bin-packing (S03).
/// </summary>
internal static class SandboxPlacementScorer
{
    public static ScoredPlacementPlan SelectCandidate(
        ReservationRequest request,
        SandboxPlacementOptions options,
        IReadOnlyList<ByoHostCandidate> byoHosts,
        IReadOnlyList<SandboxPlacementCandidate> sandboxes,
        IReadOnlyList<StoredPlacementReservation> activeReservations,
        IReadOnlyDictionary<string, DateTimeOffset> poolLastScaleUpUtc,
        DateTimeOffset nowUtc)
    {
        var poolsByName = options.Pools.ToDictionary(static p => p.Name, StringComparer.OrdinalIgnoreCase);
        var requiredRuntime = ResolveRequiredRuntime(request, poolsByName);

        var reservationsBySandbox = new Dictionary<SandboxId, List<StoredPlacementReservation>>();
        var reservationsByHost = new Dictionary<PeerId, List<StoredPlacementReservation>>();
        foreach (var active in activeReservations)
        {
            if (active.Reservation.SandboxId is { } sbxId)
            {
                if (!reservationsBySandbox.TryGetValue(sbxId, out var list))
                {
                    list = [];
                    reservationsBySandbox[sbxId] = list;
                }

                list.Add(active);
            }
            else if (active.Reservation.HostPeerId is { } peerId)
            {
                if (!reservationsByHost.TryGetValue(peerId, out var list))
                {
                    list = [];
                    reservationsByHost[peerId] = list;
                }

                list.Add(active);
            }
        }

        // Tier 1: Awake BYO host (§10.9)
        var bestByo = SelectBestByoHost(request, options, byoHosts, reservationsByHost);
        if (bestByo is not null)
        {
            return new ScoredPlacementPlan(
                IsPlaced: true,
                CandidateKind: PlacementCandidateKind.AwakeByoHost,
                SandboxId: null,
                HostPeerId: bestByo.Candidate.HostPeerId,
                PoolName: null,
                RuntimeType: requiredRuntime,
                OwnerEpoch: bestByo.Candidate.OwnerEpoch,
                RequiresWake: false,
                RequiresProvisioning: false,
                SelectedPool: null,
                Reason: bestByo.HasWarmAffinity
                    ? $"Placed on awake BYO host '{bestByo.Candidate.Name}' with warm affinity."
                    : $"Placed on awake BYO host '{bestByo.Candidate.Name}' (best-fit remaining slots={bestByo.RemainingTurnSlots}).");
        }

        // Partition eligible sandboxes into Tier 2 (awake + affinity), Tier 3 (awake + room), and Tier 4 (sleeping)
        var awakeAffinity = new List<ScoredSandbox>();
        var awakeRoom = new List<ScoredSandbox>();
        var sleeping = new List<ScoredSandbox>();

        foreach (var candidate in sandboxes)
        {
            if (!IsSandboxStateEligible(candidate, out bool isSleeping))
                continue;

            if (!IsSandboxRuntimeCompatible(request, requiredRuntime, candidate))
                continue;

            poolsByName.TryGetValue(candidate.Sandbox.PoolName, out var poolConfig);
            reservationsBySandbox.TryGetValue(candidate.Sandbox.SandboxId, out var activeForSandbox);
            IReadOnlyList<StoredPlacementReservation> sandboxReservations = activeForSandbox is not null
                ? activeForSandbox
                : [];

            if (!IsTrustGroupAllowedForSandbox(request, candidate, poolConfig, sandboxReservations))
                continue;

            if (!TryEvaluateCapacity(
                    request,
                    options,
                    candidate.Metrics,
                    candidate.Sandbox.Shape,
                    candidate.Sandbox.DiskGb,
                    candidate.MaxTurnSlotsOverride,
                    sandboxReservations,
                    out var fit))
            {
                continue;
            }

            bool hasWarmAffinity = HasWarmAffinity(
                request,
                candidate.WarmProjectIds,
                candidate.WarmRepositoryIds,
                candidate.HostedProjects,
                sandboxReservations);

            bool isPreferredSandbox = request.PreferredSandboxId == candidate.Sandbox.SandboxId;
            bool isPreferredPool = string.Equals(
                candidate.Sandbox.PoolName,
                request.PreferredPoolName,
                StringComparison.OrdinalIgnoreCase);

            var scored = new ScoredSandbox(
                candidate,
                hasWarmAffinity,
                isPreferredSandbox,
                isPreferredPool,
                fit.RemainingTurnSlots,
                fit.ProjectedMemoryPercent,
                fit.ProjectedFreeDiskGiB);

            if (isSleeping)
                sleeping.Add(scored);
            else if (hasWarmAffinity)
                awakeAffinity.Add(scored);
            else
                awakeRoom.Add(scored);
        }

        // Tier 2: Awake sandbox with warm repo/project affinity
        if (awakeAffinity.Count > 0)
        {
            awakeAffinity.Sort(CompareAwakeSandboxes);
            var winner = awakeAffinity[0];
            return new ScoredPlacementPlan(
                IsPlaced: true,
                CandidateKind: PlacementCandidateKind.AwakeSandboxWithRepoAffinity,
                SandboxId: winner.Candidate.Sandbox.SandboxId,
                HostPeerId: winner.Candidate.Sandbox.MeshPeerId,
                PoolName: winner.Candidate.Sandbox.PoolName,
                RuntimeType: winner.Candidate.Sandbox.RuntimeType,
                OwnerEpoch: winner.Candidate.Sandbox.OwnerEpoch,
                RequiresWake: false,
                RequiresProvisioning: false,
                SelectedPool: ResolvePoolForSandbox(winner.Candidate.Sandbox, poolsByName),
                Reason: $"Placed on awake sandbox '{winner.Candidate.Sandbox.SandboxId.Value}' with warm project/repo affinity (remaining slots={winner.RemainingTurnSlots}).",
                ExpectedSandboxGeneration: winner.Candidate.Sandbox.Generation);
        }

        // Tier 3: Awake sandbox with room (best-fit bin-packing)
        if (awakeRoom.Count > 0)
        {
            awakeRoom.Sort(CompareAwakeSandboxes);
            var winner = awakeRoom[0];
            return new ScoredPlacementPlan(
                IsPlaced: true,
                CandidateKind: PlacementCandidateKind.AwakeSandboxWithRoom,
                SandboxId: winner.Candidate.Sandbox.SandboxId,
                HostPeerId: winner.Candidate.Sandbox.MeshPeerId,
                PoolName: winner.Candidate.Sandbox.PoolName,
                RuntimeType: winner.Candidate.Sandbox.RuntimeType,
                OwnerEpoch: winner.Candidate.Sandbox.OwnerEpoch,
                RequiresWake: false,
                RequiresProvisioning: false,
                SelectedPool: ResolvePoolForSandbox(winner.Candidate.Sandbox, poolsByName),
                Reason: $"Placed on awake sandbox '{winner.Candidate.Sandbox.SandboxId.Value}' via best-fit bin-packing (remaining slots={winner.RemainingTurnSlots}).",
                ExpectedSandboxGeneration: winner.Candidate.Sandbox.Generation);
        }

        // Tier 4: Sleeping sandbox (preferring warm affinity, explicitly RequiresWake = true, never auto-waking)
        if (sleeping.Count > 0)
        {
            sleeping.Sort(CompareSleepingSandboxes);
            var winner = sleeping[0];
            return new ScoredPlacementPlan(
                IsPlaced: true,
                CandidateKind: PlacementCandidateKind.SleepingSandbox,
                SandboxId: winner.Candidate.Sandbox.SandboxId,
                HostPeerId: winner.Candidate.Sandbox.MeshPeerId,
                PoolName: winner.Candidate.Sandbox.PoolName,
                RuntimeType: winner.Candidate.Sandbox.RuntimeType,
                OwnerEpoch: winner.Candidate.Sandbox.OwnerEpoch,
                RequiresWake: true,
                RequiresProvisioning: false,
                SelectedPool: ResolvePoolForSandbox(winner.Candidate.Sandbox, poolsByName),
                Reason: winner.HasWarmAffinity
                    ? $"Selected sleeping sandbox '{winner.Candidate.Sandbox.SandboxId.Value}' with warm affinity; explicit wake required."
                    : $"Selected sleeping sandbox '{winner.Candidate.Sandbox.SandboxId.Value}'; explicit wake required.",
                ExpectedSandboxGeneration: winner.Candidate.Sandbox.Generation);
        }

        // Tier 5: Scale up a new sandbox in a matching pool
        var targetPool = SelectScaleUpPool(request, options, requiredRuntime, out var poolDenialCode, out var poolDenialReason);
        if (targetPool is null)
        {
            return new ScoredPlacementPlan(
                IsPlaced: false,
                CandidateKind: null,
                SandboxId: null,
                HostPeerId: null,
                PoolName: null,
                RuntimeType: requiredRuntime,
                OwnerEpoch: default,
                RequiresWake: false,
                RequiresProvisioning: false,
                SelectedPool: null,
                Reason: poolDenialReason,
                DenialCode: poolDenialCode);
        }

        if (options.ScaleUpCooldown > TimeSpan.Zero &&
            poolLastScaleUpUtc.TryGetValue(targetPool.Name, out var lastScaleUp) &&
            nowUtc - lastScaleUp < options.ScaleUpCooldown)
        {
            return new ScoredPlacementPlan(
                IsPlaced: false,
                CandidateKind: null,
                SandboxId: null,
                HostPeerId: null,
                PoolName: targetPool.Name,
                RuntimeType: targetPool.RuntimeType,
                OwnerEpoch: default,
                RequiresWake: false,
                RequiresProvisioning: false,
                SelectedPool: targetPool,
                Reason: $"Scale-up cooldown active for pool '{targetPool.Name}'.",
                DenialCode: NoeErrorCode.RateLimited);
        }

        return new ScoredPlacementPlan(
            IsPlaced: true,
            CandidateKind: PlacementCandidateKind.NewSandbox,
            SandboxId: null,
            HostPeerId: null,
            PoolName: targetPool.Name,
            RuntimeType: targetPool.RuntimeType,
            OwnerEpoch: default,
            RequiresWake: false,
            RequiresProvisioning: true,
            SelectedPool: targetPool,
            Reason: $"No eligible existing sandbox fits; provisioning new sandbox in pool '{targetPool.Name}' ({targetPool.RuntimeType}, {targetPool.Shape.DisplayLabel}, {targetPool.DiskGb} GB).");
    }

    internal static SandboxPoolConfig ResolvePoolForSandbox(
        SandboxInfo sandbox,
        IReadOnlyDictionary<string, SandboxPoolConfig> poolsByName)
    {
        if (poolsByName.TryGetValue(sandbox.PoolName, out var configured))
            return configured;

        return new SandboxPoolConfig(
            Name: sandbox.PoolName,
            RuntimeType: sandbox.RuntimeType,
            Region: sandbox.Region,
            Shape: sandbox.Shape,
            DiskGb: sandbox.DiskGb,
            TrustGroups: sandbox.TrustGroups);
    }

    internal static SandboxPoolType ResolveRequiredRuntime(
        ReservationRequest request,
        IReadOnlyDictionary<string, SandboxPoolConfig> poolsByName)
    {
        if (request.RequiresVmRuntime)
            return SandboxPoolType.Vm;

        if (poolsByName.TryGetValue(request.PreferredPoolName, out var preferredPool))
            return preferredPool.RuntimeType;

        return SandboxPoolType.Default;
    }

    internal static bool IsSandboxStateEligible(SandboxPlacementCandidate candidate, out bool isSleeping)
    {
        isSleeping = false;

        if (candidate.IsMarkedEvacuatingOrQuarantined)
            return false;

        switch (candidate.Sandbox.State)
        {
            case SandboxState.Running:
                return candidate.ReadinessStage == GuestReadinessStage.ExecutionReady;

            case SandboxState.Sleeping:
            case SandboxState.Waking:
                isSleeping = true;
                return true;

            case SandboxState.Draining:
            case SandboxState.Deleting:
            case SandboxState.Deleted:
            case SandboxState.Failed:
            case SandboxState.Stopping:
            case SandboxState.Stopped:
            case SandboxState.Starting:
            case SandboxState.Restarting:
            case SandboxState.Updating:
            case SandboxState.Provisioning:
            default:
                return false;
        }
    }

    private static bool IsSandboxRuntimeCompatible(
        ReservationRequest request,
        SandboxPoolType requiredRuntime,
        SandboxPlacementCandidate candidate)
    {
        if (request.RequiresVmRuntime)
        {
            return candidate.Sandbox.RuntimeType == SandboxPoolType.Vm &&
                   candidate.Sandbox.DiskGb <= SandboxDefaults.VmMaxDiskGb;
        }

        return candidate.Sandbox.RuntimeType == requiredRuntime;
    }

    /// <summary>
    /// Enforces §7.6 trust-group isolation strictly via <see cref="TrustGroupPlacementRule"/>
    /// against pool/sandbox trust-group membership, hosted projects, and active reservations.
    /// </summary>
    internal static bool IsTrustGroupAllowedForSandbox(
        ReservationRequest request,
        SandboxPlacementCandidate candidate,
        SandboxPoolConfig? poolConfig,
        IReadOnlyList<StoredPlacementReservation> activeReservations)
    {
        bool guestUidIsolation = candidate.SupportsUnixUidIsolation || (poolConfig?.SupportsUnixUidIsolation ?? false);
        var allowedGroups = candidate.Sandbox.TrustGroups is { Count: > 0 }
            ? candidate.Sandbox.TrustGroups
            : poolConfig?.EffectiveTrustGroups;

        return EvaluateTrustGroupConstraints(
            request,
            guestUidIsolation,
            allowedGroups,
            candidate.HostedProjects,
            activeReservations,
            $"sandbox:{candidate.Sandbox.SandboxId.Value}");
    }

    private static bool EvaluateTrustGroupConstraints(
        ReservationRequest request,
        bool guestUidIsolation,
        IReadOnlyList<TrustGroup>? allowedGroups,
        IReadOnlyList<HostedProjectOccupancy>? hostedProjects,
        IReadOnlyList<StoredPlacementReservation> activeReservations,
        string targetTag)
    {
        var incoming = new ProjectPlacementDescriptor(
            ProjectId: request.ProjectId.Value,
            IsPublicRepo: request.TrustGroup == TrustGroup.Public,
            TrustGroup: null,
            GuestSupportsUidIsolation: guestUidIsolation);

        if (allowedGroups is { Count: > 0 })
        {
            if (!allowedGroups.Contains(request.TrustGroup))
                return false;

            if (!TrustGroupRules.IsPoolTrustGroupSetValid(allowedGroups, guestUidIsolation))
                return false;

            foreach (var group in allowedGroups)
            {
                var groupDescriptor = new ProjectPlacementDescriptor(
                    ProjectId: $"{targetTag}:{group}",
                    IsPublicRepo: group == TrustGroup.Public,
                    TrustGroup: null,
                    GuestSupportsUidIsolation: guestUidIsolation);

                if (!TrustGroupPlacementRule.Evaluate(incoming, groupDescriptor, guestUidIsolation).IsAllowed)
                    return false;
            }
        }

        if (hostedProjects is { Count: > 0 })
        {
            foreach (var hosted in hostedProjects)
            {
                var hostedDescriptor = new ProjectPlacementDescriptor(
                    ProjectId: hosted.ProjectId.Value,
                    IsPublicRepo: hosted.TrustGroup == TrustGroup.Public,
                    TrustGroup: hosted.ExplicitTrustGroupName,
                    GuestSupportsUidIsolation: guestUidIsolation);

                if (!TrustGroupPlacementRule.Evaluate(incoming, hostedDescriptor, guestUidIsolation).IsAllowed)
                    return false;
            }
        }

        foreach (var active in activeReservations)
        {
            var activeDescriptor = new ProjectPlacementDescriptor(
                ProjectId: active.Reservation.ProjectId.Value,
                IsPublicRepo: active.Reservation.TrustGroup == TrustGroup.Public,
                TrustGroup: null,
                GuestSupportsUidIsolation: guestUidIsolation);

            if (!TrustGroupPlacementRule.Evaluate(incoming, activeDescriptor, guestUidIsolation).IsAllowed)
                return false;
        }

        return true;
    }

    private static ScoredByoHost? SelectBestByoHost(
        ReservationRequest request,
        SandboxPlacementOptions options,
        IReadOnlyList<ByoHostCandidate> byoHosts,
        IReadOnlyDictionary<PeerId, List<StoredPlacementReservation>> reservationsByHost)
    {
        if (byoHosts.Count == 0)
            return null;

        List<ScoredByoHost>? eligible = null;
        foreach (var host in byoHosts)
        {
            if (!host.IsAwake || host.IsDraining || host.IsQuarantined)
                continue;

            if (request.RequiresVmRuntime && !host.SupportsVmRuntime)
                continue;

            reservationsByHost.TryGetValue(host.HostPeerId, out var activeForHost);
            IReadOnlyList<StoredPlacementReservation> hostReservations = activeForHost is not null
                ? activeForHost
                : [];

            if (!EvaluateTrustGroupConstraints(
                    request,
                    host.SupportsUnixUidIsolation,
                    host.TrustGroups,
                    host.HostedProjects,
                    hostReservations,
                    $"byo:{host.HostPeerId.Value}"))
            {
                continue;
            }

            if (!TryEvaluateCapacity(
                    request,
                    options,
                    host.Metrics,
                    host.Shape,
                    host.DiskGb,
                    host.MaxTurnSlotsOverride,
                    hostReservations,
                    out var fit))
            {
                continue;
            }

            bool hasWarmAffinity = HasWarmAffinity(
                request,
                host.WarmProjectIds,
                host.WarmRepositoryIds,
                host.HostedProjects,
                hostReservations);

            eligible ??= [];
            eligible.Add(new ScoredByoHost(
                host,
                hasWarmAffinity,
                fit.RemainingTurnSlots,
                fit.ProjectedMemoryPercent,
                fit.ProjectedFreeDiskGiB));
        }

        if (eligible is null || eligible.Count == 0)
            return null;

        eligible.Sort(static (a, b) =>
        {
            int cmp = b.HasWarmAffinity.CompareTo(a.HasWarmAffinity);
            if (cmp != 0) return cmp;
            cmp = a.RemainingTurnSlots.CompareTo(b.RemainingTurnSlots);
            if (cmp != 0) return cmp;
            cmp = b.ProjectedMemoryPercent.CompareTo(a.ProjectedMemoryPercent);
            if (cmp != 0) return cmp;
            cmp = a.ProjectedFreeDiskGiB.CompareTo(b.ProjectedFreeDiskGiB);
            if (cmp != 0) return cmp;
            return string.CompareOrdinal(a.Candidate.HostPeerId.Value, b.Candidate.HostPeerId.Value);
        });

        return eligible[0];
    }

    private static bool TryEvaluateCapacity(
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

        int storeReservedTurns = 0;
        long storeReservedRamMb = 0;
        double storeReservedDiskGiB = 0d;

        foreach (var active in activeReservations)
        {
            storeReservedTurns += active.Reservation.TurnSlots;
            storeReservedRamMb += active.Reservation.EstimatedRamMb;
            storeReservedDiskGiB += active.Reservation.EstimatedDiskGrowthGiB;
        }

        int effectiveVCpus = metrics.VCpus > 0 ? metrics.VCpus : shape.VCpus;
        if (effectiveVCpus <= 0)
            return false;

        int maxTurnSlots = maxTurnSlotsOverride ?? checked(effectiveVCpus * options.MaxTurnsPerVCpu);
        if (maxTurnSlots <= 0)
            return false;

        int effectiveReservedTurns = Math.Max(metrics.ReservedTurnSlots, storeReservedTurns);
        int projectedTurns = metrics.ActiveTurnSlots + effectiveReservedTurns + request.TurnSlots;
        if (projectedTurns > maxTurnSlots)
            return false;

        double totalRamMb = shape.MemoryGb * 1024d;
        if (totalRamMb <= 0d)
            return false;

        double reservedRamPct = ((storeReservedRamMb + request.EstimatedRamMb) / totalRamMb) * 100d;
        double projectedMemoryPercent = metrics.MemoryUtilizationPercent + reservedRamPct;
        if (projectedMemoryPercent >= options.MaxMemoryUtilizationPercent)
            return false;

        double projectedFreeDiskGiB = metrics.FreeDiskGiB - storeReservedDiskGiB - request.EstimatedDiskGrowthGiB;
        if (projectedFreeDiskGiB < options.MinFreeDiskGiB)
            return false;

        if (diskGb > 0)
        {
            double projectedDiskUsedPercent = ((diskGb - projectedFreeDiskGiB) / diskGb) * 100d;
            if (projectedDiskUsedPercent > options.MaxDiskUtilizationPercent)
                return false;
        }

        fit = new CapacityFit(
            RemainingTurnSlots: maxTurnSlots - projectedTurns,
            ProjectedMemoryPercent: projectedMemoryPercent,
            ProjectedFreeDiskGiB: projectedFreeDiskGiB);
        return true;
    }

    private static bool HasWarmAffinity(
        ReservationRequest request,
        IReadOnlyCollection<ProjectId>? warmProjectIds,
        IReadOnlyCollection<string>? warmRepositoryIds,
        IReadOnlyList<HostedProjectOccupancy>? hostedProjects,
        IReadOnlyList<StoredPlacementReservation> activeReservations)
    {
        if (!string.IsNullOrWhiteSpace(request.RepositoryId) &&
            warmRepositoryIds is { Count: > 0 } &&
            warmRepositoryIds.Contains(request.RepositoryId, StringComparer.Ordinal))
        {
            return true;
        }

        if (warmProjectIds is { Count: > 0 } && warmProjectIds.Contains(request.ProjectId))
            return true;

        if (hostedProjects is { Count: > 0 })
        {
            foreach (var hosted in hostedProjects)
            {
                if (hosted.ProjectId == request.ProjectId)
                    return true;

                if (!string.IsNullOrWhiteSpace(request.RepositoryId) &&
                    string.Equals(hosted.RepositoryId, request.RepositoryId, StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }

        foreach (var active in activeReservations)
        {
            if (active.Reservation.ProjectId == request.ProjectId)
                return true;
        }

        return false;
    }

    private static SandboxPoolConfig? SelectScaleUpPool(
        ReservationRequest request,
        SandboxPlacementOptions options,
        SandboxPoolType requiredRuntime,
        out NoeErrorCode denialCode,
        out string denialReason)
    {
        var matchingPools = new List<SandboxPoolConfig>();
        bool sawRuntimeMatchDeniedByTrustGroup = false;

        foreach (var pool in options.Pools)
        {
            if (request.RequiresVmRuntime)
            {
                if (pool.RuntimeType != SandboxPoolType.Vm || pool.DiskGb > SandboxDefaults.VmMaxDiskGb)
                    continue;
            }
            else if (pool.RuntimeType != requiredRuntime)
            {
                continue;
            }

            if (!EvaluateTrustGroupConstraints(
                    request,
                    pool.SupportsUnixUidIsolation,
                    pool.EffectiveTrustGroups,
                    hostedProjects: null,
                    activeReservations: [],
                    $"pool:{pool.Name}"))
            {
                sawRuntimeMatchDeniedByTrustGroup = true;
                continue;
            }

            if (!CanNewSandboxInPoolFit(request, options, pool))
                continue;

            matchingPools.Add(pool);
        }

        if (matchingPools.Count == 0)
        {
            if (sawRuntimeMatchDeniedByTrustGroup)
            {
                denialCode = NoeErrorCode.PolicyDenied;
                denialReason = $"No {requiredRuntime} sandbox pool permits trust group '{request.TrustGroup}' without violating trust-group isolation.";
            }
            else
            {
                denialCode = NoeErrorCode.NotFound;
                denialReason = $"No configured {requiredRuntime} sandbox pool can satisfy trust group '{request.TrustGroup}' and requested capacity.";
            }

            return null;
        }

        matchingPools.Sort((a, b) =>
        {
            bool aPreferred = string.Equals(a.Name, request.PreferredPoolName, StringComparison.OrdinalIgnoreCase);
            bool bPreferred = string.Equals(b.Name, request.PreferredPoolName, StringComparison.OrdinalIgnoreCase);
            int cmp = bPreferred.CompareTo(aPreferred);
            if (cmp != 0) return cmp;

            // Prefer pools dedicated exclusively to the requested trust group over multi-group pools
            cmp = a.EffectiveTrustGroups.Count.CompareTo(b.EffectiveTrustGroups.Count);
            if (cmp != 0) return cmp;

            return string.CompareOrdinal(a.Name, b.Name);
        });

        denialCode = default;
        denialReason = string.Empty;
        return matchingPools[0];
    }

    private static bool CanNewSandboxInPoolFit(
        ReservationRequest request,
        SandboxPlacementOptions options,
        SandboxPoolConfig pool)
    {
        int maxTurnSlots = checked(pool.Shape.VCpus * options.MaxTurnsPerVCpu);
        if (request.TurnSlots > maxTurnSlots)
            return false;

        double totalRamMb = pool.Shape.MemoryGb * 1024d;
        if (totalRamMb <= 0d || (request.EstimatedRamMb / totalRamMb) * 100d >= options.MaxMemoryUtilizationPercent)
            return false;

        double projectedFreeDiskGiB = pool.DiskGb - request.EstimatedDiskGrowthGiB;
        if (projectedFreeDiskGiB < options.MinFreeDiskGiB)
            return false;

        double projectedDiskUsedPercent = (request.EstimatedDiskGrowthGiB / pool.DiskGb) * 100d;
        return projectedDiskUsedPercent <= options.MaxDiskUtilizationPercent;
    }

    private static int CompareAwakeSandboxes(ScoredSandbox a, ScoredSandbox b)
    {
        int cmp = b.IsPreferredSandbox.CompareTo(a.IsPreferredSandbox);
        if (cmp != 0) return cmp;

        cmp = b.IsPreferredPool.CompareTo(a.IsPreferredPool);
        if (cmp != 0) return cmp;

        // Best-fit bin-packing: pack tighter sandbox first (fewest remaining slots ascending)
        cmp = a.RemainingTurnSlots.CompareTo(b.RemainingTurnSlots);
        if (cmp != 0) return cmp;

        // Higher projected RAM utilization = tighter fit
        cmp = b.ProjectedMemoryPercent.CompareTo(a.ProjectedMemoryPercent);
        if (cmp != 0) return cmp;

        // Smaller remaining free disk = tighter fit
        cmp = a.ProjectedFreeDiskGiB.CompareTo(b.ProjectedFreeDiskGiB);
        if (cmp != 0) return cmp;

        return string.CompareOrdinal(a.Candidate.Sandbox.SandboxId.Value, b.Candidate.Sandbox.SandboxId.Value);
    }

    private static int CompareSleepingSandboxes(ScoredSandbox a, ScoredSandbox b)
    {
        // Prefer warm repo/project affinity first when choosing which sleeping sandbox to wake
        int cmp = b.HasWarmAffinity.CompareTo(a.HasWarmAffinity);
        if (cmp != 0) return cmp;

        cmp = b.IsPreferredSandbox.CompareTo(a.IsPreferredSandbox);
        if (cmp != 0) return cmp;

        cmp = b.IsPreferredPool.CompareTo(a.IsPreferredPool);
        if (cmp != 0) return cmp;

        // Pack concurrent requests onto the same sleeping sandbox before waking a second one
        cmp = a.RemainingTurnSlots.CompareTo(b.RemainingTurnSlots);
        if (cmp != 0) return cmp;

        // Most recently active sleeping sandbox has warmer caches
        var aActivity = a.Candidate.Sandbox.LastActivityAtUtc ?? a.Candidate.Sandbox.UpdatedAtUtc;
        var bActivity = b.Candidate.Sandbox.LastActivityAtUtc ?? b.Candidate.Sandbox.UpdatedAtUtc;
        cmp = bActivity.CompareTo(aActivity);
        if (cmp != 0) return cmp;

        return string.CompareOrdinal(a.Candidate.Sandbox.SandboxId.Value, b.Candidate.Sandbox.SandboxId.Value);
    }

    private readonly record struct CapacityFit(
        int RemainingTurnSlots,
        double ProjectedMemoryPercent,
        double ProjectedFreeDiskGiB);

    private sealed record ScoredSandbox(
        SandboxPlacementCandidate Candidate,
        bool HasWarmAffinity,
        bool IsPreferredSandbox,
        bool IsPreferredPool,
        int RemainingTurnSlots,
        double ProjectedMemoryPercent,
        double ProjectedFreeDiskGiB);

    private sealed record ScoredByoHost(
        ByoHostCandidate Candidate,
        bool HasWarmAffinity,
        int RemainingTurnSlots,
        double ProjectedMemoryPercent,
        double ProjectedFreeDiskGiB);
}
