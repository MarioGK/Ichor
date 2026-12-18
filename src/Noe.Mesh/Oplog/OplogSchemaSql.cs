using System.Data.Common;
using Noe.Abstractions.Queues;

namespace Noe.Mesh.Oplog;

public static class OplogSchemaSql
{
    // The first three tables also belong to the D01 main database model.
    public const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS oplog (
            origin_peer_id TEXT NOT NULL, incarnation TEXT NOT NULL, seq INTEGER NOT NULL CHECK (seq > 0),
            hlc TEXT NOT NULL, hlc_physical_ms INTEGER NOT NULL,
            entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
            op_kind TEXT NOT NULL, consistency_class TEXT NOT NULL,
            mutation_json TEXT NOT NULL, mutation_digest TEXT NOT NULL,
            owner_thread_id TEXT, owner_peer_id TEXT, owner_epoch INTEGER,
            quarantined INTEGER NOT NULL, received_at_ms INTEGER NOT NULL,
            PRIMARY KEY (origin_peer_id, incarnation, seq)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_oplog_entity ON oplog(entity_type, entity_id, hlc);
        CREATE INDEX IF NOT EXISTS ix_oplog_hlc ON oplog(hlc);
        CREATE INDEX IF NOT EXISTS ix_oplog_quarantined ON oplog(received_at_ms) WHERE quarantined = 1;

        CREATE TABLE IF NOT EXISTS peer_cursors (
            peer_id TEXT NOT NULL, origin_peer_id TEXT NOT NULL, origin_incarnation TEXT NOT NULL,
            contiguous_seq INTEGER NOT NULL CHECK (contiguous_seq >= 0),
            max_seen_seq INTEGER NOT NULL CHECK (max_seen_seq >= contiguous_seq),
            snapshot_generation INTEGER, updated_at_ms INTEGER NOT NULL,
            PRIMARY KEY (peer_id, origin_peer_id, origin_incarnation)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_peer_cursors_origin
            ON peer_cursors(origin_peer_id, origin_incarnation, contiguous_seq);

        CREATE TABLE IF NOT EXISTS snapshot_generations (
            generation INTEGER PRIMARY KEY CHECK (generation > 0),
            snapshot_id TEXT NOT NULL, digest TEXT NOT NULL, watermarks_json TEXT NOT NULL,
            storage_ref TEXT NOT NULL, size_bytes INTEGER NOT NULL,
            created_by_peer_id TEXT NOT NULL, created_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_snapshot_generations_snapshot_id ON snapshot_generations(snapshot_id);

        CREATE TABLE IF NOT EXISTS oplog_snapshot_bodies (
            digest TEXT PRIMARY KEY, body BLOB NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS oplog_compaction (
            origin_peer_id TEXT NOT NULL, incarnation TEXT NOT NULL, seq INTEGER NOT NULL,
            PRIMARY KEY (origin_peer_id, incarnation)
        ) STRICT, WITHOUT ROWID;

        -- Keep immutable fingerprints even after the corresponding payload has been compacted.
        CREATE TABLE IF NOT EXISTS oplog_receipts (
            origin_peer_id TEXT NOT NULL, incarnation TEXT NOT NULL, seq INTEGER NOT NULL, digest BLOB NOT NULL,
            PRIMARY KEY (origin_peer_id, incarnation, seq)
        ) STRICT, WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS oplog_sync_leases (
            lease_id TEXT PRIMARY KEY, origin_peer_id TEXT NOT NULL, incarnation TEXT NOT NULL,
            after_seq INTEGER NOT NULL, through_seq INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_oplog_sync_leases_origin ON oplog_sync_leases(origin_peer_id, incarnation);

        CREATE TABLE IF NOT EXISTS oplog_rebase_conflicts (
            generation INTEGER NOT NULL, origin_peer_id TEXT NOT NULL, incarnation TEXT NOT NULL,
            seq INTEGER NOT NULL, entry_json TEXT NOT NULL,
            PRIMARY KEY (generation, origin_peer_id, incarnation, seq)
        ) STRICT, WITHOUT ROWID;
        """;

    internal static DbCommand Command(this IWriteUnit unit, string sql,
        params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }

    internal static int Execute(this IWriteUnit unit, string sql, params ReadOnlySpan<(string, object?)> args)
    {
        using var command = unit.Command(sql, args);
        return command.ExecuteNonQuery();
    }
}
