namespace Noe.Policy.Engine;

/// <summary>
/// Placement attributes for evaluating whether two projects may share a sandbox (D8 / Astra B06).
/// </summary>
public sealed record ProjectPlacementDescriptor(
    string ProjectId,
    bool IsPublicRepo,
    string? TrustGroup,
    bool GuestSupportsUidIsolation);

public sealed record PlacementDecision(
    bool IsAllowed,
    string Reason);

/// <summary>
/// Prevents co-locating a public repository with a sensitive private project on the same sandbox
/// when guest Unix UID isolation is unavailable, unless both share the same explicit trust group (D8 / Astra B06).
/// </summary>
public static class TrustGroupPlacementRule
{
    public static PlacementDecision Evaluate(
        ProjectPlacementDescriptor first,
        ProjectPlacementDescriptor second)
    {
        ArgumentNullException.ThrowIfNull(first);
        ArgumentNullException.ThrowIfNull(second);

        var guestSupportsUidIsolation = first.GuestSupportsUidIsolation && second.GuestSupportsUidIsolation;
        return Evaluate(first, second, guestSupportsUidIsolation);
    }

    public static PlacementDecision Evaluate(
        ProjectPlacementDescriptor first,
        ProjectPlacementDescriptor second,
        bool guestSupportsUidIsolation)
    {
        ArgumentNullException.ThrowIfNull(first);
        ArgumentNullException.ThrowIfNull(second);

        if (guestSupportsUidIsolation)
        {
            return new PlacementDecision(
                true,
                "Guest supports Unix UID isolation; co-location permitted.");
        }

        var isMixedPublicAndPrivate = first.IsPublicRepo != second.IsPublicRepo;
        if (!isMixedPublicAndPrivate)
        {
            return new PlacementDecision(
                true,
                first.IsPublicRepo
                    ? "Both projects are public repositories."
                    : "Both projects are private repositories.");
        }

        if (ShareExplicitTrustGroup(first.TrustGroup, second.TrustGroup))
        {
            return new PlacementDecision(
                true,
                $"Projects share explicit trust group '{first.TrustGroup!.Trim()}'.");
        }

        return new PlacementDecision(
            false,
            $"Cannot co-locate public project '{(first.IsPublicRepo ? first.ProjectId : second.ProjectId)}' " +
            $"with private project '{(first.IsPublicRepo ? second.ProjectId : first.ProjectId)}' " +
            "without guest UID isolation or a shared explicit trust group.");
    }

    private static bool ShareExplicitTrustGroup(string? firstGroup, string? secondGroup)
    {
        if (string.IsNullOrWhiteSpace(firstGroup) || string.IsNullOrWhiteSpace(secondGroup))
        {
            return false;
        }

        return string.Equals(firstGroup.Trim(), secondGroup.Trim(), StringComparison.OrdinalIgnoreCase);
    }
}
