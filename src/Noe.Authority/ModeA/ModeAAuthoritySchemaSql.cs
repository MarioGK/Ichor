namespace Noe.Authority.ModeA;

public static class ModeAAuthoritySchemaSql
{
    public const string Create = """
        CREATE TABLE IF NOT EXISTS authority_terms (
            term_epoch INTEGER PRIMARY KEY,
            holder_peer_id TEXT NOT NULL,
            mode TEXT NOT NULL,
            reason TEXT NOT NULL,
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER
        ) STRICT;

        CREATE UNIQUE INDEX IF NOT EXISTS authority_one_open_term
            ON authority_terms ((1)) WHERE ended_at_ms IS NULL;

        CREATE TABLE IF NOT EXISTS authority_log (
            log_index INTEGER PRIMARY KEY,
            term_epoch INTEGER NOT NULL,
            holder_peer_id TEXT NOT NULL,
            command_id TEXT NOT NULL UNIQUE,
            kind TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            committed_at_ms INTEGER NOT NULL
        ) STRICT;

        CREATE TABLE IF NOT EXISTS pending_authority_commands (
            command_id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            actor_user_id TEXT,
            state TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL,
            last_error TEXT
        ) STRICT;

        CREATE TABLE IF NOT EXISTS authority_local_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        ) STRICT, WITHOUT ROWID;
        """;
}
