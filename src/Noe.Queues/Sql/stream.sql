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
