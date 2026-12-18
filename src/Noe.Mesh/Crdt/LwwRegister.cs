using System.Collections.Immutable;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Mesh.Crdt;

public sealed record LwwRegister<T>(T Value, HlcTimestamp Timestamp, PeerIncarnation Writer, bool IsDeleted = false)
{
    public LwwRegister<T> Merge(LwwRegister<T> other)
    {
        if (ReferenceEquals(this, other))
            return this;

        // Do not compare concatenated HLC node strings ahead of the two typed identifiers.
        int order = Timestamp.PhysicalMs.CompareTo(other.Timestamp.PhysicalMs);
        if (order == 0)
            order = Timestamp.Logical.CompareTo(other.Timestamp.Logical);
        if (order == 0)
            order = Writer.PeerId.CompareTo(other.Writer.PeerId);
        if (order == 0)
            order = Writer.Incarnation.CompareTo(other.Writer.Incarnation);
        if (order == 0)
            order = string.CompareOrdinal(Timestamp.NodeId, other.Timestamp.NodeId);
        if (order == 0)
            order = IsDeleted.CompareTo(other.IsDeleted);
        // A writer should never reuse a stamp. Even a conflicting replay needs a total order.
        if (order == 0)
            order = string.CompareOrdinal(JsonSerializer.Serialize(Value, NoeJsonConventions.Options),
                JsonSerializer.Serialize(other.Value, NoeJsonConventions.Options));
        return order >= 0 ? this : other;
    }
}

public sealed class LwwMap<TKey, TValue> where TKey : notnull
{
    public LwwMap() : this(ImmutableDictionary<TKey, LwwRegister<TValue?>>.Empty) { }

    [JsonConstructor]
    public LwwMap(ImmutableDictionary<TKey, LwwRegister<TValue?>> fields) =>
        Fields = fields ?? throw new ArgumentNullException(nameof(fields));

    public ImmutableDictionary<TKey, LwwRegister<TValue?>> Fields { get; }

    public bool TryGetValue(TKey key, out TValue? value)
    {
        if (Fields.TryGetValue(key, out var field) && !field.IsDeleted)
        {
            value = field.Value;
            return true;
        }
        value = default;
        return false;
    }

    public LwwMap<TKey, TValue> Set(TKey key, TValue value, HlcTimestamp timestamp, PeerIncarnation writer) =>
        Write(key, new(value, timestamp, writer));

    // A separate bit distinguishes a tombstone from a live null or a value type's default.
    public LwwMap<TKey, TValue> Remove(TKey key, HlcTimestamp timestamp, PeerIncarnation writer) =>
        Write(key, new(default, timestamp, writer, IsDeleted: true));

    private LwwMap<TKey, TValue> Write(TKey key, LwwRegister<TValue?> update) =>
        new(Fields.SetItem(key, Fields.TryGetValue(key, out var current) ? current.Merge(update) : update));

    public LwwMap<TKey, TValue> Merge(LwwMap<TKey, TValue> other)
    {
        var result = this;
        foreach (var (key, update) in other.Fields)
            result = result.Write(key, update);
        return result;
    }
}
