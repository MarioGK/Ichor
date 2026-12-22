using Noe.Contracts.Sandboxes;
using Noe.Policy.Engine;
using Noe.Primitives;

namespace Noe.Sandboxes.Placement;

/// <summary>
/// Enforces §7.6 trust-group isolation strictly via <see cref="TrustGroupPlacementRule"/>
/// against pool/sandbox trust-group membership, hosted projects, and active reservations.
/// </summary>
internal static class PlacementTrustGroupFilter
{
    public static bool IsTrustGroupAllowedForSandbox(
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
            request.ProjectId,
            request.TrustGroup,
            guestUidIsolation,
            allowedGroups,
            candidate.HostedProjects,
            activeReservations,
            $"sandbox:{candidate.Sandbox.SandboxId.Value}");
    }

    public static bool EvaluateTrustGroupConstraints(
        ProjectId projectId,
        TrustGroup trustGroup,
        bool guestUidIsolation,
        IReadOnlyList<TrustGroup>? allowedGroups,
        IReadOnlyList<HostedProjectOccupancy>? hostedProjects,
        IReadOnlyList<StoredPlacementReservation> activeReservations,
        string targetTag)
    {
        var incoming = CreateIncomingDescriptor(projectId, trustGroup, guestUidIsolation);
        if (!EvaluateBaseConstraints(incoming, trustGroup, guestUidIsolation, allowedGroups, hostedProjects, targetTag))
            return false;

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

    public static bool EvaluateTrustGroupConstraints(
        ProjectId projectId,
        TrustGroup trustGroup,
        bool guestUidIsolation,
        IReadOnlyList<TrustGroup>? allowedGroups,
        IReadOnlyList<HostedProjectOccupancy>? hostedProjects,
        IReadOnlyList<SandboxReservation> activeReservations,
        string targetTag)
    {
        var incoming = CreateIncomingDescriptor(projectId, trustGroup, guestUidIsolation);
        if (!EvaluateBaseConstraints(incoming, trustGroup, guestUidIsolation, allowedGroups, hostedProjects, targetTag))
            return false;

        foreach (var active in activeReservations)
        {
            var activeDescriptor = new ProjectPlacementDescriptor(
                ProjectId: active.ProjectId.Value,
                IsPublicRepo: active.TrustGroup == TrustGroup.Public,
                TrustGroup: null,
                GuestSupportsUidIsolation: guestUidIsolation);

            if (!TrustGroupPlacementRule.Evaluate(incoming, activeDescriptor, guestUidIsolation).IsAllowed)
                return false;
        }

        return true;
    }

    private static ProjectPlacementDescriptor CreateIncomingDescriptor(
        ProjectId projectId,
        TrustGroup trustGroup,
        bool guestUidIsolation) =>
        new(
            ProjectId: projectId.Value,
            IsPublicRepo: trustGroup == TrustGroup.Public,
            TrustGroup: null,
            GuestSupportsUidIsolation: guestUidIsolation);

    private static bool EvaluateBaseConstraints(
        ProjectPlacementDescriptor incoming,
        TrustGroup trustGroup,
        bool guestUidIsolation,
        IReadOnlyList<TrustGroup>? allowedGroups,
        IReadOnlyList<HostedProjectOccupancy>? hostedProjects,
        string targetTag)
    {
        if (allowedGroups is { Count: > 0 })
        {
            if (!allowedGroups.Contains(trustGroup))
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

        return true;
    }
}
