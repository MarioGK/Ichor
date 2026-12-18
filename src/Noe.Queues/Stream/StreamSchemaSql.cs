using System.Data;
using System.Data.Common;

namespace Noe.Queues.Stream;

/// <summary>
/// Authoritative DDL statements for <c>noe-stream.db</c> and the <c>ui_outbox</c> table in <c>noe.db</c>.
/// <see cref="StreamDbSql"/> is kept verbatim-identical to <c>src/Noe.Queues/Sql/stream.sql</c>.
/// </summary>
public static class StreamSchemaSql
{
    public const string RetentionFloorMetaKey = "retention_floor";
    public const string MainSourceDbName = "noe";

    public const string StreamDbSql =
        """
        CREATE TABLE IF NOT EXISTS stream_events (
          stream_seq     INTEGER PRIMARY KEY AUTOINCREMENT,
          topic          TEXT    NOT NULL,
          workspace_id   TEXT    NOT NULL,
          project_id     TEXT,
          thread_id      TEXT,
          kind           TEXT    NOT NULL,
          payload_json   TEXT    NOT NULL,
          source_db      TEXT,
          source_rev     INTEGER,
          revision       INTEGER,
          created_at_ms  INTEGER NOT NULL
        ) STRICT;

        CREATE INDEX IF NOT EXISTS ix_stream_topic_seq ON stream_events (topic, stream_seq);
        CREATE INDEX IF NOT EXISTS ix_stream_ws_seq    ON stream_events (workspace_id, stream_seq);
        CREATE INDEX IF NOT EXISTS ix_stream_created   ON stream_events (created_at_ms);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_stream_source ON stream_events (source_db, source_rev) WHERE source_rev IS NOT NULL;

        CREATE TABLE IF NOT EXISTS stream_meta (
          key   TEXT    PRIMARY KEY,
          value INTEGER NOT NULL
        ) STRICT, WITHOUT ROWID;

        INSERT OR IGNORE INTO stream_meta (key, value) VALUES ('retention_floor', 0);

        CREATE TABLE IF NOT EXISTS presence (
          workspace_id    TEXT    NOT NULL,
          user_id         TEXT    NOT NULL,
          conn_id         TEXT    NOT NULL,
          project_id      TEXT,
          thread_id       TEXT,
          state           TEXT    NOT NULL CHECK (state IN ('online', 'away', 'typing')),
          typing_until_ms INTEGER,
          last_seen_ms    INTEGER NOT NULL,
          PRIMARY KEY (workspace_id, user_id, conn_id)
        ) STRICT, WITHOUT ROWID;
        """;

    public const string UiOutboxSchemaSql =
        """
        CREATE TABLE IF NOT EXISTS ui_outbox (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          topic           TEXT    NOT NULL,
          workspace_id    TEXT    NOT NULL,
          project_id      TEXT,
          thread_id       TEXT,
          kind            TEXT    NOT NULL,
          payload_json    TEXT    NOT NULL,
          revision        INTEGER,
          created_at_ms   INTEGER NOT NULL,
          projected_at_ms INTEGER
        ) STRICT;

        CREATE INDEX IF NOT EXISTS ix_ui_outbox_pending ON ui_outbox (id) WHERE projected_at_ms IS NULL;
        """;

    public static async ValueTask InitializeStreamDbAsync(DbConnection connection, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(connection);
        if (connection.State != ConnectionState.Open)
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
        }

        await using var command = connection.CreateCommand();
        command.CommandText = StreamDbSql;
        await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }

    public static async ValueTask InitializeUiOutboxAsync(DbConnection connection, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(connection);
        if (connection.State != ConnectionState.Open)
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
        }

        await using var command = connection.CreateCommand();
        command.CommandText = UiOutboxSchemaSql;
        await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
    }
}
