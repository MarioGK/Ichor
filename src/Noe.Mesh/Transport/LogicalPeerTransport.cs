using System.Collections.Concurrent;
using System.Threading.Channels;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

/// <summary>
/// Maintains at most one active logical peer connection per remote <see cref="PeerId"/> (§9.3):
/// deterministic dual-dial tie-breaking, connection generations, stale-generation dropping,
/// ordered retransmission of unacked frames across generations, sliding deduplication with acks,
/// reconnect suppression for sleeping/evacuating/deleted/revoked peers, exponential backoff via
/// <see cref="TimeProvider"/>, and W3C <c>traceparent</c> propagation (§23.2).
/// </summary>
public sealed partial class LogicalPeerTransport : IPeerTransport
{
    private const string ReceiveWindowHeader = "noe-receive-window";
    private const string ReplayWindowHeader = "noe-replay-window";
    private static readonly TimeSpan ReplayCooldown = TimeSpan.FromMilliseconds(250);

    private sealed class StreamState
    {
        public readonly Queue<PeerWireFrame> Pending = new();
        public readonly SortedSet<long> OutOfOrderReceived = [];
        public readonly List<TaskCompletionSource> SpaceWaiters = [];
        public readonly SemaphoreSlim ReceiveDeliveryGate = new(1, 1);
        public long NextSendSeq = 1;
        public long LastAckedSeq;
        public long ContiguousReceivedSeq;
    }

    private sealed class ChannelSession(IPeerWireChannel channel, long generation, CancellationTokenSource lifetimeCts)
    {
        public IPeerWireChannel Channel { get; } = channel;
        public long Generation { get; } = generation;
        public CancellationTokenSource LifetimeCts { get; } = lifetimeCts;
        public Task? ReceiveTask;
        public int SendWindow;
        private int _cancelled;
        private int _ctsDisposed;

        public void RequestCancel()
        {
            if (Interlocked.Exchange(ref _cancelled, 1) != 0)
                return;
            try
            {
                LifetimeCts.Cancel();
            }
            catch (ObjectDisposedException)
            {
            }
        }

        public void DisposeCts()
        {
            RequestCancel();
            if (Interlocked.Exchange(ref _ctsDisposed, 1) != 0)
                return;
            try
            {
                LifetimeCts.Dispose();
            }
            catch (ObjectDisposedException)
            {
            }
        }
    }

    private static readonly PeerStream[] StreamOrder = [PeerStream.Oplog, PeerStream.Journals, PeerStream.Rpc];

    private readonly IPeerWireDialer _dialer;
    private readonly IPeerStateChecker _stateChecker;
    private readonly PeerTransportOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly int _sendWindow;
    private readonly int _receiveWindow;
    private PeerDedupeWindow _dedupe;

    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly Lock _stateGate = new();
    private readonly StreamState[] _streamStates = [new(), new(), new()];

    private readonly Dictionary<PeerStream, Channel<PeerEnvelope>> _streamInboundEnvelopes;
    private readonly Channel<PeerWireFrame> _inboundWireFrames;
    private readonly ConcurrentDictionary<RequestId, string> _traceParentsByDedupeKey = new();
    private readonly Queue<RequestId> _traceKeyFifo = new();

    private readonly CancellationTokenSource _disposeCts = new();

    private TaskCompletionSource? _inboundWaiter;

    private PeerIncarnation _remote;
    private long _connectionGeneration;
    private long _detachVersion;
    private IPeerWireChannel? _activeChannel;
    private ChannelSession? _activeSession;
    private PeerIncarnation? _activeInitiator;
    private readonly HashSet<Task> _closingReceivers = [];
    private CancellationTokenSource? _reconnectCts;
    private Task? _reconnectTask;
    private string? _lastReceivedTraceParent;
    private int _disposed;

    private long _dialAttempts;
    private long _suppressedReconnects;
    private long _droppedStaleGenerationFrames;
    private long _droppedDuplicateFrames;
    private long _retransmittedFrames;
    private long _sentFrames;
    private long _receivedFrames;
    private long _ackedFrames;
    private long _closedDuplicates;

    public LogicalPeerTransport(
        PeerIncarnation local,
        PeerIncarnation remote,
        IPeerWireDialer dialer,
        IPeerStateChecker? stateChecker = null,
        PeerTransportOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        Local = local ?? throw new ArgumentNullException(nameof(local));
        _remote = remote ?? throw new ArgumentNullException(nameof(remote));
        _dialer = dialer ?? throw new ArgumentNullException(nameof(dialer));
        _stateChecker = stateChecker ?? new InMemoryPeerStateChecker();
        _options = options ?? new PeerTransportOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;

        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.MaxPendingFramesPerStream);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.DedupeWindowSize);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.InboundQueueCapacity);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(_options.ReceiveWindowSize);

        _receiveWindow = _options.ReceiveWindowSize;
        _sendWindow = Math.Min(_options.MaxPendingFramesPerStream, _receiveWindow);
        _dedupe = new PeerDedupeWindow(_options.DedupeWindowSize);

        var streamChannelOptions = new BoundedChannelOptions(_options.InboundQueueCapacity)
        {
            FullMode = BoundedChannelFullMode.Wait,
            SingleReader = false,
            SingleWriter = false
        };
        _streamInboundEnvelopes = new()
        {
            [PeerStream.Oplog] = Channel.CreateBounded<PeerEnvelope>(streamChannelOptions),
            [PeerStream.Journals] = Channel.CreateBounded<PeerEnvelope>(streamChannelOptions),
            [PeerStream.Rpc] = Channel.CreateBounded<PeerEnvelope>(streamChannelOptions)
        };

        var diagnosticChannelOptions = new BoundedChannelOptions(_options.InboundQueueCapacity)
        {
            FullMode = BoundedChannelFullMode.DropOldest,
            SingleReader = false,
            SingleWriter = false
        };
        _inboundWireFrames = Channel.CreateBounded<PeerWireFrame>(diagnosticChannelOptions);
    }

    public PeerIncarnation Local { get; }

    public PeerIncarnation Remote
    {
        get
        {
            lock (_stateGate)
                return _remote;
        }
    }

    public long ConnectionGeneration => Volatile.Read(ref _connectionGeneration);

    public bool HasActiveConnection
    {
        get
        {
            lock (_stateGate)
                return _activeChannel is { IsClosed: false };
        }
    }

    public string? LastReceivedTraceParent => Volatile.Read(ref _lastReceivedTraceParent);

    public long LastSentSeq(PeerStream stream)
    {
        var state = GetStreamState(stream);
        lock (_stateGate)
            return state.NextSendSeq - 1;
    }

    public long LastAckedSeq(PeerStream stream)
    {
        var state = GetStreamState(stream);
        lock (_stateGate)
            return state.LastAckedSeq;
    }

    public int PendingFrameCount(PeerStream stream)
    {
        var state = GetStreamState(stream);
        lock (_stateGate)
            return state.Pending.Count;
    }

    public int PendingTotalFrameCount
    {
        get
        {
            lock (_stateGate)
            {
                int total = 0;
                foreach (var state in _streamStates)
                    total += state.Pending.Count;
                return total;
            }
        }
    }

    private StreamState GetStreamState(PeerStream stream)
    {
        int index = (int)stream;
        if ((uint)index >= (uint)_streamStates.Length)
            throw new KeyNotFoundException($"Unsupported peer stream '{stream}'.");
        return _streamStates[index];
    }

    public PeerTransportSnapshot Snapshot => new(
        ConnectionGeneration: Volatile.Read(ref _connectionGeneration),
        HasActiveConnection: HasActiveConnection,
        DialAttempts: Interlocked.Read(ref _dialAttempts),
        SuppressedReconnects: Interlocked.Read(ref _suppressedReconnects),
        DroppedStaleGenerationFrames: Interlocked.Read(ref _droppedStaleGenerationFrames),
        DroppedDuplicateFrames: Interlocked.Read(ref _droppedDuplicateFrames),
        RetransmittedFrames: Interlocked.Read(ref _retransmittedFrames),
        SentFrames: Interlocked.Read(ref _sentFrames),
        ReceivedFrames: Interlocked.Read(ref _receivedFrames),
        AckedFrames: Interlocked.Read(ref _ackedFrames),
        ClosedDuplicates: Interlocked.Read(ref _closedDuplicates),
        PendingTotalFrames: PendingTotalFrameCount);

    public bool TryGetReceivedTraceParent(RequestId dedupeKey, out string? traceParent) =>
        _traceParentsByDedupeKey.TryGetValue(dedupeKey, out traceParent);

    private void ThrowIfDisposed() =>
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
}
