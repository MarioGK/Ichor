using Noe.Contracts.Mesh;

namespace Noe.Mesh.Oplog;

public sealed class OplogSyncLease : IAsyncDisposable
{
    private readonly SqliteOplogStore _store;
    private readonly string _id;
    private readonly PeerCursor _after;
    private readonly long _through;

    internal OplogSyncLease(SqliteOplogStore store, string id, PeerCursor after, long through) =>
        (_store, _id, _after, _through) = (store, id, after, through);

    public ValueTask<OplogPage> ReadPageAsync(long afterSeq, int limit, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(afterSeq, _after.ContiguousSeq);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(limit);
        return _store.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Command("""
                SELECT 1 FROM oplog_sync_leases WHERE lease_id = $id AND expires_at_ms > $now
                """, ("$id", _id), ("$now", _store.Now));
            if (command.ExecuteScalar() is null)
                throw new InvalidOperationException("The sync lease has expired or was released.");
            var entries = OplogRows.ReadRange(unit, new(_after.Origin, afterSeq), _through, limit);
            return ValueTask.FromResult(new OplogPage(entries));
        }, ct);
    }

    public async ValueTask DisposeAsync() =>
        await _store.ExecuteAsync((unit, _) => ValueTask.FromResult(
            unit.Execute("DELETE FROM oplog_sync_leases WHERE lease_id = $id", ("$id", _id))), CancellationToken.None);
}
