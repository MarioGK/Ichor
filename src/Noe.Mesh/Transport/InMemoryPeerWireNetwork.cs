using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using System.Threading.Channels;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

/// <summary>
/// Configurable fault injection applied to frames traversing <see cref="InMemoryPeerWireNetwork"/>.
/// </summary>
public sealed class PeerNetworkFaultOptions
{
    public Func<PeerId, PeerId, PeerWireFrame, bool>? DropPredicate { get; set; }
    public Func<PeerId, PeerId, PeerWireFrame, int>? DuplicateCount { get; set; }
    public Func<PeerId, PeerId, PeerWireFrame, TimeSpan>? DelayProvider { get; set; }
    public bool ReorderEveryPair { get; set; }
}

/// <summary>
/// In-memory duplex wire network supporting simultaneous dual-dials, partitions,
/// drop/duplicate/reorder fault injection, and exact dial/active-channel accounting for tests.
/// </summary>
public sealed class InMemoryPeerWireNetwork
{
    private sealed class NodeRegistration(
        PeerIncarnation identity,
        Func<IPeerWireChannel, ValueTask>? inboundHandler)
    {
        public PeerIncarnation Identity { get; } = identity;
        public Func<IPeerWireChannel, ValueTask>? InboundHandler { get; set; } = inboundHandler;
    }

    private sealed class LinkDialer(InMemoryPeerWireNetwork network, PeerIncarnation local) : IPeerWireDialer
    {
        public ValueTask<IPeerWireChannel> DialAsync(
            PeerIncarnation _,
            PeerId remotePeerId,
            long connectionGeneration,
            CancellationToken ct) =>
            network.DialInternalAsync(local, remotePeerId, connectionGeneration, ct);
    }

    private sealed class InMemoryWireChannel : IPeerWireChannel
    {
        private readonly InMemoryPeerWireNetwork _network;
        private readonly Channel<PeerWireFrame> _incoming;
        private readonly PeerWireFrame?[] _reorderSlot = new PeerWireFrame?[1];
        private InMemoryWireChannel? _peer;
        private int _closed;

        public InMemoryWireChannel(
            InMemoryPeerWireNetwork network,
            PeerIncarnation local,
            PeerIncarnation remote,
            long connectionGeneration,
            bool isInitiator)
        {
            _network = network;
            Local = local;
            Remote = remote;
            ConnectionGeneration = connectionGeneration;
            IsInitiator = isInitiator;
            _incoming = Channel.CreateUnbounded<PeerWireFrame>(new UnboundedChannelOptions
            {
                SingleReader = false,
                SingleWriter = false
            });
        }

        public PeerIncarnation Local { get; }
        public PeerIncarnation Remote { get; }
        public long ConnectionGeneration { get; }
        public bool IsInitiator { get; }
        public bool IsClosed => Volatile.Read(ref _closed) != 0;

        public void LinkPeer(InMemoryWireChannel peer) => _peer = peer;

        public async ValueTask SendFrameAsync(PeerWireFrame frame, CancellationToken ct)
        {
            if (IsClosed)
                throw new IOException("Wire channel is closed.");

            var peer = _peer;
            if (peer is null || peer.IsClosed)
                throw new IOException("Remote wire channel is closed.");

            if (_network.IsPartitioned(Local.PeerId, Remote.PeerId))
                return;

            var faults = _network.Faults;
            if (faults.DropPredicate?.Invoke(Local.PeerId, Remote.PeerId, frame) == true)
                return;

            if (faults.DelayProvider?.Invoke(Local.PeerId, Remote.PeerId, frame) is { } delay && delay > TimeSpan.Zero)
                await Task.Delay(delay, ct).ConfigureAwait(false);

            int copies = 1 + Math.Max(0, faults.DuplicateCount?.Invoke(Local.PeerId, Remote.PeerId, frame) ?? 0);

            if (faults.ReorderEveryPair && frame.Kind == PeerWireFrameKind.Data && copies == 1)
            {
                PeerWireFrame? held = null;
                lock (_reorderSlot)
                {
                    if (_reorderSlot[0] is null)
                    {
                        _reorderSlot[0] = frame;
                        return;
                    }

                    held = _reorderSlot[0];
                    _reorderSlot[0] = null;
                }

                peer.Enqueue(frame);
                if (held is not null)
                    peer.Enqueue(held);
                return;
            }

            for (int i = 0; i < copies; i++)
                peer.Enqueue(frame);
        }

        public void Enqueue(PeerWireFrame frame)
        {
            if (!IsClosed)
                _incoming.Writer.TryWrite(frame);
        }

        public async IAsyncEnumerable<PeerWireFrame> ReadFramesAsync([EnumeratorCancellation] CancellationToken ct)
        {
            await foreach (var frame in _incoming.Reader.ReadAllAsync(ct).ConfigureAwait(false))
                yield return frame;
        }

        public ValueTask CloseAsync(string? reason = null, CancellationToken ct = default)
        {
            if (Interlocked.Exchange(ref _closed, 1) != 0)
                return ValueTask.CompletedTask;

            _network.DecrementActiveChannels();
            FlushReorderSlot();

            var peer = _peer;
            if (peer is not null && !peer.IsClosed)
            {
                try
                {
                    peer.Enqueue(PeerWireFrame.CreateClose(Local, ConnectionGeneration, reason));
                    peer.MarkClosedFromPeer();
                }
                catch (Exception)
                {
                    // Best-effort close notification.
                }
            }

            _incoming.Writer.TryComplete();
            return ValueTask.CompletedTask;
        }

        private void FlushReorderSlot()
        {
            PeerWireFrame? held;
            lock (_reorderSlot)
            {
                held = _reorderSlot[0];
                _reorderSlot[0] = null;
            }

            if (held is not null && _peer is { IsClosed: false } peer)
                peer.Enqueue(held);
        }

        private void MarkClosedFromPeer()
        {
            if (Interlocked.Exchange(ref _closed, 1) != 0)
                return;

            _network.DecrementActiveChannels();
            _incoming.Writer.TryComplete();
        }

        public ValueTask DisposeAsync() => CloseAsync("disposed", CancellationToken.None);
    }

    private readonly ConcurrentDictionary<PeerId, NodeRegistration> _nodes = new();
    private readonly ConcurrentDictionary<(PeerId, PeerId), byte> _partitions = new();
    private readonly ConcurrentDictionary<(PeerId, PeerId), long> _dialsByPair = new();
    private readonly ConcurrentDictionary<PeerId, byte> _partitionedAll = new();
    private long _totalDials;
    private long _activeChannels;

    public PeerNetworkFaultOptions Faults { get; } = new();

    public long TotalDials => Interlocked.Read(ref _totalDials);

    /// <summary>Number of open channel endpoints (each duplex link has 2 endpoints).</summary>
    public long ActiveChannelEndpoints => Interlocked.Read(ref _activeChannels);

    /// <summary>Number of open duplex links (ActiveChannelEndpoints / 2).</summary>
    public long ActiveDuplexLinks => Interlocked.Read(ref _activeChannels) / 2;

    public long GetDialCount(PeerId from, PeerId to) =>
        _dialsByPair.TryGetValue((from, to), out var count) ? count : 0;

    public IPeerWireDialer RegisterNode(PeerIncarnation identity, Func<IPeerWireChannel, ValueTask>? inboundHandler = null)
    {
        ArgumentNullException.ThrowIfNull(identity);
        _nodes.AddOrUpdate(
            identity.PeerId,
            _ => new NodeRegistration(identity, inboundHandler),
            (_, existing) =>
            {
                existing.InboundHandler = inboundHandler ?? existing.InboundHandler;
                return existing;
            });
        return new LinkDialer(this, identity);
    }

    public void SetInboundHandler(PeerId peerId, Func<IPeerWireChannel, ValueTask> inboundHandler)
    {
        ArgumentNullException.ThrowIfNull(inboundHandler);
        if (!_nodes.TryGetValue(peerId, out var node))
            throw new KeyNotFoundException($"Peer '{peerId}' is not registered on this network.");
        node.InboundHandler = inboundHandler;
    }

    public void Partition(PeerId a, PeerId b)
    {
        _partitions[(a, b)] = 0;
        _partitions[(b, a)] = 0;
    }

    public void Heal(PeerId a, PeerId b)
    {
        _partitions.TryRemove((a, b), out _);
        _partitions.TryRemove((b, a), out _);
    }

    public void PartitionAll(PeerId peerId) => _partitionedAll[peerId] = 0;

    public void HealAll()
    {
        _partitions.Clear();
        _partitionedAll.Clear();
    }

    public bool IsPartitioned(PeerId a, PeerId b) =>
        _partitionedAll.ContainsKey(a) ||
        _partitionedAll.ContainsKey(b) ||
        _partitions.ContainsKey((a, b));

    /// <summary>
    /// Creates a raw linked duplex channel pair for deterministic tests (such as simultaneous dual-dial barriers).
    /// </summary>
    public (IPeerWireChannel InitiatorChannel, IPeerWireChannel ReceiverChannel) CreateChannelPair(
        PeerIncarnation initiator,
        PeerIncarnation receiver,
        long connectionGeneration)
    {
        ArgumentNullException.ThrowIfNull(initiator);
        ArgumentNullException.ThrowIfNull(receiver);
        var client = new InMemoryWireChannel(this, initiator, receiver, connectionGeneration, isInitiator: true);
        var server = new InMemoryWireChannel(this, receiver, initiator, connectionGeneration, isInitiator: false);
        client.LinkPeer(server);
        server.LinkPeer(client);
        Interlocked.Add(ref _activeChannels, 2);
        return (client, server);
    }

    private void DecrementActiveChannels() => Interlocked.Decrement(ref _activeChannels);

    private async ValueTask<IPeerWireChannel> DialInternalAsync(
        PeerIncarnation local,
        PeerId remotePeerId,
        long connectionGeneration,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        Interlocked.Increment(ref _totalDials);
        _dialsByPair.AddOrUpdate((local.PeerId, remotePeerId), 1, (_, current) => current + 1);

        if (IsPartitioned(local.PeerId, remotePeerId))
            throw new IOException($"Network partition prevents '{local.PeerId}' from dialing '{remotePeerId}'.");

        if (!_nodes.TryGetValue(remotePeerId, out var remoteNode))
            throw new IOException($"Remote peer '{remotePeerId}' is unreachable.");

        var (client, server) = CreateChannelPair(local, remoteNode.Identity, connectionGeneration);

        if (remoteNode.InboundHandler is { } handler)
            await handler(server).ConfigureAwait(false);

        return client;
    }
}
