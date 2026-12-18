using System.Collections.Immutable;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Primitives;

namespace Noe.Contracts.Mesh;

/// <summary>A restore creates a fresh incarnation, even if it preserves the peer ID.</summary>
public sealed record PeerIncarnation(PeerId PeerId, PeerIncarnationId Incarnation);

public sealed record OplogDot(PeerIncarnation Origin, long Seq)
{
    public long Seq { get; } = Seq > 0 ? Seq : throw new ArgumentOutOfRangeException(nameof(Seq));
}

public sealed record PeerCursor(PeerIncarnation Origin, long ContiguousSeq)
{
    public long ContiguousSeq { get; } = ContiguousSeq >= 0
        ? ContiguousSeq : throw new ArgumentOutOfRangeException(nameof(ContiguousSeq));

    public PeerCursor Advance(OplogDot dot)
    {
        if (dot.Origin != Origin || dot.Seq - 1 != ContiguousSeq)
            throw new ArgumentException("Expected the next dot from this incarnation.", nameof(dot));
        return new(Origin, dot.Seq);
    }
}

public sealed record OplogEntry(
    OplogDot Dot, HlcTimestamp Hlc, string EntityType, string EntityId, OplogMutation Mutation,
    ThreadOwnership? Ownership = null);

[JsonPolymorphic(TypeDiscriminatorPropertyName = "opKind")]
[JsonDerivedType(typeof(SetField), "setField")]
[JsonDerivedType(typeof(AddToSet), "addToSet")]
[JsonDerivedType(typeof(RemoveFromSet), "removeFromSet")]
[JsonDerivedType(typeof(CompareExchange), "compareExchange")]
[JsonDerivedType(typeof(AppendContent), "appendContent")]
[JsonDerivedType(typeof(ApplyCommit), "applyCommit")]
public abstract record OplogMutation
{
    protected OplogMutation(ConsistencyClass consistency) => Consistency = consistency;

    [JsonIgnore]
    public ConsistencyClass Consistency { get; }
}

public sealed record SetField(string Field, JsonElement Value) : OplogMutation(ConsistencyClass.Lww);

// The enclosing entry's dot identifies an addition. A removal covers only the additions it observed.
public sealed record AddToSet(string Member) : OplogMutation(ConsistencyClass.CausalSet);
public sealed record RemoveFromSet(string Member, ImmutableArray<OplogDot> ObservedAdds)
    : OplogMutation(ConsistencyClass.CausalSet);

/// <summary>A null base creates a document. A divergent base produces a visible conflict copy.</summary>
public sealed record CompareExchange(Sha256Digest? BaseDigest, Sha256Digest Digest, JsonElement Value)
    : OplogMutation(ConsistencyClass.VersionCas);

public sealed record AppendContent(Sha256Digest Digest, JsonElement Value)
    : OplogMutation(ConsistencyClass.ImmutableAppend);

public sealed record ApplyCommit(CommittedCommand Commit) : OplogMutation(ConsistencyClass.AuthoritativeSerialized)
{
    public CommittedCommand Commit { get; } = Commit ?? throw new ArgumentNullException(nameof(Commit));
}

/// <summary>Check the compaction floor and read the page in one consistent view of the store.</summary>
public sealed record OplogPage(ImmutableArray<OplogEntry> Entries, OplogSnapshotMeta? RequiredSnapshot = null)
{
    public ImmutableArray<OplogEntry> Entries { get; } = Entries.IsDefaultOrEmpty ? [] :
        RequiredSnapshot is null ? Entries : throw new ArgumentException("Snapshot required before deltas.", nameof(Entries));
    public OplogSnapshotMeta? RequiredSnapshot { get; } = RequiredSnapshot;
}

public sealed record OplogSnapshotMeta(
    SnapshotId SnapshotId, long Generation, Sha256Digest Digest, ImmutableArray<PeerCursor> Watermarks)
{
    public long Generation { get; } = Generation > 0
        ? Generation : throw new ArgumentOutOfRangeException(nameof(Generation));

    /// <summary>Missing origins start at zero. A different incarnation cannot satisfy a watermark.</summary>
    public bool RequiresInstall(IReadOnlyCollection<PeerCursor> cursors) =>
        Watermarks.Any(mark => mark.ContiguousSeq > 0 &&
            !cursors.Any(cursor => cursor.Origin == mark.Origin && cursor.ContiguousSeq >= mark.ContiguousSeq));
}

public sealed record SnapshotInstallResult(ImmutableArray<PeerCursor> Cursors, ImmutableArray<OplogDot> RebaseConflicts);
