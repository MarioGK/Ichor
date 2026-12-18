using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Crdt;

/// <summary>Random 64-bit incarnation IDs have no chronological order. The registration orders restores.</summary>
public sealed record IncarnationRegistration(PeerIncarnation Origin, long Generation)
{
    public long Generation { get; } = Generation > 0 ? Generation : throw new ArgumentOutOfRangeException(nameof(Generation));
}

public sealed class PeerIncarnationTracker
{
    private readonly Lock _gate = new();
    private readonly Dictionary<PeerId, IncarnationRegistration> _latest = [];
    private readonly HashSet<PeerIncarnation> _seen = [];

    public IncarnationRegistration? Highest(PeerId peer)
    {
        lock (_gate)
            return _latest.GetValueOrDefault(peer);
    }

    /// <summary>Seed the tracker with the latest trusted registration before minting on restore/reset.</summary>
    public IncarnationRegistration Mint(PeerId peer)
    {
        ArgumentException.ThrowIfNullOrEmpty(peer.Value);
        lock (_gate)
        {
            long generation = checked((_latest.GetValueOrDefault(peer)?.Generation ?? 0) + 1);
            PeerIncarnation fresh;
            do
                fresh = new(peer, PeerIncarnationId.New());
            while (!_seen.Add(fresh));
            return _latest[peer] = new(fresh, generation);
        }
    }

    /// <summary>Only authenticated registrations may advance the generation. Deltas never enroll a writer.</summary>
    public bool TryObserve(IncarnationRegistration registration)
    {
        var origin = registration.Origin;
        ArgumentException.ThrowIfNullOrEmpty(origin.PeerId.Value);
        ArgumentException.ThrowIfNullOrEmpty(origin.Incarnation.Value);
        lock (_gate)
        {
            if (_latest.TryGetValue(origin.PeerId, out var current) && registration.Generation <= current.Generation)
                return registration == current;
            if (!_seen.Add(origin))
                return false;
            _latest[origin.PeerId] = registration;
            return true;
        }
    }

    public bool Accepts(OplogDot dot) => Highest(dot.Origin.PeerId)?.Origin == dot.Origin;
}
