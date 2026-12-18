using Noe.Contracts.Mesh;

namespace Noe.Mesh.Transport;

/// <summary>
/// Deterministic tie-breaker ensuring simultaneous dual-dials between two peers converge
/// to exactly one active logical connection (§9.3).
/// Higher <c>ConnectionGeneration</c> wins; on equal generation, higher ordinal
/// <c>(PeerId, Incarnation)</c> of the initiating peer wins.
/// </summary>
public static class PeerTieBreaker
{
    public static int CompareInitiator(PeerIncarnation left, PeerIncarnation right)
    {
        ArgumentNullException.ThrowIfNull(left);
        ArgumentNullException.ThrowIfNull(right);

        int peerCmp = string.CompareOrdinal(left.PeerId.Value, right.PeerId.Value);
        if (peerCmp != 0)
            return peerCmp;

        return string.CompareOrdinal(left.Incarnation.Value, right.Incarnation.Value);
    }

    /// <summary>
    /// Returns <see langword="true"/> if a candidate connection supersedes the existing active connection.
    /// Both peers apply the exact same total order over <c>(ConnectionGeneration, Initiator)</c>.
    /// </summary>
    public static bool CandidateWins(
        long existingGeneration,
        PeerIncarnation? existingInitiator,
        long candidateGeneration,
        PeerIncarnation candidateInitiator)
    {
        ArgumentNullException.ThrowIfNull(candidateInitiator);

        if (existingInitiator is null || existingGeneration <= 0)
            return true;

        if (candidateGeneration > existingGeneration)
            return true;

        if (candidateGeneration < existingGeneration)
            return false;

        return CompareInitiator(candidateInitiator, existingInitiator) > 0;
    }

    public static PeerIncarnation GetInitiator(IPeerWireChannel channel)
    {
        ArgumentNullException.ThrowIfNull(channel);
        return channel.IsInitiator ? channel.Local : channel.Remote;
    }
}
