using Noe.Primitives;

namespace Noe.Contracts.Mesh;

public enum PeerStream { Oplog, Journals, Rpc }

/// <summary>Seq and Ack are per stream. DedupeKey survives retries across connection generations.</summary>
public sealed record PeerEnvelope(
    PeerIncarnation Sender, AuthorityTerm AuthorityTerm, long ConnectionGeneration, PeerStream Stream,
    long Seq, long Ack, RequestId DedupeKey, ReadOnlyMemory<byte> Payload)
{
    public long ConnectionGeneration { get; } = ConnectionGeneration > 0
        ? ConnectionGeneration : throw new ArgumentOutOfRangeException(nameof(ConnectionGeneration));
    public long Seq { get; } = Seq > 0 ? Seq : throw new ArgumentOutOfRangeException(nameof(Seq));
    public long Ack { get; } = Ack >= 0 ? Ack : throw new ArgumentOutOfRangeException(nameof(Ack));
    public RequestId DedupeKey { get; } = DedupeKey != default
        ? DedupeKey : throw new ArgumentException("A stable deduplication key is required.", nameof(DedupeKey));
}

public sealed record JournalChunkFrame(
    ThreadOwnership Ownership, JournalGeneration Generation, long Offset, ReadOnlyMemory<byte> Bytes, Sha256Digest FrameDigest)
{
    public long Offset { get; } = Offset >= 0 ? Offset : throw new ArgumentOutOfRangeException(nameof(Offset));
}

public sealed record JournalAck(
    ThreadOwnership Ownership, JournalGeneration Generation, long ByteLength, Sha256Digest Sha256, PeerId Replica)
{
    public long ByteLength { get; } = ByteLength >= 0 ? ByteLength : throw new ArgumentOutOfRangeException(nameof(ByteLength));
}

public sealed record AttachmentManifest(
    ThreadOwnership Ownership, JournalGeneration Generation, long ByteLength, Sha256Digest Sha256)
{
    public long ByteLength { get; } = ByteLength >= 0 ? ByteLength : throw new ArgumentOutOfRangeException(nameof(ByteLength));
}
