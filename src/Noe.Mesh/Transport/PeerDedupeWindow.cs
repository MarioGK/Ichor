using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

/// <summary>
/// Bounded sliding deduplication window keyed by both
/// <c>(SenderPeerId, SenderIncarnation, ConnectionGeneration, Stream, Seq)</c> and stable <see cref="RequestId"/> <c>DedupeKey</c>
/// (which survives retries across connection generations).
/// </summary>
public sealed class PeerDedupeWindow
{
    private readonly record struct FrameKey(
        PeerIncarnation Sender,
        long ConnectionGeneration,
        PeerStream Stream,
        long Seq);

    private readonly record struct Entry(FrameKey FrameKey, RequestId DedupeKey);

    private readonly Lock _gate = new();
    private readonly int _capacity;
    private readonly HashSet<FrameKey> _frames = [];
    private readonly HashSet<RequestId> _dedupeKeys = [];
    private readonly Queue<Entry> _fifo = new();

    public PeerDedupeWindow(int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(capacity);
        _capacity = capacity;
    }

    public int Capacity => _capacity;

    public int Count
    {
        get
        {
            lock (_gate)
                return _fifo.Count;
        }
    }

    /// <summary>
    /// Records an inbound frame if neither its sequence identity nor its <paramref name="dedupeKey"/>
    /// is already present in the window. Returns <see langword="false"/> for duplicates.
    /// </summary>
    public bool TryRecord(
        PeerIncarnation sender,
        long connectionGeneration,
        PeerStream stream,
        long seq,
        RequestId dedupeKey)
    {
        ArgumentNullException.ThrowIfNull(sender);
        var frameKey = new FrameKey(sender, connectionGeneration, stream, seq);

        lock (_gate)
        {
            if (_frames.Contains(frameKey))
                return false;

            if (dedupeKey != default && _dedupeKeys.Contains(dedupeKey))
                return false;

            while (_fifo.Count >= _capacity)
            {
                var evicted = _fifo.Dequeue();
                _frames.Remove(evicted.FrameKey);
                if (evicted.DedupeKey != default)
                    _dedupeKeys.Remove(evicted.DedupeKey);
            }

            _frames.Add(frameKey);
            if (dedupeKey != default)
                _dedupeKeys.Add(dedupeKey);
            _fifo.Enqueue(new Entry(frameKey, dedupeKey));
            return true;
        }
    }

    public bool Contains(
        PeerIncarnation sender,
        long connectionGeneration,
        PeerStream stream,
        long seq,
        RequestId dedupeKey)
    {
        ArgumentNullException.ThrowIfNull(sender);
        var frameKey = new FrameKey(sender, connectionGeneration, stream, seq);

        lock (_gate)
        {
            if (_frames.Contains(frameKey))
                return true;
            return dedupeKey != default && _dedupeKeys.Contains(dedupeKey);
        }
    }
}
