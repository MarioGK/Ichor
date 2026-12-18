using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Mesh.Crdt;
using Noe.Primitives;

namespace Noe.Mesh.Oplog;

public class SqliteOplogStore(
    ISqliteWriteExecutor writer,
    PeerIncarnation local,
    PeerIncarnationTracker incarnations,
    TimeProvider? timeProvider = null,
    IOplogDeltaReplayer? replayer = null) : IOplogStore
{
    public static TopicKey Changed { get; } = new("replication:oplog");
    public PeerCursorTracker Cursors { get; } = new(local, timeProvider);
    internal PeerIncarnation Local => local;
    internal long Now => (timeProvider ?? TimeProvider.System).GetUtcNow().ToUnixTimeMilliseconds();
    private volatile bool _initialized;

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        if (_initialized)
            return;
        var positions = await writer.ExecuteAsync((unit, _) =>
        {
            unit.Execute(OplogSchemaSql.SchemaSql);
            return ValueTask.FromResult(Cursors.ReadAll(unit));
        }, ct);
        Cursors.Publish(positions);
        _initialized = true;
    }

    internal async ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
        CancellationToken ct)
    {
        await InitializeAsync(ct);
        return await writer.ExecuteAsync(operation, ct);
    }

    public ValueTask<IReadOnlyList<PeerCursor>> GetCursorsAsync(CancellationToken ct = default) =>
        ExecuteAsync((unit, _) => ValueTask.FromResult<IReadOnlyList<PeerCursor>>(
            Cursors.ReadAll(unit).Select(p => p.Cursor).ToArray()), ct);

    public ValueTask<OplogPage> ReadPageAsync(PeerCursor after, int limit, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(limit);
        return ExecuteAsync((unit, _) =>
        {
            // Compaction cannot interleave between checking the floor and reading the rows.
            if (after.ContiguousSeq < SnapshotGenerationManager.Floor(unit, after.Origin))
            {
                var latest = SnapshotGenerationManager.Latest(unit)
                    ?? throw new InvalidDataException("Compacted history has no snapshot.");
                return ValueTask.FromResult(new OplogPage([], latest));
            }
            var through = Cursors.Read(unit, after.Origin).Cursor.ContiguousSeq;
            return ValueTask.FromResult(new OplogPage(OplogRows.ReadRange(unit, after, through, limit)));
        }, ct);
    }

    /// <summary>Author the next sequence or retry a previous append. Only replication may buffer gaps.</summary>
    public ValueTask<NoeResult<PeerCursor>> AppendAsync(OplogEntry entry, CancellationToken ct = default) =>
        WriteAsync(entry.Dot.Origin, [entry], append: true, ct);

    public ValueTask<NoeResult<PeerCursor>> ApplyAsync(PeerIncarnation origin, IReadOnlyList<OplogEntry> entries,
        CancellationToken ct = default) => WriteAsync(origin, entries, append: false, ct);

    private async ValueTask<NoeResult<PeerCursor>> WriteAsync(PeerIncarnation origin, IReadOnlyList<OplogEntry> entries,
        bool append, CancellationToken ct)
    {
        var batch = entries.ToArray();
        if (batch.Any(e => e.Dot.Origin != origin))
            return NoeResult<PeerCursor>.Failure(NoeErrorCode.ValidationFailed, "Mixed oplog origins.");

        var (result, position) = await ExecuteAsync<(NoeResult<PeerCursor>, PeerCursorTracker.Position?)>(
            async (unit, token) =>
            {
                if (incarnations.Highest(origin.PeerId)?.Origin != origin)
                    return (NoeResult<PeerCursor>.Failure(NoeErrorCode.StaleEpoch, "Unregistered or stale incarnation."), null);

                var prior = Cursors.Read(unit, origin);
                if (append && batch[0].Dot.Seq - 1 > prior.Cursor.ContiguousSeq)
                    return (NoeResult<PeerCursor>.Failure(NoeErrorCode.Conflict, "Append would leave a sequence gap."), null);

                long now = Now;
                long maxSeen = prior.MaxSeen;
                bool changed = false, held = false;
                foreach (var entry in batch)
                {
                    token.ThrowIfCancellationRequested();
                    var outcome = OplogRows.Put(unit, entry, prior.Cursor.ContiguousSeq, now);
                    maxSeen = Math.Max(maxSeen, entry.Dot.Seq);
                    held |= outcome == OplogRows.Outcome.Quarantined;
                    changed |= outcome != OplogRows.Outcome.Duplicate;
                }
                if (!changed)
                    return (NoeResult<PeerCursor>.Success(prior.Cursor), prior);

                var next = Cursors.Advance(unit, prior, maxSeen, now);
                if (replayer is not null)
                {
                    foreach (var delta in OplogRows.ReadRange(unit, prior.Cursor, next.Cursor.ContiguousSeq))
                    {
                        if (!await replayer.ReplayAsync(unit, delta, token))
                            throw new InvalidOperationException($"Could not apply oplog delta {delta.Dot}.");
                    }
                }

                unit.RegisterPostCommitTopic(Changed);
                return (held
                    ? NoeResult<PeerCursor>.Failure(NoeErrorCode.ClockSkewQuarantined, "Future oplog clock quarantined.")
                    : NoeResult<PeerCursor>.Success(next.Cursor), next);
            }, ct);
        if (position is not null)
            Cursors.Publish([position]);
        return result;
    }
}
