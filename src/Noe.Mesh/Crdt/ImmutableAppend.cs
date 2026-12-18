using System.Collections.Immutable;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Mesh.Crdt;

/// <summary>A grow-only collection of immutable, content-addressed JSON values.</summary>
public sealed class ImmutableAppend
{
    private readonly ImmutableSortedDictionary<Sha256Digest, JsonElement> _entries;

    public ImmutableAppend() : this(ImmutableSortedDictionary<Sha256Digest, JsonElement>.Empty) { }

    private ImmutableAppend(ImmutableSortedDictionary<Sha256Digest, JsonElement> entries) => _entries = entries;

    [JsonConstructor]
    public ImmutableAppend(AppendContent[] entries)
    {
        var result = new ImmutableAppend();
        foreach (var entry in entries)
            result = result.Append(entry);
        _entries = result._entries;
    }

    public AppendContent[] Entries => _entries.Select(p => new AppendContent(p.Key, p.Value)).ToArray();

    public ImmutableAppend Append(AppendContent entry)
    {
        string canonical = CrdtJson.Canonical(entry.Value);
        if (Sha256Digest.Compute(canonical) != entry.Digest)
            throw new JsonException("Append content does not match its digest.");
        if (_entries.ContainsKey(entry.Digest))
            return this;
        // Take ownership of the bytes even when the source JsonDocument is disposed.
        var value = JsonSerializer.Deserialize<JsonElement>(canonical, NoeJsonConventions.Options);
        return new(_entries.Add(entry.Digest, value));
    }

    public ImmutableAppend Merge(ImmutableAppend other)
    {
        var result = _entries;
        foreach (var (digest, value) in other._entries)
        {
            if (!result.ContainsKey(digest))
                result = result.Add(digest, value);
        }
        return new(result);
    }
}
