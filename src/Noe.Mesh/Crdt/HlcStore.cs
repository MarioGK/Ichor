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
public sealed class SqliteHlcStore : IHlcStore
{
    public const string Schema = """
        CREATE TABLE IF NOT EXISTS hlc_state (
            peer_id TEXT PRIMARY KEY,
            incarnation TEXT NOT NULL,
            physical_ms INTEGER NOT NULL CHECK (physical_ms >= 0),
            logical INTEGER NOT NULL CHECK (logical BETWEEN 0 AND 4294967295),
            updated_at_ms INTEGER NOT NULL
        ) STRICT;
        """;

    private readonly ISqliteWriteExecutor _writer;
    private readonly TimeProvider _timeProvider;
    private readonly string? _defaultIncarnation;

    public SqliteHlcStore(ISqliteWriteExecutor writer)
        : this(writer, timeProvider: null, defaultIncarnation: null)
    {
    }

    public SqliteHlcStore(
        ISqliteWriteExecutor writer,
        TimeProvider? timeProvider = null,
        PeerIncarnationId? defaultIncarnation = null)
    {
        _writer = writer ?? throw new ArgumentNullException(nameof(writer));
        _timeProvider = timeProvider ?? TimeProvider.System;
        _defaultIncarnation = defaultIncarnation?.Value;
    }

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await _writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = Schema;
            return ValueTask.FromResult(command.ExecuteNonQuery());
        }, ct);
    }

    public ValueTask<HlcTimestamp> AdvanceAsync(
        PeerId peer, Func<HlcTimestamp?, HlcTimestamp> advance, CancellationToken ct = default) =>
        _writer.ExecuteAsync((unit, _) =>
        {
            using var selectCommand = (SqliteCommand)unit.Connection.CreateCommand();
            selectCommand.Transaction = (SqliteTransaction)unit.Transaction;
            selectCommand.CommandText = "SELECT physical_ms, logical, incarnation FROM hlc_state WHERE peer_id = $peer";
            selectCommand.Parameters.AddWithValue("$peer", peer.Value);
            HlcTimestamp? previous = null;
            using (var reader = selectCommand.ExecuteReader())
            {
                if (reader.Read())
                {
                    var incarnation = reader.GetString(2);
                    var nodeId = $"{peer.Value}:{incarnation}";
                    previous = new(reader.GetInt64(0), checked((uint)reader.GetInt64(1)), nodeId);
                }
            }

            var next = advance(previous);
            var nextIncarnation = ExtractIncarnation(peer, next.NodeId, _defaultIncarnation);
            var updatedAtMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

            using var upsertCommand = (SqliteCommand)unit.Connection.CreateCommand();
            upsertCommand.Transaction = (SqliteTransaction)unit.Transaction;
            upsertCommand.CommandText = """
                INSERT INTO hlc_state(peer_id, incarnation, physical_ms, logical, updated_at_ms)
                VALUES ($peer, $incarnation, $ms, $logical, $updatedAtMs)
                ON CONFLICT(peer_id) DO UPDATE SET
                    incarnation = excluded.incarnation,
                    physical_ms = excluded.physical_ms,
                    logical = excluded.logical,
                    updated_at_ms = excluded.updated_at_ms
                WHERE (physical_ms, logical) < (excluded.physical_ms, excluded.logical)
                """;
            upsertCommand.Parameters.AddWithValue("$peer", peer.Value);
            upsertCommand.Parameters.AddWithValue("$incarnation", nextIncarnation);
            upsertCommand.Parameters.AddWithValue("$ms", next.PhysicalMs);
            upsertCommand.Parameters.AddWithValue("$logical", (long)next.Logical);
            upsertCommand.Parameters.AddWithValue("$updatedAtMs", updatedAtMs);
            if (upsertCommand.ExecuteNonQuery() != 1)
                throw new InvalidOperationException("The HLC high-water mark must increase.");
            return ValueTask.FromResult(next);
        }, ct);

    private static string ExtractIncarnation(PeerId peer, string nodeId, string? fallback)
    {
        if (!string.IsNullOrEmpty(nodeId))
        {
            var prefix = $"{peer.Value}:";
            if (nodeId.StartsWith(prefix, StringComparison.Ordinal) && nodeId.Length > prefix.Length)
                return nodeId[prefix.Length..];
            return nodeId;
        }

        return !string.IsNullOrEmpty(fallback) ? fallback : string.Empty;
    }
}
