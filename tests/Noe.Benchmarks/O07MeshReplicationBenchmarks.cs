using BenchmarkDotNet.Attributes;
using Noe.Contracts.Mesh;
using Noe.Mesh.Replication;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O07MeshReplicationBenchmarks
{
    private byte[] _payload1KiB = null!;
    private byte[] _payload64KiB = null!;
    private ReplicationHeader _header1KiB = null!;
    private ReplicationHeader _header64KiB = null!;
    private byte[] _encoded1KiB = null!;
    private byte[] _encoded64KiB = null!;

    private PeerIncarnation _peerA = null!;
    private PeerIncarnation _peerB = null!;
    private LogicalPeerTransport _txA = null!;
    private LogicalPeerTransport _txB = null!;
    private IAsyncEnumerator<PeerEnvelope> _receiverEnum = null!;

    [GlobalSetup]
    public void Setup()
    {
        _payload1KiB = CreatePayload(1024);
        _payload64KiB = CreatePayload(64 * 1024);

        var ownership = new ThreadOwnership(
            new ThreadId("bench-thread-001"),
            new PeerId("peer-a"),
            new OwnerEpoch(4));
        var generation = new JournalGeneration(1);

        _header1KiB = new ReplicationHeader(
            RequestId.New(),
            Ownership: ownership,
            Generation: generation,
            Offset: 0,
            ByteLength: _payload1KiB.Length,
            Digest: Sha256Digest.Compute(_payload1KiB));

        _header64KiB = new ReplicationHeader(
            RequestId.New(),
            Ownership: ownership,
            Generation: generation,
            Offset: 1024,
            ByteLength: _payload64KiB.Length,
            Digest: Sha256Digest.Compute(_payload64KiB));

        _encoded1KiB = JournalReplicationCodec.Encode(ReplicationMessageKind.PutChunkRequest, _header1KiB, _payload1KiB);
        _encoded64KiB = JournalReplicationCodec.Encode(ReplicationMessageKind.PutChunkRequest, _header64KiB, _payload64KiB);

        _peerA = new PeerIncarnation(new PeerId("bench-peer-a"), new PeerIncarnationId("0000000000000001"));
        _peerB = new PeerIncarnation(new PeerId("bench-peer-b"), new PeerIncarnationId("0000000000000002"));

        var network = new InMemoryPeerWireNetwork();
        var dialerA = network.RegisterNode(_peerA);
        var dialerB = network.RegisterNode(_peerB);

        var options = new PeerTransportOptions
        {
            AutoReconnect = false,
            MaxPendingFramesPerStream = 4096,
            ReceiveWindowSize = 4096,
            InboundQueueCapacity = 4096,
            DedupeWindowSize = 4096
        };

        _txA = new LogicalPeerTransport(_peerA, _peerB, dialerA, options: options);
        _txB = new LogicalPeerTransport(_peerB, _peerA, dialerB, options: options);

        var (client, server) = network.CreateChannelPair(_peerA, _peerB, connectionGeneration: 1);
        _txA.AttachChannelAsync(client).AsTask().GetAwaiter().GetResult();
        _txB.AttachChannelAsync(server).AsTask().GetAwaiter().GetResult();

        _receiverEnum = _txB.ReceiveAsync(CancellationToken.None).GetAsyncEnumerator();

        // Prime both directions so Hello/ACK state is warm before measurements begin.
        var warmup = new PeerEnvelope(_peerA, default, 1, PeerStream.Rpc, 1, 0, RequestId.New(), _payload1KiB);
        _txA.SendAsync(warmup, CancellationToken.None).AsTask().GetAwaiter().GetResult();
        _receiverEnum.MoveNextAsync().AsTask().GetAwaiter().GetResult();
    }

    [GlobalCleanup]
    public void Cleanup()
    {
        _receiverEnum.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _txA.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _txB.DisposeAsync().AsTask().GetAwaiter().GetResult();
    }

    [Benchmark]
    public byte[] CodecEncode_1KiB() =>
        JournalReplicationCodec.Encode(ReplicationMessageKind.PutChunkRequest, _header1KiB, _payload1KiB);

    [Benchmark]
    public int CodecDecode_1KiB()
    {
        if (!JournalReplicationCodec.TryDecode(_encoded1KiB, out var decoded, out _) || decoded is null)
            throw new InvalidOperationException("Failed to decode 1 KiB frame.");
        return decoded.Payload.Length;
    }

    [Benchmark]
    public byte[] CodecEncode_64KiB() =>
        JournalReplicationCodec.Encode(ReplicationMessageKind.PutChunkRequest, _header64KiB, _payload64KiB);

    [Benchmark]
    public int CodecDecode_64KiB()
    {
        if (!JournalReplicationCodec.TryDecode(_encoded64KiB, out var decoded, out _) || decoded is null)
            throw new InvalidOperationException("Failed to decode 64 KiB frame.");
        return decoded.Payload.Length;
    }

    [Benchmark]
    public async Task<int> LogicalPeerTransport_RoundTrip()
    {
        var envelope = new PeerEnvelope(_peerA, default, 1, PeerStream.Rpc, 1, 0, RequestId.New(), _payload1KiB);
        await _txA.SendAsync(envelope, CancellationToken.None).ConfigureAwait(false);
        if (!await _receiverEnum.MoveNextAsync().ConfigureAwait(false))
            throw new InvalidOperationException("Receiver stream ended unexpectedly.");
        return _receiverEnum.Current.Payload.Length;
    }

    [Benchmark]
    public async Task<int> LogicalPeerTransport_Burst32_RoundTrip()
    {
        const int count = 32;
        for (int i = 0; i < count; i++)
        {
            var envelope = new PeerEnvelope(_peerA, default, 1, PeerStream.Rpc, 1, 0, RequestId.New(), _payload1KiB);
            await _txA.SendAsync(envelope, CancellationToken.None).ConfigureAwait(false);
        }

        int totalBytes = 0;
        for (int i = 0; i < count; i++)
        {
            if (!await _receiverEnum.MoveNextAsync().ConfigureAwait(false))
                throw new InvalidOperationException("Receiver stream ended unexpectedly.");
            totalBytes += _receiverEnum.Current.Payload.Length;
        }

        return totalBytes;
    }

    private static byte[] CreatePayload(int length)
    {
        var bytes = new byte[length];
        for (int i = 0; i < bytes.Length; i++)
            bytes[i] = (byte)('a' + (i % 26));
        bytes[^1] = (byte)'\n';
        return bytes;
    }
}
