using System.Collections.Concurrent;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Transport;

/// <summary>
/// Manages at most one <see cref="LogicalPeerTransport"/> per remote <see cref="PeerId"/>,
/// routing both outbound dials and inbound wire channels into the same logical connection.
/// </summary>
public sealed class LogicalPeerTransportRegistry : IAsyncDisposable
{
    private readonly PeerIncarnation _local;
    private readonly IPeerWireDialer _dialer;
    private readonly IPeerStateChecker _stateChecker;
    private readonly PeerTransportOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly ConcurrentDictionary<PeerId, LogicalPeerTransport> _transports = new();

    public LogicalPeerTransportRegistry(
        PeerIncarnation local,
        IPeerWireDialer dialer,
        IPeerStateChecker? stateChecker = null,
        PeerTransportOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _local = local ?? throw new ArgumentNullException(nameof(local));
        _dialer = dialer ?? throw new ArgumentNullException(nameof(dialer));
        _stateChecker = stateChecker ?? new InMemoryPeerStateChecker();
        _options = options ?? new PeerTransportOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public PeerIncarnation Local => _local;

    public int Count => _transports.Count;

    public IReadOnlyCollection<LogicalPeerTransport> Transports => [.. _transports.Values];

    public LogicalPeerTransport GetOrCreate(PeerIncarnation remote)
    {
        ArgumentNullException.ThrowIfNull(remote);
        return _transports.GetOrAdd(
            remote.PeerId,
            _ => new LogicalPeerTransport(_local, remote, _dialer, _stateChecker, _options, _timeProvider));
    }

    public bool TryGet(PeerId remotePeerId, out LogicalPeerTransport? transport) =>
        _transports.TryGetValue(remotePeerId, out transport);

    public async ValueTask<bool> AcceptInboundAsync(IPeerWireChannel channel, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(channel);
        var transport = GetOrCreate(channel.Remote);
        return await transport.AttachChannelAsync(channel, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Invalidates the transport for <paramref name="remotePeerId"/> (e.g., on <c>memory_not_restored</c>
    /// or NetBird IP change), bumping its connection generation and optionally reconnecting.
    /// </summary>
    public async ValueTask<long?> InvalidateTransportAsync(
        PeerId remotePeerId,
        string? reason = null,
        bool reconnect = true,
        CancellationToken ct = default)
    {
        if (!_transports.TryGetValue(remotePeerId, out var transport))
            return null;

        return await transport.InvalidateTransportAsync(reason, reconnect, ct).ConfigureAwait(false);
    }

    public void NotifyPeerStateChanged(PeerId remotePeerId)
    {
        if (_transports.TryGetValue(remotePeerId, out var transport))
            transport.NotifyPeerStateChanged();
    }

    public async ValueTask DisposeAsync()
    {
        var items = _transports.Values.ToArray();
        _transports.Clear();
        foreach (var item in items)
            await item.DisposeAsync().ConfigureAwait(false);
    }
}
