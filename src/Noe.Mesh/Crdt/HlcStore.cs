using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Mesh.Crdt;

/// <summary>Serialize read/advance/write per peer. Publish the result only after commit.</summary>
public interface IHlcStore
{
    ValueTask<HlcTimestamp> AdvanceAsync(
        PeerId peer, Func<HlcTimestamp?, HlcTimestamp> advance, CancellationToken ct = default);
}

public sealed class InMemoryHlcStore : IHlcStore
{
    private readonly Lock _gate = new();
    private readonly Dictionary<PeerId, HlcTimestamp> _marks = [];

    public ValueTask<HlcTimestamp> AdvanceAsync(
        PeerId peer, Func<HlcTimestamp?, HlcTimestamp> advance, CancellationToken ct = default)
    {
        lock (_gate)
        {
            ct.ThrowIfCancellationRequested();
            HlcTimestamp? previous = _marks.TryGetValue(peer, out var mark) ? mark : null;
            var next = advance(previous);
            if (previous is { } prior &&
                (next.PhysicalMs, next.Logical).CompareTo((prior.PhysicalMs, prior.Logical)) <= 0)
                throw new InvalidOperationException("The HLC high-water mark must increase.");
            _marks[peer] = next;
            return ValueTask.FromResult(next);
        }
    }
}

/// <summary>Uses the noe.db single writer, which completes each request after its transaction commits.</summary>
public sealed class SqliteHlcStore(ISqliteWriteExecutor writer) : IHlcStore
{
    public const string Schema = """
        CREATE TABLE IF NOT EXISTS hlc_state (
            peerId TEXT PRIMARY KEY,
            physicalMs INTEGER NOT NULL CHECK (physicalMs >= 0),
            logical INTEGER NOT NULL CHECK (logical BETWEEN 0 AND 4294967295),
            nodeId TEXT NOT NULL
        ) STRICT;
        """;

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = Schema;
            return ValueTask.FromResult(command.ExecuteNonQuery());
        }, ct);
    }

    public ValueTask<HlcTimestamp> AdvanceAsync(
        PeerId peer, Func<HlcTimestamp?, HlcTimestamp> advance, CancellationToken ct = default) =>
        writer.ExecuteAsync((unit, _) =>
        {
            using var command = (SqliteCommand)unit.Connection.CreateCommand();
            command.Transaction = (SqliteTransaction)unit.Transaction;
            command.CommandText = "SELECT physicalMs, logical, nodeId FROM hlc_state WHERE peerId = $peer";
            command.Parameters.AddWithValue("$peer", peer.Value);
            HlcTimestamp? previous = null;
            using (var reader = command.ExecuteReader())
            {
                if (reader.Read())
                    previous = new(reader.GetInt64(0), checked((uint)reader.GetInt64(1)), reader.GetString(2));
            }

            var next = advance(previous);
            command.CommandText = """
                INSERT INTO hlc_state(peerId, physicalMs, logical, nodeId) VALUES ($peer, $ms, $logical, $node)
                ON CONFLICT(peerId) DO UPDATE SET
                    physicalMs = excluded.physicalMs, logical = excluded.logical, nodeId = excluded.nodeId
                WHERE (physicalMs, logical) < (excluded.physicalMs, excluded.logical)
                """;
            command.Parameters.AddWithValue("$ms", next.PhysicalMs);
            command.Parameters.AddWithValue("$logical", (long)next.Logical);
            command.Parameters.AddWithValue("$node", next.NodeId);
            if (command.ExecuteNonQuery() != 1)
                throw new InvalidOperationException("The HLC high-water mark must increase.");
            return ValueTask.FromResult(next);
        }, ct);
}
