using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;

namespace Noe.Mesh.Crdt;

/// <summary>All observed adds, including removed dots. Only a gap-free prefix can become a cursor.</summary>
public sealed class CausalContext
{
    private readonly Dictionary<PeerIncarnation, long> _prefix = [];
    private readonly HashSet<OplogDot> _cloud = [];

    [JsonConstructor]
    public CausalContext(PeerCursor[] versionVector, OplogDot[] cloud)
        : this(versionVector.AsEnumerable(), cloud) { }

    private CausalContext(IEnumerable<PeerCursor> cursors, IEnumerable<OplogDot> dots)
    {
        foreach (var cursor in cursors)
        {
            if (cursor.ContiguousSeq > Contiguous(cursor.Origin))
                _prefix[cursor.Origin] = cursor.ContiguousSeq;
        }

        foreach (var dot in dots)
        {
            long prefix = Contiguous(dot.Origin);
            if (dot.Seq <= prefix)
                continue;
            if (dot.Seq - 1 != prefix)
            {
                _cloud.Add(dot);
                continue;
            }

            prefix = dot.Seq;
            while (prefix < long.MaxValue && _cloud.Remove(new(dot.Origin, prefix + 1)))
                prefix++;
            _prefix[dot.Origin] = prefix;
        }
    }

    // Structural array keys keep origin fields separate on the wire. Stable order also covers the cloud.
    public PeerCursor[] VersionVector => Cursors.OrderBy(c => c.Origin.PeerId).ThenBy(c => c.Origin.Incarnation).ToArray();
    public OplogDot[] Cloud => _cloud.OrderBy(d => d.Origin.PeerId).ThenBy(d => d.Origin.Incarnation).ThenBy(d => d.Seq).ToArray();

    private IEnumerable<PeerCursor> Cursors => _prefix.Select(p => new PeerCursor(p.Key, p.Value));

    public long Contiguous(PeerIncarnation origin) => _prefix.GetValueOrDefault(origin);

    public bool Contains(OplogDot dot) => dot.Seq <= Contiguous(dot.Origin) || _cloud.Contains(dot);

    internal OplogDot Next(PeerIncarnation origin)
    {
        long highest = Contiguous(origin);
        foreach (var dot in _cloud)
        {
            if (dot.Origin == origin)
                highest = Math.Max(highest, dot.Seq);
        }
        return new(origin, checked(highest + 1));
    }

    public CausalContext Merge(CausalContext other) =>
        new(Cursors.Concat(other.Cursors), _cloud.Concat(other._cloud));
}
