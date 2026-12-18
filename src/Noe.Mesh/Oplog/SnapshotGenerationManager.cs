using System.Collections.Immutable;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Mesh.Crdt;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Mesh.Oplog;

public sealed class SnapshotGenerationManager(SqliteOplogStore store)
{
    /// <summary>
    /// For a quiescent writer, supply a consistent image including causal metadata and tombstones.
    /// Use the capture overload when edits may be concurrent.
    /// </summary>
    public ValueTask<OplogSnapshotMeta> CreateSnapshotGenerationAsync(ReadOnlyMemory<byte> statePayload,
        Sha256Digest stateDigest, CancellationToken ct = default)
    {
        byte[] body = statePayload.ToArray();
        if (Sha256Digest.Compute(body) != stateDigest)
            throw new InvalidDataException("Snapshot digest mismatch.");
        return store.ExecuteAsync((unit, _) => ValueTask.FromResult(Create(unit, body, stateDigest)), ct);
    }

    /// <summary>Capture live state and its contiguous vector in the same writer transaction.</summary>
    public ValueTask<OplogSnapshotMeta> CreateSnapshotGenerationAsync(
        Func<IWriteUnit, CancellationToken, ValueTask<ReadOnlyMemory<byte>>> capture, CancellationToken ct = default) =>
        store.ExecuteAsync(async (unit, token) =>
        {
            byte[] body = (await capture(unit, token)).ToArray();
            return Create(unit, body, Sha256Digest.Compute(body));
        }, ct);

    private OplogSnapshotMeta Create(IWriteUnit unit, byte[] body, Sha256Digest digest)
    {
        long generation = checked((Latest(unit)?.Generation ?? 0) + 1);
        var cursors = store.Cursors.ReadAll(unit).Select(p => p.Cursor).ToImmutableArray();
        OplogSnapshotMeta meta = new(SnapshotId.New(), generation, digest, cursors);
        Save(unit, meta, body, store.Local.PeerId, store.Now);
        return meta;
    }

    internal static void Save(IWriteUnit unit, OplogSnapshotMeta meta, byte[] body, PeerId peer, long now)
    {
        unit.Execute("""
            INSERT INTO oplog_snapshot_bodies(digest, body) VALUES ($digest, $body)
            ON CONFLICT(digest) DO UPDATE SET body = excluded.body WHERE body <> excluded.body
            """, ("$digest", meta.Digest.Value), ("$body", body));
        unit.Execute("""
            INSERT INTO snapshot_generations(generation, snapshot_id, digest, watermarks_json, storage_ref,
                size_bytes, created_by_peer_id, created_at_ms)
            VALUES ($generation, $id, $digest, $marks, $ref, $size, $peer, $now)
            """, ("$generation", meta.Generation), ("$id", meta.SnapshotId.Value), ("$digest", meta.Digest.Value),
            ("$marks", JsonSerializer.Serialize(meta.Watermarks, NoeJsonConventions.Options)),
            ("$ref", $"oplog_snapshot_bodies/{meta.Digest.Value}"), ("$size", body.Length),
            ("$peer", peer.Value), ("$now", now));
        unit.RegisterPostCommitTopic(SqliteOplogStore.Changed);
    }

    public ValueTask<OplogSnapshotMeta?> GetLatestAsync(CancellationToken ct = default) =>
        store.ExecuteAsync((unit, _) => ValueTask.FromResult(Latest(unit)), ct);

    internal static OplogSnapshotMeta? Latest(IWriteUnit unit) => Find(unit, null);

    internal static OplogSnapshotMeta? Find(IWriteUnit unit, SnapshotId? id)
    {
        using var command = unit.Command("""
            SELECT snapshot_id, generation, digest, watermarks_json FROM snapshot_generations
            WHERE $id IS NULL OR snapshot_id = $id ORDER BY generation DESC LIMIT 1
            """, ("$id", id?.Value));
        using var reader = command.ExecuteReader();
        if (!reader.Read())
            return null;
        return new(new(reader.GetString(0)), reader.GetInt64(1), new(reader.GetString(2)),
            JsonSerializer.Deserialize<ImmutableArray<PeerCursor>>(reader.GetString(3), NoeJsonConventions.Options));
    }

    public ValueTask<Stream> OpenReadAsync(SnapshotId snapshotId, CancellationToken ct = default) =>
        store.ExecuteAsync((unit, _) => ValueTask.FromResult<Stream>(
            new MemoryStream(ReadBody(unit, snapshotId), writable: false)), ct);

    private static byte[] ReadBody(IWriteUnit unit, SnapshotId snapshotId)
    {
        using var command = unit.Command("""
            SELECT digest, body FROM snapshot_generations JOIN oplog_snapshot_bodies USING(digest) WHERE snapshot_id = $id
            """, ("$id", snapshotId.Value));
        using var reader = command.ExecuteReader();
        if (!reader.Read())
            throw new KeyNotFoundException($"Missing snapshot {snapshotId}.");
        var body = (byte[])reader.GetValue(1);
        if (Sha256Digest.Compute(body).Value != reader.GetString(0))
            throw new InvalidDataException("Corrupt snapshot body.");
        return body;
    }

    public ValueTask<CausalContext> GetCompactionWatermarkAsync(CancellationToken ct = default) =>
        store.ExecuteAsync((unit, _) => ValueTask.FromResult(new CausalContext(Floors(unit), [])), ct);

    internal static PeerCursor[] Floors(IWriteUnit unit)
    {
        using var command = unit.Command("SELECT origin_peer_id, incarnation, seq FROM oplog_compaction");
        using var reader = command.ExecuteReader();
        List<PeerCursor> result = [];
        while (reader.Read())
            result.Add(new(new(new(reader.GetString(0)), new(reader.GetString(1))), reader.GetInt64(2)));
        return [.. result];
    }

    internal static long Floor(IWriteUnit unit, PeerIncarnation origin)
    {
        using var command = unit.Command("""
            SELECT seq FROM oplog_compaction WHERE origin_peer_id = $peer AND incarnation = $inc
            """, ("$peer", origin.PeerId.Value), ("$inc", origin.Incarnation.Value));
        return (long?)command.ExecuteScalar() ?? 0;
    }

    public ValueTask<int> CompactBelowWatermarkAsync(SnapshotId snapshotGenId, CancellationToken ct = default) =>
        store.ExecuteAsync((unit, _) =>
        {
            var latest = Latest(unit) ?? throw new KeyNotFoundException("No snapshot available.");
            var meta = snapshotGenId == latest.SnapshotId ? latest :
                Find(unit, snapshotGenId) ?? throw new KeyNotFoundException($"Unknown snapshot {snapshotGenId}.");
            // An installed generation can be newer yet omit rebased local edits covered by an
            // older image. Never prune work that the image served to stale peers cannot restore.
            if (meta.RequiresInstall(latest.Watermarks))
                throw new InvalidOperationException("Latest snapshot does not cover the requested compaction range.");
            ReadBody(unit, latest.SnapshotId);
            return ValueTask.FromResult(Compact(unit, meta, store.Now));
        }, ct);

    internal static int Compact(IWriteUnit unit, OplogSnapshotMeta meta, long now)
    {
        unit.Execute("DELETE FROM oplog_sync_leases WHERE expires_at_ms <= $now", ("$now", now));
        int removed = 0;
        foreach (var (origin, seq) in meta.Watermarks)
        {
            string peer = origin.PeerId.Value;
            string inc = origin.Incarnation.Value;
            unit.Execute("""
                INSERT INTO oplog_compaction(origin_peer_id, incarnation, seq) VALUES ($peer, $inc, $seq)
                ON CONFLICT(origin_peer_id, incarnation) DO UPDATE SET seq = max(seq, excluded.seq)
                """, ("$peer", peer), ("$inc", inc), ("$seq", seq));
            removed += unit.Execute("""
                DELETE FROM oplog WHERE origin_peer_id = $peer AND incarnation = $inc AND seq <= $seq
                  AND NOT EXISTS (
                    SELECT 1 FROM oplog_sync_leases AS lease
                    WHERE lease.origin_peer_id = $peer AND lease.incarnation = $inc
                      AND oplog.seq > lease.after_seq AND oplog.seq <= lease.through_seq)
                """, ("$peer", peer), ("$inc", inc), ("$seq", seq));
        }
        unit.RegisterPostCommitTopic(SqliteOplogStore.Changed);
        return removed;
    }

    /// <summary>Pin (after, throughSeq] for an in-progress sync before another generation can prune it.</summary>
    public ValueTask<OplogSyncLease> AcquireSyncLeaseAsync(PeerCursor after, long throughSeq, TimeSpan duration,
        CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfLessThanOrEqual(throughSeq, after.ContiguousSeq);
        ArgumentOutOfRangeException.ThrowIfLessThan(duration, TimeSpan.FromMilliseconds(1));
        return store.ExecuteAsync((unit, _) =>
        {
            var origin = after.Origin;
            if (after.ContiguousSeq < Floor(unit, origin) || throughSeq > store.Cursors.Read(unit, origin).Cursor.ContiguousSeq)
                throw new InvalidOperationException("The requested range is outside retained contiguous history.");
            string id = Guid.NewGuid().ToString("N");
            unit.Execute("""
                INSERT INTO oplog_sync_leases(lease_id, origin_peer_id, incarnation, after_seq, through_seq, expires_at_ms)
                VALUES ($id, $peer, $inc, $after, $through, $expires)
                """, ("$id", id), ("$peer", origin.PeerId.Value), ("$inc", origin.Incarnation.Value),
                ("$after", after.ContiguousSeq), ("$through", throughSeq),
                ("$expires", checked(store.Now + (long)duration.TotalMilliseconds)));
            return ValueTask.FromResult(new OplogSyncLease(store, id, after, throughSeq));
        }, ct);
    }
}
