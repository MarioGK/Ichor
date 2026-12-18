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

    /// <summary>Largest unpublished historical range for one transfer.</summary>
    public int MaxHistoricalTransferBytes { get; set; } = 64 * 1024 * 1024;

    /// <summary>Total buffer capacity reserved across all unfinished historical transfers.</summary>
    public long MaxHistoricalStagedBytes { get; set; } = 256L * 1024 * 1024;

    public int MaxConcurrentHistoricalTransfers { get; set; } = 128;

    /// <summary>Idle lifetime of historical pins and their unpublished bytes.</summary>
    public TimeSpan HistoricalStagingTtl { get; set; } = TimeSpan.FromMinutes(15);

    /// <summary>Maximum allowed attachment size (defaults to 50 MiB).</summary>
    public long MaxAttachmentBytes { get; set; } = JournalStorageOptions.DefaultAttachmentMaxBytes;

    /// <summary>Per-request timeout when replicating over <see cref="Noe.Abstractions.Mesh.IPeerTransport"/>.</summary>
    public TimeSpan RequestTimeout { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>
    /// When <see langword="true"/> (default, fail-closed), live replication and tip queries require
    /// an <see cref="IAuthoritativeThreadOwnershipResolver"/> that resolves a known authoritative owner.
    /// Set to <see langword="false"/> only for explicit legacy/test mode.
    /// </summary>
    public bool RequireAuthoritativeOwnership { get; set; } = true;
}

/// <summary>
/// Committed transfer boundary authorizing bounded historical recovery of frames written under
/// older owner epochs at offsets <c>&lt;= ByteEnd</c>. Frames past <see cref="ByteEnd"/> are
/// strictly fenced to the live authoritative owner epoch.
/// </summary>
public sealed record CommittedHistoricalBoundary(
    long ByteEnd,
    Sha256Digest ExpectedDigest,
    OwnerEpoch MaxHistoricalEpoch);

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
    Sha256Digest? TipSha256 = null,
    CommittedHistoricalBoundary? HistoricalBoundary = null,
    long? StagedByteEnd = null);

internal sealed record DecodedReplicationMessage(
    ReplicationMessageKind Kind,
    ReplicationHeader Header,
    ReadOnlyMemory<byte> Payload);
