using System.Collections.Immutable;
using System.Text.Json;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Mesh.Oplog;

/// <summary>Replace replicated state, including causal metadata, using only this transaction.</summary>
public interface ISnapshotStateApplier
{
    ValueTask ApplyAsync(IWriteUnit unit, ReadOnlyMemory<byte> statePayload, CancellationToken ct);
}

public interface IOplogDeltaReplayer
{
    /// <summary>
    /// Merge the original dot and clock in the supplied transaction. Return false without mutations
    /// for a semantic conflict. Throw on operational failure to roll back the entire transaction.
    /// </summary>
    ValueTask<bool> ReplayAsync(IWriteUnit unit, OplogEntry entry, CancellationToken ct);
}

public sealed class SnapshotInstaller(SqliteOplogStore store, ISnapshotStateApplier applier, IOplogDeltaReplayer replayer)
    : IOplogSnapshotSync
{
    private readonly SnapshotGenerationManager _generations = new(store);

    public ValueTask<OplogSnapshotMeta?> GetLatestAsync(CancellationToken ct = default) =>
        _generations.GetLatestAsync(ct);

    public ValueTask<Stream> OpenReadAsync(SnapshotId snapshotId, CancellationToken ct = default) =>
        _generations.OpenReadAsync(snapshotId, ct);

    public async ValueTask<NoeResult<SnapshotInstallResult>> InstallAsync(OplogSnapshotMeta snapshot, Stream content,
        CancellationToken ct = default)
    {
        if (snapshot.SnapshotId.Value.Length == 0 || snapshot.Watermarks.IsDefault ||
            snapshot.Watermarks.Any(c => c?.Origin is null || c.Origin.PeerId.Value.Length == 0 ||
                c.Origin.Incarnation.Value.Length == 0) ||
            snapshot.Watermarks.DistinctBy(c => c.Origin).Count() != snapshot.Watermarks.Length)
            return NoeResult<SnapshotInstallResult>.Failure(NoeErrorCode.ValidationFailed, "Invalid snapshot metadata.");

        // Finish all network I/O before entering the single writer.
        using var buffer = new MemoryStream();
        await content.CopyToAsync(buffer, ct);
        byte[] body = buffer.ToArray();
        if (Sha256Digest.Compute(body) != snapshot.Digest)
            return NoeResult<SnapshotInstallResult>.Failure(NoeErrorCode.ValidationFailed, "Snapshot digest mismatch.");

        var marks = snapshot.Watermarks.ToDictionary(c => c.Origin, c => c.ContiguousSeq);
        var (result, positions) = await store.ExecuteAsync<(NoeResult<SnapshotInstallResult>, PeerCursorTracker.Position[])>(
            async (unit, token) =>
            {
                var latest = SnapshotGenerationManager.Latest(unit);
                if (SnapshotGenerationManager.Find(unit, snapshot.SnapshotId) is not null ||
                    (latest is not null && !snapshot.RequiresInstall(latest.Watermarks) && snapshot.Generation <= latest.Generation))
                    return (NoeResult<SnapshotInstallResult>.Failure(NoeErrorCode.StaleEpoch, "Snapshot is not newer."), []);

                // A replacement image cannot omit history that is already unavailable for replay.
                if (SnapshotGenerationManager.Floors(unit).Any(c => marks.GetValueOrDefault(c.Origin) < c.ContiguousSeq))
                    return (NoeResult<SnapshotInstallResult>.Failure(NoeErrorCode.Conflict,
                        "Snapshot predates compacted history."), []);

                // Remote peers number generations independently; allocate a strictly greater local
                // generation while preserving the incoming generation when it already leads.
                long localGeneration = checked(Math.Max((latest?.Generation ?? 0) + 1, snapshot.Generation));
                var localSnapshot = new OplogSnapshotMeta(snapshot.SnapshotId, localGeneration, snapshot.Digest, snapshot.Watermarks);

                long now = store.Now;
                var prior = store.Cursors.ReadAll(unit).ToDictionary(p => p.Cursor.Origin);
                List<OplogEntry> preserved = [];
                // Keep all applied work absent from the image, including locally authored edits
                // and any other origin this peer has seen ahead of the snapshot producer.
                foreach (var origin in prior.Keys.Union(marks.Keys))
                {
                    var position = prior.GetValueOrDefault(origin) ?? new(new(origin, 0), 0, 0);
                    long covered = marks.GetValueOrDefault(origin);
                    if (covered > position.Cursor.ContiguousSeq)
                        position = store.Cursors.Advance(unit, position, position.MaxSeen, now, covered, localGeneration);
                    preserved.AddRange(OplogRows.ReadRange(unit, new(origin, covered), position.Cursor.ContiguousSeq));
                }

                await applier.ApplyAsync(unit, body, token);
                var conflicts = ImmutableArray.CreateBuilder<OplogDot>();
                foreach (var delta in preserved.OrderBy(e => e.Hlc).ThenBy(e => e.Dot.Origin.PeerId)
                    .ThenBy(e => e.Dot.Origin.Incarnation).ThenBy(e => e.Dot.Seq))
                {
                    token.ThrowIfCancellationRequested();
                    if (await replayer.ReplayAsync(unit, delta, token))
                        continue;

                    conflicts.Add(delta.Dot);
                    unit.Execute("""
                        INSERT INTO oplog_rebase_conflicts(generation, origin_peer_id, incarnation, seq, entry_json)
                        VALUES ($generation, $peer, $inc, $seq, $json)
                        """, ("$generation", localGeneration), ("$peer", delta.Dot.Origin.PeerId.Value),
                        ("$inc", delta.Dot.Origin.Incarnation.Value), ("$seq", delta.Dot.Seq),
                        ("$json", JsonSerializer.Serialize(delta, NoeJsonConventions.Options)));
                }

                token.ThrowIfCancellationRequested();
                SnapshotGenerationManager.Save(unit, localSnapshot, body, store.Local.PeerId, now);
                SnapshotGenerationManager.Compact(unit, localSnapshot, now);
                var updated = store.Cursors.ReadAll(unit);
                var installed = new SnapshotInstallResult([.. updated.Select(p => p.Cursor)], conflicts.ToImmutable());
                return (NoeResult<SnapshotInstallResult>.Success(installed), updated);
            }, ct);
        store.Cursors.Publish(positions);
        return result;
    }
}
