namespace Noe.Ledger;

public static class LedgerSchemaSql
{
    public const string Create = """
        CREATE TABLE IF NOT EXISTS effects (
            effect_id TEXT PRIMARY KEY,
            intent_key TEXT NOT NULL UNIQUE,
            effect_kind TEXT NOT NULL,
            project_id TEXT,
            state TEXT NOT NULL CHECK (state IN ('planned','dispatched','confirmed','failed','outcome_unknown')),
            planned_term INTEGER NOT NULL,
            dispatched_term INTEGER,
            attempts INTEGER NOT NULL DEFAULT 0,
            payload_json TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            receipt_json TEXT,
            failure_reason TEXT,
            correlation_id TEXT,
            external_idempotency_key TEXT,
            created_at_ms INTEGER NOT NULL,
            updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_effects_unsettled ON effects(state, updated_at_ms);

        CREATE TABLE IF NOT EXISTS effect_attempts (
            attempt_id INTEGER PRIMARY KEY AUTOINCREMENT,
            effect_id TEXT NOT NULL REFERENCES effects(effect_id),
            attempt_no INTEGER NOT NULL,
            term INTEGER NOT NULL,
            started_at_ms INTEGER NOT NULL,
            finished_at_ms INTEGER,
            outcome TEXT NOT NULL,
            detail TEXT
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_effect_attempts_effect ON effect_attempts(effect_id, attempt_no);

        CREATE TABLE IF NOT EXISTS inbox_receipts (
            source TEXT NOT NULL,
            delivery_id TEXT NOT NULL,
            payload_digest TEXT NOT NULL,
            status TEXT NOT NULL,
            received_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL,
            PRIMARY KEY (source, delivery_id)
        ) STRICT, WITHOUT ROWID;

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
}
