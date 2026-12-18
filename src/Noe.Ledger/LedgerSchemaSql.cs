namespace Noe.Ledger;

public static class LedgerSchemaSql
{
    public const string Create = """
        CREATE TABLE IF NOT EXISTS effects (
            effect_id TEXT PRIMARY KEY,
            intent_key TEXT NOT NULL,
            effect_kind TEXT NOT NULL,
            project_id TEXT NOT NULL,
            effect_state TEXT NOT NULL,
            planned_term INTEGER NOT NULL,
            dispatched_term INTEGER,
            attempts INTEGER NOT NULL,
            payload_json TEXT NOT NULL,
            correlation_id TEXT NOT NULL,
            receipt_json TEXT,
            failure_reason TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            confirmed_at_ms INTEGER,
            payload_digest TEXT,
            external_idempotency_key TEXT
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_effects_intent_key ON effects(intent_key);
        CREATE INDEX IF NOT EXISTS ix_effects_project_kind ON effects(project_id, effect_kind);
        CREATE INDEX IF NOT EXISTS ix_effects_state_updated ON effects(effect_state, updated_at_ms);

        CREATE TABLE IF NOT EXISTS effect_attempts (
            attempt_id TEXT PRIMARY KEY,
            effect_id TEXT NOT NULL,
            attempt_number INTEGER NOT NULL,
            authority_term INTEGER NOT NULL,
            request_digest TEXT NOT NULL,
            response_code INTEGER,
            response_digest TEXT,
            outcome TEXT NOT NULL,
            error_message TEXT,
            started_at_ms INTEGER NOT NULL,
            completed_at_ms INTEGER
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS ux_effect_attempts_effect_number ON effect_attempts(effect_id, attempt_number);

        CREATE TABLE IF NOT EXISTS inbox_receipts (
            source TEXT NOT NULL,
            delivery_id TEXT NOT NULL,
            webhook_id TEXT NOT NULL DEFAULT '',
            event_name TEXT NOT NULL DEFAULT '',
            payload_digest TEXT NOT NULL,
            payload_ref TEXT,
            content_length INTEGER NOT NULL DEFAULT 0,
            signature_verified INTEGER NOT NULL DEFAULT 0,
            event_id TEXT,
            origin_effect_id TEXT,
            authority_term INTEGER NOT NULL DEFAULT 0,
            received_at_ms INTEGER NOT NULL,
            status TEXT,
            expires_at_ms INTEGER,
            PRIMARY KEY (source, delivery_id)
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_inbox_receipts_received_at ON inbox_receipts(received_at_ms);
        CREATE INDEX IF NOT EXISTS ix_inbox_receipts_webhook_id ON inbox_receipts(webhook_id);

        CREATE TABLE IF NOT EXISTS handler_calls (
            call_identity TEXT PRIMARY KEY,
            handler_run_id TEXT NOT NULL,
            operation TEXT NOT NULL,
            input_digest TEXT NOT NULL,
            script_digest TEXT NOT NULL,
            manifest_digest TEXT NOT NULL,
            policy_digest TEXT NOT NULL,
            resumable INTEGER NOT NULL CHECK (resumable IN (0,1)),
            completed INTEGER NOT NULL CHECK (completed IN (0,1)),
            result_json TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL,
            CHECK (completed = (result_json IS NOT NULL))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_handler_calls_run ON handler_calls(handler_run_id);
        """;

    internal const string UpgradeEffects = """
        ALTER TABLE effects RENAME COLUMN state TO effect_state;
        ALTER TABLE effects ADD COLUMN confirmed_at_ms INTEGER;
        UPDATE effects SET project_id = coalesce(project_id, ''), correlation_id = coalesce(correlation_id, ''),
            confirmed_at_ms = CASE WHEN effect_state = 'confirmed' THEN updated_at_ms END;
        DROP INDEX IF EXISTS ix_effects_unsettled;
        """;

    // The old immutable audit has multiple observations for each attempt. Keep it intact
    // in legacy_effect_attempts and materialize one current row per dispatch number.
    internal const string ImportAttempts = """
        WITH observations AS (
            SELECT *, min(started_at_ms) OVER attempt AS started,
                max(attempt_id) OVER attempt AS latest,
                CASE WHEN json_valid(detail) THEN detail END AS evidence
            FROM legacy_effect_attempts
            WINDOW attempt AS (PARTITION BY effect_id, attempt_no)
        )
        INSERT INTO effect_attempts (attempt_id, effect_id, attempt_number, authority_term, request_digest,
            response_code, response_digest, outcome, error_message, started_at_ms, completed_at_ms)
        SELECT CAST(a.attempt_id AS TEXT), a.effect_id, a.attempt_no, a.term, e.payload_digest,
            json_extract(a.evidence, '$.responseCode'), json_extract(a.evidence, '$.responseDigest'), a.outcome,
            CASE WHEN a.evidence IS NULL THEN a.detail ELSE json_extract(a.evidence, '$.reason') END,
            a.started, a.finished_at_ms
        FROM observations a JOIN effects e USING (effect_id)
        WHERE a.attempt_id = a.latest;
        """;

    internal const string ImportInbox = """
        INSERT INTO inbox_receipts (source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms)
        SELECT source, delivery_id, payload_digest, status, received_at_ms, expires_at_ms FROM legacy_inbox_receipts;
        DROP TABLE legacy_inbox_receipts;
        """;
}
