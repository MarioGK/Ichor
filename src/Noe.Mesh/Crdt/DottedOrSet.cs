using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;

namespace Noe.Mesh.Crdt;

public sealed record DottedMember<T>(T Value, OplogDot Dot) where T : notnull;

/// <summary>Immutable observed-remove state. A delta is itself a joinable state with a minimal context.</summary>
public sealed class DottedOrSet<T> where T : notnull
{
    private readonly Dictionary<T, HashSet<OplogDot>> _live = [];

    public DottedOrSet() : this(new CausalContext([], [])) { }

    private DottedOrSet(CausalContext context) => Context = context ?? throw new ArgumentNullException(nameof(context));

    [JsonConstructor]
    public DottedOrSet(CausalContext context, DottedMember<T>[] entries) : this(context)
    {
        var seen = new HashSet<OplogDot>();
        foreach (var (value, dot) in entries)
        {
            if (!context.Contains(dot) || !seen.Add(dot))
                throw new JsonException("Each live dot must be unique and present in the causal context.");
            Keep(value, dot);
        }
    }

    public CausalContext Context { get; }

    public DottedMember<T>[] Entries => _live
        .SelectMany(pair => pair.Value.Select(dot => new DottedMember<T>(pair.Key, dot)))
        .OrderBy(e => e.Dot.Origin.PeerId).ThenBy(e => e.Dot.Origin.Incarnation).ThenBy(e => e.Dot.Seq).ToArray();

    public bool Contains(T value) => _live.ContainsKey(value);

    public OplogDot[] ObservedAdds(T value) => _live.TryGetValue(value, out var dots) ? [.. dots] : [];

    /// <summary>For a single writer per incarnation and set. Merge each local delta before issuing the next.</summary>
    public DottedOrSet<T> AddDelta(T value, PeerIncarnation actor) => Addition(value, Context.Next(actor));

    public DottedOrSet<T> RemoveDelta(T value) => Removal(ObservedAdds(value));

    // Oplog replay uses the original dot and original observations, even when a removal arrives first.
    public static DottedOrSet<T> Addition(T value, OplogDot dot) =>
        new(new CausalContext([], [dot]), [new(value, dot)]);

    public static DottedOrSet<T> Removal(OplogDot[] observedAdds) => new(new CausalContext([], observedAdds));

    public DottedOrSet<T> Add(T value, PeerIncarnation actor) => Merge(AddDelta(value, actor));

    public DottedOrSet<T> Remove(T value) => Merge(RemoveDelta(value));

    public DottedOrSet<T> Merge(DottedOrSet<T> other)
    {
        var result = new DottedOrSet<T>(Context.Merge(other.Context));
        // Keep the intersection once, plus each side's dots that the other side has never seen.
        foreach (var (value, dots) in _live)
        {
            other._live.TryGetValue(value, out var shared);
            foreach (var dot in dots)
            {
                if (shared?.Contains(dot) == true || !other.Context.Contains(dot))
                    result.Keep(value, dot);
            }
        }
        foreach (var (value, dots) in other._live)
        {
            foreach (var dot in dots)
            {
                if (!Context.Contains(dot))
                    result.Keep(value, dot);
            }
        }
        return result;
    }

    private void Keep(T value, OplogDot dot)
    {
        if (!_live.TryGetValue(value, out var dots))
            _live[value] = dots = [];
        dots.Add(dot);
    }
}
