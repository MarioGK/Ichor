using System.Data;
using System.Data.Common;

namespace Noe.Queues.Engine;

public static class QueueSchemaSql
{
    public const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS queue_items (
          id               INTEGER PRIMARY KEY,
          seq              INTEGER NOT NULL,
          queue_name       TEXT    NOT NULL,
          lane             TEXT    NOT NULL DEFAULT 'default',
          priority         INTEGER NOT NULL DEFAULT 0,
          status           TEXT    NOT NULL DEFAULT 'ready'
                           CHECK (status IN ('ready','leased','done','dead','cancelled')),
          ordering_key     TEXT,
          idempotency_key  TEXT,
          payload_json     TEXT    NOT NULL,
          payload_digest   BLOB    NOT NULL,
          visible_at_ms    INTEGER NOT NULL,
          lease_owner      TEXT,
          lease_token      INTEGER,
          lease_expires_ms INTEGER,
          attempts         INTEGER NOT NULL DEFAULT 0,
          max_attempts     INTEGER NOT NULL DEFAULT 8,
          last_error       TEXT,
          authority_term   INTEGER NOT NULL DEFAULT 0,
          actor_user_id    TEXT,
          run_as           TEXT,
          correlation_id   TEXT,
          created_at_ms    INTEGER NOT NULL,
          updated_at_ms    INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS ix_queue_dispatch ON queue_items
          (queue_name, lane, priority DESC, seq, visible_at_ms, ordering_key)
          WHERE status = 'ready';

        CREATE INDEX IF NOT EXISTS ix_queue_leased ON queue_items
          (queue_name, ordering_key)
          WHERE status = 'leased' AND ordering_key IS NOT NULL;

        CREATE INDEX IF NOT EXISTS ix_queue_group_head ON queue_items
          (queue_name, ordering_key, seq)
          WHERE ordering_key IS NOT NULL AND status IN ('ready','leased');

        CREATE INDEX IF NOT EXISTS ix_queue_lease_expiry ON queue_items
          (lease_expires_ms)
          WHERE status = 'leased';

        CREATE UNIQUE INDEX IF NOT EXISTS ux_queue_idem ON queue_items
          (queue_name, idempotency_key)
          WHERE idempotency_key IS NOT NULL;

        CREATE TABLE IF NOT EXISTS dedupe_receipts (
          scope          TEXT    NOT NULL,
          key            TEXT    NOT NULL,
          payload_digest BLOB    NOT NULL,
          outcome        TEXT    NOT NULL,
          result_ref     TEXT,
          created_at_ms  INTEGER NOT NULL,
          expires_at_ms  INTEGER NOT NULL,
          PRIMARY KEY (scope, key)
        ) STRICT, WITHOUT ROWID;

        """;
}

public static class QueueSchemaInitializer
{
    public static async ValueTask InitializeAsync(DbConnection conn, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(conn);

        if (conn.State != ConnectionState.Open)
        {
            await conn.OpenAsync(ct).ConfigureAwait(false);
        }

        await using var command = conn.CreateCommand();
        command.CommandText = QueueSchemaSql.SchemaSql;
        await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public static async ValueTask InitializeAsync(DbConnection conn, DbTransaction transaction, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(conn);
        ArgumentNullException.ThrowIfNull(transaction);

        await using var command = conn.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = QueueSchemaSql.SchemaSql;
        await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }
}
