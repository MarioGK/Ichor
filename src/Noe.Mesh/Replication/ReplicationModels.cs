using Noe.Contracts.Mesh;
using Noe.Contracts.Sandboxes;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>
/// Configuration for <see cref="JournalAttachmentReplicator"/>.
/// </summary>
public sealed class JournalReplicationOptions
{
    public const int DefaultMaxChunkBytes = 256 * 1024;

    /// <summary>Maximum frame-aligned chunk size sent per replication frame (default 256 KiB).</summary>
    public int MaxChunkBytes { get; set; } = DefaultMaxChunkBytes;

    /// <summary>Maximum allowed attachment size (defaults to 50 MiB).</summary>
    public long MaxAttachmentBytes { get; set; } = JournalStorageOptions.DefaultAttachmentMaxBytes;

    /// <summary>Per-request timeout when replicating over <see cref="Noe.Abstractions.Mesh.IPeerTransport"/>.</summary>
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(30);
}

/// <summary>
/// Result of incrementally replicating a single thread journal generation.
/// </summary>
public sealed record JournalReplicationResult(
    JournalAck Ack,
    long StartOffset,
    long BytesTransferred,
    int ChunksSent,
    bool AlreadyUpToDate);

/// <summary>
/// Result of replicating a single content-addressed attachment blob.
/// </summary>
public sealed record AttachmentReplicationResult(
    Sha256Digest Digest,
    long ByteLength,
    bool SkippedAlreadyPresent);

/// <summary>
/// Result of flushing an entire sandbox evacuation manifest to an anchor/archive peer (§10.6, S04b).
/// </summary>
public sealed record EvacuationReplicationResult(
    EvacuationAck EvacuationAck,
    IReadOnlyList<JournalAck> ThreadAcks,
    IReadOnlyDictionary<ThreadId, NoeError> ThreadErrors,
    IReadOnlyList<Sha256Digest> ReplicatedAttachments,
    IReadOnlyList<Sha256Digest> SkippedAttachments,
    IReadOnlyList<Sha256Digest> MissingAttachments,
    long RemainingUnackedBytes)
{
    public bool IsComplete =>
        EvacuationAck.AnchorReachable &&
        EvacuationAck.AllTransfersCertain &&
        ThreadErrors.Count == 0 &&
        MissingAttachments.Count == 0 &&
        RemainingUnackedBytes == 0;
}

/// <summary>
/// Wire message discriminator for binary-framed <see cref="PeerStream.Journals"/> payloads.
/// </summary>
internal enum ReplicationMessageKind : byte
{
    QueryTipRequest = 1,
    QueryTipResponse = 2,
    PutChunkRequest = 3,
    PutChunkResponse = 4,
    CheckAttachmentsRequest = 5,
    CheckAttachmentsResponse = 6,
    PutAttachmentRequest = 7,
    PutAttachmentResponse = 8
}

internal sealed record ReplicationHeader(
    RequestId CorrelationId,
    ThreadOwnership? Ownership = null,
    JournalGeneration? Generation = null,
    long Offset = 0,
    long ByteLength = 0,
    Sha256Digest? Digest = null,
    IReadOnlyList<Sha256Digest>? Digests = null,
    JournalAck? Ack = null,
    AttachmentManifest? Attachment = null,
    NoeError? Error = null,
    bool HasTip = false,
    long TipSeq = 0,
    long TipByteEnd = 0,
    Sha256Digest? TipSha256 = null);

internal sealed record DecodedReplicationMessage(
    ReplicationMessageKind Kind,
    ReplicationHeader Header,
    ReadOnlyMemory<byte> Payload);
