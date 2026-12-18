using System.Diagnostics;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

/// <summary>
/// Frame discriminator carried over <see cref="IPeerWireChannel"/>.
/// </summary>
public enum PeerWireFrameKind : byte
{
    Data = 1,
    Ack = 2,
    Hello = 3,
    Close = 4
}

/// <summary>
/// Peer lifecycle states used to suppress outbound reconnect loops without waking sleeping sandboxes (§9.3, §10.4).
/// </summary>
public enum PeerConnectionState
{
    Active,
    Draining,
    Sleeping,
    Evacuating,
    Deleting,
    Deleted,
    Revoked
}

/// <summary>
/// Consulted before any outbound dial or reconnect attempt so sleeping, evacuating, deleted,
/// or revoked peers are never dialed or accidentally woken.
/// </summary>
public interface IPeerStateChecker
{
    PeerConnectionState GetPeerState(PeerId peerId);

    bool SuppressesReconnect(PeerId peerId) => IsReconnectSuppressed(GetPeerState(peerId));

    static bool IsReconnectSuppressed(PeerConnectionState state) => state is not PeerConnectionState.Active;
}

/// <summary>
/// Thread-safe in-memory <see cref="IPeerStateChecker"/> defaulting unknown peers to <see cref="PeerConnectionState.Active"/>.
/// </summary>
public sealed class InMemoryPeerStateChecker : IPeerStateChecker
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<PeerId, PeerConnectionState> _states = new();

    public PeerConnectionState GetPeerState(PeerId peerId) =>
        _states.TryGetValue(peerId, out var state) ? state : PeerConnectionState.Active;

    public void SetPeerState(PeerId peerId, PeerConnectionState state)
    {
        ArgumentException.ThrowIfNullOrEmpty(peerId.Value);
        _states[peerId] = state;
    }

    public void RemovePeerState(PeerId peerId) => _states.TryRemove(peerId, out _);
}

/// <summary>
/// Wire-level frame wrapping a <see cref="PeerEnvelope"/> with control frames (<c>Ack</c>, <c>Hello</c>, <c>Close</c>)
/// and W3C trace context / header metadata (§23.2).
/// </summary>
public sealed record PeerWireFrame(
    PeerWireFrameKind Kind,
    PeerIncarnation Sender,
    AuthorityTerm AuthorityTerm,
    long ConnectionGeneration,
    PeerStream Stream,
    long Seq,
    long Ack,
    RequestId DedupeKey,
    ReadOnlyMemory<byte> Payload,
    string? TraceParent = null,
    string? TraceState = null,
    IReadOnlyDictionary<string, string>? Headers = null)
{
    public const string TraceParentHeaderName = "traceparent";
    public const string TraceStateHeaderName = "tracestate";

    public static PeerWireFrame FromEnvelope(
        PeerEnvelope envelope,
        long? connectionGeneration = null,
        long? seq = null,
        long? ack = null,
        PeerIncarnation? sender = null,
        string? traceParent = null,
        string? traceState = null,
        IReadOnlyDictionary<string, string>? headers = null)
    {
        ArgumentNullException.ThrowIfNull(envelope);

        var resolvedTraceParent = traceParent;
        var resolvedTraceState = traceState;
        if (resolvedTraceParent is null && headers is not null && headers.TryGetValue(TraceParentHeaderName, out var hdrTp))
            resolvedTraceParent = hdrTp;
        if (resolvedTraceState is null && headers is not null && headers.TryGetValue(TraceStateHeaderName, out var hdrTs))
            resolvedTraceState = hdrTs;

        Dictionary<string, string>? mergedHeaders = null;
        if (headers is not null || resolvedTraceParent is not null || resolvedTraceState is not null)
        {
            mergedHeaders = headers is not null
                ? new Dictionary<string, string>(headers, StringComparer.OrdinalIgnoreCase)
                : new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

            if (resolvedTraceParent is not null)
                mergedHeaders[TraceParentHeaderName] = resolvedTraceParent;
            if (resolvedTraceState is not null)
                mergedHeaders[TraceStateHeaderName] = resolvedTraceState;
        }

        return new PeerWireFrame(
            PeerWireFrameKind.Data,
            sender ?? envelope.Sender,
            envelope.AuthorityTerm,
            connectionGeneration ?? envelope.ConnectionGeneration,
            envelope.Stream,
            seq ?? envelope.Seq,
            ack ?? envelope.Ack,
            envelope.DedupeKey,
            envelope.Payload,
            resolvedTraceParent,
            resolvedTraceState,
            mergedHeaders);
    }

    public static PeerWireFrame CreateAck(
        PeerIncarnation sender,
        long connectionGeneration,
        PeerStream stream,
        long ackSeq,
        AuthorityTerm authorityTerm = default) =>
        new(
            PeerWireFrameKind.Ack,
            sender,
            authorityTerm,
            connectionGeneration,
            stream,
            Seq: 0,
            Ack: ackSeq,
            DedupeKey: default,
            Payload: ReadOnlyMemory<byte>.Empty);

    public static PeerWireFrame CreateHello(
        PeerIncarnation sender,
        long connectionGeneration,
        AuthorityTerm authorityTerm = default,
        string? traceParent = null) =>
        new(
            PeerWireFrameKind.Hello,
            sender,
            authorityTerm,
            connectionGeneration,
            PeerStream.Rpc,
            Seq: 0,
            Ack: 0,
            DedupeKey: default,
            Payload: ReadOnlyMemory<byte>.Empty,
            TraceParent: traceParent,
            Headers: traceParent is null
                ? null
                : new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
                {
                    [TraceParentHeaderName] = traceParent
                });

    public static PeerWireFrame CreateClose(
        PeerIncarnation sender,
        long connectionGeneration,
        string? reason = null) =>
        new(
            PeerWireFrameKind.Close,
            sender,
            default,
            connectionGeneration,
            PeerStream.Rpc,
            Seq: 0,
            Ack: 0,
            DedupeKey: default,
            Payload: reason is null ? ReadOnlyMemory<byte>.Empty : System.Text.Encoding.UTF8.GetBytes(reason));

    public PeerEnvelope ToEnvelope()
    {
        if (Kind != PeerWireFrameKind.Data)
            throw new InvalidOperationException($"Cannot convert a '{Kind}' wire frame to a PeerEnvelope.");

        return new PeerEnvelope(
            Sender,
            AuthorityTerm,
            ConnectionGeneration,
            Stream,
            Seq,
            Ack,
            DedupeKey,
            Payload);
    }
}

/// <summary>
/// Underlying bidirectional duplex wire channel plugged beneath <see cref="LogicalPeerTransport"/>.
/// </summary>
public interface IPeerWireChannel : IAsyncDisposable
{
    PeerIncarnation Local { get; }
    PeerIncarnation Remote { get; }
    long ConnectionGeneration { get; }
    bool IsInitiator { get; }
    bool IsClosed { get; }
    ValueTask SendFrameAsync(PeerWireFrame frame, CancellationToken ct);
    IAsyncEnumerable<PeerWireFrame> ReadFramesAsync(CancellationToken ct);
    ValueTask CloseAsync(string? reason = null, CancellationToken ct = default);
}

/// <summary>
/// Dialer abstraction creating a new <see cref="IPeerWireChannel"/> for a given peer and connection generation.
/// </summary>
public interface IPeerWireDialer
{
    ValueTask<IPeerWireChannel> DialAsync(
        PeerIncarnation local,
        PeerId remotePeerId,
        long connectionGeneration,
        CancellationToken ct);
}

/// <summary>
/// Configuration for <see cref="LogicalPeerTransport"/>.
/// </summary>
public sealed class PeerTransportOptions
{
    public int MaxPendingFramesPerStream { get; set; } = 256;
    /// <summary>Largest accepted sequence distance ahead of the contiguous receive watermark.</summary>
    public int ReceiveWindowSize { get; set; } = 4096;
    public int DedupeWindowSize { get; set; } = 4096;
    public int InboundQueueCapacity { get; set; } = 1024;
    public TimeSpan InitialReconnectDelay { get; set; } = TimeSpan.FromMilliseconds(250);
    public TimeSpan MaxReconnectDelay { get; set; } = TimeSpan.FromSeconds(30);
    public double BackoffJitterRatio { get; set; } = 0.2;
    public Func<double>? JitterSource { get; set; }
    public TimeSpan CloseHandshakeTimeout { get; set; } = TimeSpan.FromSeconds(5);
    public TimeSpan HandshakeTimeout { get; set; } = TimeSpan.FromSeconds(10);
    public bool AutoReconnect { get; set; } = true;
    public int MaxReconnectAttempts { get; set; }
}

/// <summary>
/// Diagnostic counters describing the state and history of a <see cref="LogicalPeerTransport"/>.
/// </summary>
public sealed record PeerTransportSnapshot(
    long ConnectionGeneration,
    bool HasActiveConnection,
    long DialAttempts,
    long SuppressedReconnects,
    long DroppedStaleGenerationFrames,
    long DroppedDuplicateFrames,
    long RetransmittedFrames,
    long SentFrames,
    long ReceivedFrames,
    long AckedFrames,
    long ClosedDuplicates,
    int PendingTotalFrames);

/// <summary>
/// W3C Trace Context (<c>traceparent</c>/<c>tracestate</c>) helpers for mesh peer envelopes (§23.2).
/// </summary>
public static class PeerTraceContext
{
    public static (string? TraceParent, string? TraceState) CaptureCurrent()
    {
        var current = Activity.Current;
        if (current is null || current.IdFormat != ActivityIdFormat.W3C)
            return (null, null);

        var traceParent = current.Id;
        if (!TryParseActivityContext(traceParent, current.TraceStateString, out _))
            return (null, null);

        return (traceParent, string.IsNullOrWhiteSpace(current.TraceStateString) ? null : current.TraceStateString);
    }

    public static bool TryParseActivityContext(
        string? traceParent,
        string? traceState,
        out ActivityContext context)
    {
        context = default;
        if (string.IsNullOrWhiteSpace(traceParent))
            return false;

        return ActivityContext.TryParse(traceParent.Trim(), traceState, out context);
    }

    public static Activity? StartReceiveActivity(
        ActivitySource source,
        string operationName,
        PeerWireFrame frame)
    {
        ArgumentNullException.ThrowIfNull(source);
        ArgumentNullException.ThrowIfNull(frame);

        if (TryParseActivityContext(frame.TraceParent, frame.TraceState, out var parent))
            return source.StartActivity(operationName, ActivityKind.Consumer, parent);

        return source.StartActivity(operationName, ActivityKind.Consumer);
    }
}
