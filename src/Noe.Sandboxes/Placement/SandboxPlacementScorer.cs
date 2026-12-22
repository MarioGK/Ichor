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
    JournalGeneration? ExpectedSandboxGeneration = null,
    PlacementCommitConstraints? CommitConstraints = null);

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
        if (request.TurnSlots <= 0 ||
            request.EstimatedRamMb < 0 ||
            request.EstimatedDiskGrowthGiB < 0d ||
            !double.IsFinite(request.EstimatedDiskGrowthGiB))
        {
            return new ScoredPlacementPlan(
                IsPlaced: false,
                CandidateKind: null,
                SandboxId: null,
                HostPeerId: null,
                PoolName: null,
                RuntimeType: SandboxPoolType.Default,
                OwnerEpoch: default,
                RequiresWake: false,
                RequiresProvisioning: false,
                SelectedPool: null,
                Reason: "Reservation request resource amounts must be valid non-negative finite values with positive turn slots.",
                DenialCode: NoeErrorCode.ValidationFailed);
        }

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
                    : $"Placed on awake BYO host '{bestByo.Candidate.Name}' (best-fit remaining slots={bestByo.RemainingTurnSlots}).",
                CommitConstraints: bestByo.CommitConstraints);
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

            if (!PlacementTrustGroupFilter.IsTrustGroupAllowedForSandbox(request, candidate, poolConfig, sandboxReservations))
                continue;

            if (!PlacementCapacityEvaluator.TryEvaluateCapacity(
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

            bool guestUidIsolation = candidate.SupportsUnixUidIsolation || (poolConfig?.SupportsUnixUidIsolation ?? false);
            var allowedGroups = candidate.Sandbox.TrustGroups is { Count: > 0 }
                ? candidate.Sandbox.TrustGroups
                : poolConfig?.EffectiveTrustGroups;

            var commitConstraints = new PlacementCommitConstraints(
                MaxTurnSlots: fit.MaxTurnSlots,
                ActiveTurnSlots: candidate.Metrics.ActiveTurnSlots,
                HostReportedReservedTurnSlots: candidate.Metrics.ReservedTurnSlots,
                TotalRamMb: candidate.Sandbox.Shape.MemoryGb * 1024d,
                MemoryUtilizationPercent: candidate.Metrics.MemoryUtilizationPercent,
                MaxMemoryUtilizationPercent: options.MaxMemoryUtilizationPercent,
                DiskGb: candidate.Sandbox.DiskGb,
                FreeDiskGiB: candidate.Metrics.FreeDiskGiB,
                MinFreeDiskGiB: options.MinFreeDiskGiB,
                MaxDiskUtilizationPercent: options.MaxDiskUtilizationPercent,
                GuestSupportsUnixUidIsolation: guestUidIsolation,
                AllowedTrustGroups: allowedGroups,
                HostedProjects: candidate.HostedProjects);

            var scored = new ScoredSandbox(
                candidate,
                hasWarmAffinity,
                isPreferredSandbox,
                isPreferredPool,
                fit.RemainingTurnSlots,
                fit.ProjectedMemoryPercent,
                fit.ProjectedFreeDiskGiB,
                commitConstraints);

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
                ExpectedSandboxGeneration: winner.Candidate.Sandbox.Generation,
                CommitConstraints: winner.CommitConstraints);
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
                ExpectedSandboxGeneration: winner.Candidate.Sandbox.Generation,
                CommitConstraints: winner.CommitConstraints);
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
                ExpectedSandboxGeneration: winner.Candidate.Sandbox.Generation,
                CommitConstraints: winner.CommitConstraints);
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

    internal static bool IsTrustGroupAllowedForSandbox(
        ReservationRequest request,
        SandboxPlacementCandidate candidate,
        SandboxPoolConfig? poolConfig,
        IReadOnlyList<StoredPlacementReservation> activeReservations) =>
        PlacementTrustGroupFilter.IsTrustGroupAllowedForSandbox(request, candidate, poolConfig, activeReservations);

    /// <summary>
    /// Revalidates candidate capacity (slots, RAM, disk) with overflow-safe arithmetic and trust-group isolation
    /// against fresh active reservations read inside a committing store transaction (R-REVPN H3, M15).
    /// </summary>
    internal static bool CanCommitAgainstActiveReservations(
        SandboxReservation incoming,
        PlacementCommitConstraints? constraints,
        IReadOnlyList<SandboxReservation> activeReservations)
    {
        if (incoming.TurnSlots <= 0 ||
            incoming.EstimatedRamMb < 0 ||
            incoming.EstimatedDiskGrowthGiB < 0d ||
            !double.IsFinite(incoming.EstimatedDiskGrowthGiB))
        {
            return false;
        }

        bool guestUidIsolation = constraints?.GuestSupportsUnixUidIsolation ?? false;
        string targetTag = incoming.SandboxId is { } sbxId
            ? $"sandbox:{sbxId.Value}"
            : incoming.HostPeerId is { } peerId
                ? $"byo:{peerId.Value}"
                : "target";

        if (!PlacementTrustGroupFilter.EvaluateTrustGroupConstraints(
                incoming.ProjectId,
                incoming.TrustGroup,
                guestUidIsolation,
                constraints?.AllowedTrustGroups,
                constraints?.HostedProjects,
                activeReservations,
                targetTag))
        {
            return false;
        }

        if (constraints is null)
            return true;

        return PlacementCapacityEvaluator.TryEvaluateCapacityCore(
            requestTurnSlots: incoming.TurnSlots,
            requestEstimatedRamMb: incoming.EstimatedRamMb,
            requestEstimatedDiskGrowthGiB: incoming.EstimatedDiskGrowthGiB,
            maxTurnSlots: constraints.MaxTurnSlots,
            activeTurnSlots: constraints.ActiveTurnSlots,
            hostReportedReservedTurnSlots: constraints.HostReportedReservedTurnSlots,
            totalRamMb: constraints.TotalRamMb,
            memoryUtilizationPercent: constraints.MemoryUtilizationPercent,
            maxMemoryUtilizationPercent: constraints.MaxMemoryUtilizationPercent,
            diskGb: constraints.DiskGb,
            freeDiskGiB: constraints.FreeDiskGiB,
            minFreeDiskGiB: constraints.MinFreeDiskGiB,
            maxDiskUtilizationPercent: constraints.MaxDiskUtilizationPercent,
            activeReservations: activeReservations,
            out _);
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

            if (!PlacementTrustGroupFilter.EvaluateTrustGroupConstraints(
                    request.ProjectId,
                    request.TrustGroup,
                    host.SupportsUnixUidIsolation,
                    host.TrustGroups,
                    host.HostedProjects,
                    hostReservations,
                    $"byo:{host.HostPeerId.Value}"))
            {
                continue;
            }

            if (!PlacementCapacityEvaluator.TryEvaluateCapacity(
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

            var commitConstraints = new PlacementCommitConstraints(
                MaxTurnSlots: fit.MaxTurnSlots,
                ActiveTurnSlots: host.Metrics.ActiveTurnSlots,
                HostReportedReservedTurnSlots: host.Metrics.ReservedTurnSlots,
                TotalRamMb: host.Shape.MemoryGb * 1024d,
                MemoryUtilizationPercent: host.Metrics.MemoryUtilizationPercent,
                MaxMemoryUtilizationPercent: options.MaxMemoryUtilizationPercent,
                DiskGb: host.DiskGb,
                FreeDiskGiB: host.Metrics.FreeDiskGiB,
                MinFreeDiskGiB: options.MinFreeDiskGiB,
                MaxDiskUtilizationPercent: options.MaxDiskUtilizationPercent,
                GuestSupportsUnixUidIsolation: host.SupportsUnixUidIsolation,
                AllowedTrustGroups: host.TrustGroups,
                HostedProjects: host.HostedProjects);

            eligible ??= [];
            eligible.Add(new ScoredByoHost(
                host,
                hasWarmAffinity,
                fit.RemainingTurnSlots,
                fit.ProjectedMemoryPercent,
                fit.ProjectedFreeDiskGiB,
                commitConstraints));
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

            if (!PlacementTrustGroupFilter.EvaluateTrustGroupConstraints(
                    request.ProjectId,
                    request.TrustGroup,
                    pool.SupportsUnixUidIsolation,
                    pool.EffectiveTrustGroups,
                    hostedProjects: null,
                    activeReservations: Array.Empty<StoredPlacementReservation>(),
                    $"pool:{pool.Name}"))
            {
                sawRuntimeMatchDeniedByTrustGroup = true;
                continue;
            }

            if (!PlacementCapacityEvaluator.CanNewSandboxInPoolFit(request, options, pool))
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

    private sealed record ScoredSandbox(
        SandboxPlacementCandidate Candidate,
        bool HasWarmAffinity,
        bool IsPreferredSandbox,
        bool IsPreferredPool,
        int RemainingTurnSlots,
        double ProjectedMemoryPercent,
        double ProjectedFreeDiskGiB,
        PlacementCommitConstraints CommitConstraints);

    private sealed record ScoredByoHost(
        ByoHostCandidate Candidate,
        bool HasWarmAffinity,
        int RemainingTurnSlots,
        double ProjectedMemoryPercent,
        double ProjectedFreeDiskGiB,
        PlacementCommitConstraints CommitConstraints);
}
