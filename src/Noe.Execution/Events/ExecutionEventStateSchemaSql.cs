namespace Noe.Execution.Events;

internal static class ExecutionEventStateSchemaSql
{
    public const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS execution_attempts_state (
            attempt_id TEXT NOT NULL PRIMARY KEY,
            run_id TEXT NOT NULL,
            thread_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL,
            attempt_number INTEGER NOT NULL,
            status TEXT NOT NULL,
            started_at_ms INTEGER NOT NULL,
            ended_at_ms INTEGER,
            record_json TEXT NOT NULL,
            updated_at_ms INTEGER NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_execution_attempts_state_run
            ON execution_attempts_state (run_id, attempt_number);
        CREATE INDEX IF NOT EXISTS ix_execution_attempts_state_thread_epoch
            ON execution_attempts_state (thread_id, owner_epoch);
        CREATE INDEX IF NOT EXISTS ix_execution_attempts_state_active
            ON execution_attempts_state (thread_id, started_at_ms)
            WHERE status IN ('queued', 'running');

        CREATE TABLE IF NOT EXISTS execution_run_facts_state (
            attempt_id TEXT NOT NULL PRIMARY KEY,
            run_id TEXT NOT NULL,
            thread_id TEXT,
            project_id TEXT,
            provider_kind TEXT NOT NULL,
            model_id TEXT NOT NULL,
            recorded_at_ms INTEGER NOT NULL,
            record_json TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_execution_run_facts_state_recorded
            ON execution_run_facts_state (recorded_at_ms);
        CREATE INDEX IF NOT EXISTS ix_execution_run_facts_state_thread
            ON execution_run_facts_state (thread_id, recorded_at_ms)
            WHERE thread_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS execution_pending_events (
            thread_id TEXT NOT NULL,
            run_id TEXT NOT NULL,
            owner_epoch INTEGER NOT NULL,
            attempt_id TEXT,
            last_sequence INTEGER NOT NULL,
            last_ingest_seq INTEGER NOT NULL,
            is_terminal INTEGER NOT NULL,
            pending_sequence INTEGER,
            completed_stages INTEGER NOT NULL,
            next_append_index INTEGER NOT NULL,
            next_effect_index INTEGER NOT NULL,
            pending_state_json TEXT,
            updated_at_ms INTEGER NOT NULL,
            CONSTRAINT pk_execution_pending_events PRIMARY KEY (thread_id, run_id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS ix_execution_pending_events_active
            ON execution_pending_events (updated_at_ms)
            WHERE pending_sequence IS NOT NULL;
        """;
}
