using System.Collections.Concurrent;
using Noe.Contracts.Mesh;
using Noe.Primitives;

namespace Noe.Mesh.Crdt;

public sealed record ClockSkewQuarantine(PeerIncarnation Origin, HlcTimestamp Remote, long NowMs, TimeSpan MaxSkew);

public sealed class PersistentHlcClock
{
    public static TimeSpan DefaultMaxSkew { get; } = TimeSpan.FromSeconds(60);

    private readonly PeerIncarnation _local;
    private readonly IHlcStore _store;
    private readonly TimeSpan _maxSkew;
    private readonly ConcurrentDictionary<PeerIncarnation, ClockSkewQuarantine> _quarantines = new();

    public PersistentHlcClock(PeerIncarnation local, IHlcStore store, TimeSpan? maxSkew = null)
    {
        ArgumentException.ThrowIfNullOrEmpty(local.PeerId.Value);
        ArgumentException.ThrowIfNullOrEmpty(local.Incarnation.Value);
        _local = local;
        _store = store;
        _maxSkew = maxSkew ?? DefaultMaxSkew;
        ArgumentOutOfRangeException.ThrowIfLessThan(_maxSkew, TimeSpan.Zero);
    }

    public IReadOnlyDictionary<PeerIncarnation, ClockSkewQuarantine> Quarantines => _quarantines;

    public ValueTask<HlcTimestamp> TickAsync(long nowMs, CancellationToken ct = default) =>
        AdvanceAsync(null, nowMs, ct);

    public ValueTask<HlcTimestamp> ReceiveAsync(
        PeerIncarnation origin, HlcTimestamp remote, long nowMs, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(nowMs);
        ArgumentNullException.ThrowIfNull(remote.NodeId);
        // Check the actual wall clock before consulting the trusted local high-water mark.
        if (remote.PhysicalMs - nowMs > _maxSkew.Ticks / TimeSpan.TicksPerMillisecond)
        {
            _quarantines[origin] = new(origin, remote, nowMs, _maxSkew);
            throw new ClockSkewException(remote.PhysicalMs, nowMs, _maxSkew);
        }
        return AdvanceAsync(remote, nowMs, ct);
    }

    private ValueTask<HlcTimestamp> AdvanceAsync(HlcTimestamp? remote, long nowMs, CancellationToken ct)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(nowMs);
        return _store.AdvanceAsync(_local.PeerId, previous =>
        {
            // A restored peer may have a new incarnation. Keep the counters and stamp the new node.
            var clock = new HybridLogicalClock(new HlcTimestamp(previous?.PhysicalMs ?? 0, previous?.Logical ?? 0,
                $"{_local.PeerId}:{_local.Incarnation}"));
            long effectiveNow = Math.Max(nowMs, clock.Current.PhysicalMs);
            return remote is { } timestamp
                ? clock.Receive(timestamp, effectiveNow, _maxSkew)
                : clock.Tick(effectiveNow, _maxSkew);
        }, ct);
    }
}
