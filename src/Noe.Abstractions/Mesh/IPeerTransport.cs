using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Abstractions.Mesh;

/// <summary>One logical connection per pair. Switching transports invalidates every older generation.</summary>
public interface IPeerTransport : IAsyncDisposable
{
    PeerIncarnation Remote { get; }
    long ConnectionGeneration { get; }
    ValueTask SendAsync(PeerEnvelope envelope, CancellationToken ct);
    IAsyncEnumerable<PeerEnvelope> ReceiveAsync(CancellationToken ct);
}

public interface IJournalReplicator
{
    /// <summary>Acknowledge the durable prefix with its cumulative digest after verifying the frame.</summary>
    ValueTask<NoeResult<JournalAck>> PutChunkAsync(JournalChunkFrame frame, CancellationToken ct);
    ValueTask<NoeResult<AttachmentManifest>> PutAttachmentAsync(AttachmentManifest manifest, Stream content, CancellationToken ct);
    ValueTask<Stream> OpenReplicaAsync(JournalAck journal, CancellationToken ct);
}
