using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Mesh.Crdt;

internal static class CrdtJson
{
    public static string Canonical<T>(T value) =>
        NoeJsonConventions.Canonicalize(JsonSerializer.Serialize(value, NoeJsonConventions.Options));

    public static Sha256Digest Digest<T>(T value) => Sha256Digest.Compute(Canonical(value));
}

public enum CasOutcome { Applied, ConflictCopy }

/// <summary>Keep both sides on the wire, including when a write becomes a conflict copy.</summary>
public sealed record CasResult<T>(CasOutcome Outcome, VersionCasDocument<T> Previous, VersionCasDocument<T> Proposed)
{
    [JsonIgnore]
    public VersionCasDocument<T> Current => Outcome == CasOutcome.Applied ? Proposed : Previous;

    // Stable across retries even if the head has advanced again.
    public Sha256Digest? CopyId => Outcome == CasOutcome.ConflictCopy ? CrdtJson.Digest(Proposed) : null;
}

/// <summary>An immutable revision. Apply the transition against the current head in the document's write unit.</summary>
public sealed record VersionCasDocument<T>
{
    public VersionCasDocument(long version, T content, HlcTimestamp updatedAt, string actor)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(version);
        ArgumentException.ThrowIfNullOrWhiteSpace(actor);
        Version = version;
        Digest = CrdtJson.Digest(content);
        Content = content;
        UpdatedAt = updatedAt;
        Actor = actor;
    }

    [JsonConstructor]
    public VersionCasDocument(long version, Sha256Digest digest, T content, HlcTimestamp updatedAt, string actor)
        : this(version, content, updatedAt, actor)
    {
        if (digest != Digest)
            throw new JsonException("Document content does not match its digest.");
    }

    public long Version { get; }
    public Sha256Digest Digest { get; }
    public T Content { get; }
    public HlcTimestamp UpdatedAt { get; }
    public string Actor { get; }

    public CasResult<T> TryApply(long expectedVersion, T content, HlcTimestamp updatedAt, string actor,
        Sha256Digest? baseDigest = null)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(expectedVersion);
        var proposed = new VersionCasDocument<T>(checked(expectedVersion + 1), content, updatedAt, actor);
        bool matches = expectedVersion == Version && (baseDigest is null || baseDigest == Digest);
        return new(matches ? CasOutcome.Applied : CasOutcome.ConflictCopy, this, proposed);
    }
}
