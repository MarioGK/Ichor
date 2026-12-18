namespace Noe.Authority.ModeA;

public static class ModeAAuthoritySchemaSql
{
    public const string Create = """
        CREATE TABLE IF NOT EXISTS authority_terms (
            term INTEGER PRIMARY KEY,
            mode TEXT NOT NULL CHECK (mode IN ('anchor_authoritative', 'quorum')),
            authority_peer_id TEXT NOT NULL,
            start_log_index INTEGER NOT NULL,
            reason TEXT NOT NULL CHECK (reason IN ('bootstrap', 'transfer', 'recover', 'election')),
            step_up_request_id TEXT,
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_authority_terms_open ON authority_terms(term) WHERE ended_at_ms IS NULL;
        CREATE INDEX IF NOT EXISTS ix_authority_terms_peer ON authority_terms(authority_peer_id, term);

        CREATE TABLE IF NOT EXISTS authority_log (
            log_index INTEGER PRIMARY KEY,
            term INTEGER NOT NULL,
            authority_peer_id TEXT NOT NULL,
            command_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            payload_json TEXT NOT NULL,
            owner_thread_id TEXT,
            owner_peer_id TEXT,
            owner_epoch INTEGER,
            committed_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_authority_log_term ON authority_log(term, log_index);
        CREATE UNIQUE INDEX IF NOT EXISTS ux_authority_log_command_id ON authority_log(command_id);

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
