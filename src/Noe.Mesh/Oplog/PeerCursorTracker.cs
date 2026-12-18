using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Mesh.Crdt;
using Noe.Primitives;

namespace Noe.Mesh.Oplog;

/// <summary>
/// Tracks the local observer's applied prefixes. Rows in oplog above a prefix are the durable
/// pending set. Never advertise them as applied dots, even when building a snapshot.
/// </summary>
public sealed class PeerCursorTracker(PeerIncarnation local, TimeProvider? timeProvider = null)
{
    private readonly TimeProvider _clock = timeProvider ?? TimeProvider.System;
    private readonly Lock _gate = new();
    private readonly Dictionary<PeerIncarnation, Position> _committed = [];

    internal sealed record Position(PeerCursor Cursor, long MaxSeen, long UpdatedAtMs);

    public CausalContext GetVersionVector()
    {
        lock (_gate)
            return new([.. _committed.Values.Select(p => p.Cursor)], []);
    }

    /// <summary>Time since this peer last advanced a contiguous prefix, or null if never synchronized.</summary>
    public TimeSpan? GetSyncAge(PeerId peerId)
    {
        lock (_gate)
        {
            long? latest = _committed.Values
                .Where(p => p.Cursor.Origin.PeerId == peerId && p.Cursor.ContiguousSeq > 0)
                .Max(p => (long?)p.UpdatedAtMs);
            if (latest is null)
                return null;
            var elapsed = _clock.GetUtcNow() - DateTimeOffset.FromUnixTimeMilliseconds(latest.Value);
            return elapsed < TimeSpan.Zero ? TimeSpan.Zero : elapsed;
        }
    }

    /// <summary>Only trusted membership changes may remove an observer from the active set.</summary>
    public static bool IsCausallyStable(OplogDot removal, IReadOnlyCollection<PeerIncarnation> activePeers,
        IReadOnlyDictionary<PeerIncarnation, CausalContext> acknowledgements) =>
        activePeers.Count > 0 && activePeers.All(peer =>
            acknowledgements.TryGetValue(peer, out var context) && context.Contiguous(removal.Origin) >= removal.Seq);

    // Actor receipts can resume in a different order from their commits. Never regress the cache.
    internal void Publish(IEnumerable<Position> positions)
    {
        lock (_gate)
        {
            foreach (var position in positions)
            {
                var origin = position.Cursor.Origin;
                if (!_committed.TryGetValue(origin, out var prior) ||
                    position.Cursor.ContiguousSeq > prior.Cursor.ContiguousSeq)
                    _committed[origin] = position;
            }
        }
    }

    internal Position[] ReadAll(IWriteUnit unit)
    {
        using var command = unit.Command("""
            SELECT origin_peer_id, origin_incarnation, contiguous_seq, max_seen_seq, updated_at_ms
            FROM peer_cursors WHERE peer_id = $local ORDER BY origin_peer_id, origin_incarnation
            """, ("$local", local.PeerId.Value));
        using var reader = command.ExecuteReader();
        List<Position> positions = [];
        while (reader.Read())
        {
            PeerIncarnation origin = new(new(reader.GetString(0)), new(reader.GetString(1)));
            positions.Add(new(new(origin, reader.GetInt64(2)), reader.GetInt64(3), reader.GetInt64(4)));
        }
        return [.. positions];
    }

    internal Position Read(IWriteUnit unit, PeerIncarnation origin)
    {
        using var command = unit.Command("""
            SELECT contiguous_seq, max_seen_seq, updated_at_ms FROM peer_cursors
            WHERE peer_id = $local AND origin_peer_id = $peer AND origin_incarnation = $inc
            """, ("$local", local.PeerId.Value), ("$peer", origin.PeerId.Value), ("$inc", origin.Incarnation.Value));
        using var reader = command.ExecuteReader();
        return reader.Read()
            ? new(new(origin, reader.GetInt64(0)), reader.GetInt64(1), reader.GetInt64(2))
            : new(new(origin, 0), 0, 0);
    }

    internal Position Advance(IWriteUnit unit, Position prior, long maxSeen, long now,
        long snapshotPrefix = 0, long? generation = null)
    {
        var origin = prior.Cursor.Origin;
        long prefix = Math.Max(prior.Cursor.ContiguousSeq, snapshotPrefix);
        maxSeen = Math.Max(Math.Max(maxSeen, prior.MaxSeen), prefix);
        if (prefix < maxSeen)
        {
            using var command = unit.Command("""
                SELECT seq FROM oplog WHERE origin_peer_id = $peer AND incarnation = $inc
                  AND seq > $prefix AND quarantined = 0 ORDER BY seq
                """, ("$peer", origin.PeerId.Value), ("$inc", origin.Incarnation.Value), ("$prefix", prefix));
            using var reader = command.ExecuteReader();
            while (reader.Read() && reader.GetInt64(0) - 1 == prefix)
                prefix++;
        }

        long updated = prefix > prior.Cursor.ContiguousSeq ? now : prior.UpdatedAtMs;
        unit.Execute("""
            INSERT INTO peer_cursors(peer_id, origin_peer_id, origin_incarnation, contiguous_seq,
                max_seen_seq, snapshot_generation, updated_at_ms)
            VALUES ($local, $peer, $inc, $prefix, $seen, $generation, $updated)
            ON CONFLICT(peer_id, origin_peer_id, origin_incarnation) DO UPDATE SET
                contiguous_seq = excluded.contiguous_seq, max_seen_seq = excluded.max_seen_seq,
                snapshot_generation = coalesce(excluded.snapshot_generation, snapshot_generation),
                updated_at_ms = excluded.updated_at_ms
            """, ("$local", local.PeerId.Value), ("$peer", origin.PeerId.Value), ("$inc", origin.Incarnation.Value),
            ("$prefix", prefix), ("$seen", maxSeen), ("$generation", generation), ("$updated", updated));
        return new(new(origin, prefix), maxSeen, updated);
    }
}
