namespace Noe.Queues.Stream;

internal static class StreamSqlStatements
{
    public const string InsertStreamEvent =
        """
        INSERT INTO stream_events (
          topic, workspace_id, project_id, thread_id, kind, payload_json,
          source_db, source_rev, revision, created_at_ms
        ) VALUES (
          @topic, @workspace_id, @project_id, @thread_id, @kind, @payload_json,
          @source_db, @source_rev, @revision, @created_at_ms
        )
        ON CONFLICT(source_db, source_rev) WHERE source_rev IS NOT NULL DO NOTHING
        RETURNING stream_seq;
        """;

    public const string SelectExistingSourceSeq =
        """
        SELECT stream_seq
        FROM stream_events
        WHERE source_db = @source_db AND source_rev = @source_rev;
        """;

    public const string SelectRetentionFloor =
        "SELECT value FROM stream_meta WHERE key = 'retention_floor';";

    public const string SelectMaxStreamSeq =
        "SELECT COALESCE(MAX(stream_seq), 0) FROM stream_events;";

    public const string SelectMinStreamSeq =
        "SELECT MIN(stream_seq) FROM stream_events;";

    public const string SelectTailEvents =
        """
        SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
        FROM (
          SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
          FROM stream_events
          ORDER BY stream_seq DESC
          LIMIT @limit
        )
        ORDER BY stream_seq ASC;
        """;

    public const string UpsertRetentionFloor =
        """
        INSERT INTO stream_meta (key, value)
        VALUES ('retention_floor', @floor)
        ON CONFLICT(key) DO UPDATE SET value = MAX(stream_meta.value, excluded.value)
        RETURNING value;
        """;

    // The newest event always stays: after a restart its seq is the stream head that viewers resume from.
    public const string PruneEvents =
        """
        DELETE FROM stream_events
        WHERE stream_seq IN (
          SELECT stream_seq
          FROM stream_events
          WHERE stream_seq <= (SELECT COALESCE(MAX(stream_seq), 0) FROM stream_events) - @max_rows
             OR (created_at_ms < @cutoff_ms
                 AND stream_seq < (SELECT COALESCE(MAX(stream_seq), 0) FROM stream_events))
          ORDER BY stream_seq
          LIMIT @limit
        )
        RETURNING stream_seq;
        """;

    public const string UpsertPresence =
        """
        INSERT INTO presence (
          workspace_id, user_id, conn_id, project_id, thread_id, state, typing_until_ms, last_seen_ms
        ) VALUES (
          @workspace_id, @user_id, @conn_id, @project_id, @thread_id, @state, @typing_until_ms, @last_seen_ms
        )
        ON CONFLICT(workspace_id, user_id, conn_id) DO UPDATE SET
          project_id = excluded.project_id,
          thread_id = excluded.thread_id,
          state = excluded.state,
          typing_until_ms = excluded.typing_until_ms,
          last_seen_ms = excluded.last_seen_ms;
        """;

    public const string DeletePresence =
        """
        DELETE FROM presence
        WHERE workspace_id = @workspace_id AND user_id = @user_id AND conn_id = @conn_id;
        """;

    public const string PrunePresence =
        "DELETE FROM presence WHERE last_seen_ms < @cutoff_ms;";

    public const string ReplayAll =
        """
        SELECT stream_seq, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms
        FROM stream_events
        WHERE workspace_id = @ws AND stream_seq > @after
        ORDER BY stream_seq
        LIMIT @limit;
        """;
}
