using System.Data;
using System.Data.Common;
using Noe.Abstractions.Queues;

namespace Noe.Identity.Multiplayer;

/// <summary>
/// Canonical SQLite DDL matching the <c>Noe.Data</c> EF Core configurations for multiplayer tables,
/// including <c>UNIQUE(request_id)</c> on <c>needs_you_claims</c> for atomic first-responder claims.
/// </summary>
public static class MultiplayerSchemaSql
{
    public const string SchemaSql = """
        CREATE TABLE IF NOT EXISTS needs_you (
          request_id          TEXT    NOT NULL PRIMARY KEY,
          workspace_id        TEXT    NOT NULL,
          project_id          TEXT    NOT NULL,
          thread_id           TEXT,
          kind                TEXT    NOT NULL,
          state               TEXT    NOT NULL,
          title               TEXT    NOT NULL,
          summary             TEXT,
          options_json        TEXT,
          urgent              INTEGER NOT NULL DEFAULT 0,
          version             INTEGER NOT NULL DEFAULT 1,
          claimed_by_user_id  TEXT,
          claimed_at_ms       INTEGER,
          answered_by_user_id TEXT,
          answer_ref          TEXT,
          authority_term      INTEGER NOT NULL DEFAULT 0,
          created_at_ms       INTEGER NOT NULL,
          updated_at_ms       INTEGER NOT NULL,
          expires_at_ms       INTEGER,
          resolved_at_ms      INTEGER
        );

        CREATE INDEX IF NOT EXISTS ix_needs_you_ws_state_created ON needs_you (workspace_id, state, created_at_ms);
        CREATE INDEX IF NOT EXISTS ix_needs_you_project_state ON needs_you (project_id, state);
        CREATE INDEX IF NOT EXISTS ix_needs_you_thread_id ON needs_you (thread_id);

        CREATE TABLE IF NOT EXISTS needs_you_claims (
          claim_id           TEXT    NOT NULL PRIMARY KEY,
          request_id         TEXT    NOT NULL,
          claimed_by_user_id TEXT    NOT NULL,
          authority_term     INTEGER NOT NULL DEFAULT 0,
          claimed_at_ms      INTEGER NOT NULL,
          expires_at_ms      INTEGER NOT NULL,
          released_at_ms     INTEGER
        );

        CREATE UNIQUE INDEX IF NOT EXISTS ux_needs_you_claims_request_id ON needs_you_claims (request_id);
        CREATE INDEX IF NOT EXISTS ix_needs_you_claims_expires_at ON needs_you_claims (expires_at_ms);

        CREATE TABLE IF NOT EXISTS user_notes (
          user_id        TEXT    NOT NULL,
          project_id     TEXT    NOT NULL,
          content        TEXT    NOT NULL,
          content_digest TEXT    NOT NULL,
          version        INTEGER NOT NULL,
          updated_at_ms  INTEGER NOT NULL,
          PRIMARY KEY (user_id, project_id)
        );

        CREATE TABLE IF NOT EXISTS drive_learning_proposals (
          proposal_id         TEXT    NOT NULL PRIMARY KEY,
          project_id          TEXT    NOT NULL,
          path                TEXT    NOT NULL,
          base_version        INTEGER NOT NULL,
          patch               TEXT    NOT NULL,
          proposed_by_user_id TEXT    NOT NULL,
          source_thread_id    TEXT,
          state               TEXT    NOT NULL CHECK (state IN ('open', 'approved', 'rejected', 'superseded')),
          decided_by          TEXT,
          decided_at_ms       INTEGER,
          created_at_ms       INTEGER NOT NULL,
          workspace_id        TEXT    NOT NULL DEFAULT ''
        );

        CREATE INDEX IF NOT EXISTS ix_drive_learning_proposals_project_state
          ON drive_learning_proposals (project_id, state, created_at_ms);

        CREATE TABLE IF NOT EXISTS provider_grants (
          grant_id            TEXT    NOT NULL PRIMARY KEY,
          provider_account_id TEXT    NOT NULL,
          owner_user_id       TEXT    NOT NULL,
          grantee             TEXT    NOT NULL,
          scope               TEXT    NOT NULL,
          project_id          TEXT,
          created_at_ms       INTEGER NOT NULL,
          expires_at_ms       INTEGER,
          revoked_at_ms       INTEGER
        );

        CREATE INDEX IF NOT EXISTS ix_provider_grants_grantee
          ON provider_grants (grantee, provider_account_id)
          WHERE revoked_at_ms IS NULL;
        CREATE INDEX IF NOT EXISTS ix_provider_grants_account ON provider_grants (provider_account_id);

        CREATE TABLE IF NOT EXISTS audit_log (
          audit_id       TEXT    NOT NULL PRIMARY KEY,
          workspace_id   TEXT    NOT NULL,
          actor_user_id  TEXT,
          run_as_user_id TEXT,
          run_as_policy  TEXT    NOT NULL CHECK (run_as_policy IN ('actor', 'bot_default', 'explicit_grant')),
          grant_id       TEXT,
          authority_term INTEGER NOT NULL,
          action         TEXT    NOT NULL,
          target_kind    TEXT    NOT NULL,
          target_id      TEXT    NOT NULL,
          details_digest TEXT    NOT NULL,
          created_at_ms  INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS ix_audit_log_workspace_created ON audit_log (workspace_id, created_at_ms);
        CREATE INDEX IF NOT EXISTS ix_audit_log_actor
          ON audit_log (actor_user_id, created_at_ms)
          WHERE actor_user_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS audit_log_meta (
          seq        INTEGER PRIMARY KEY AUTOINCREMENT,
          audit_id   TEXT NOT NULL UNIQUE,
          project_id TEXT,
          summary    TEXT
        );

        CREATE TABLE IF NOT EXISTS aside_messages (
          seq                           INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id                      TEXT    NOT NULL UNIQUE,
          thread_id                     TEXT    NOT NULL,
          workspace_id                  TEXT    NOT NULL,
          author_user_id                TEXT    NOT NULL,
          text                          TEXT    NOT NULL,
          created_at_ms                 INTEGER NOT NULL,
          is_aside                      INTEGER NOT NULL DEFAULT 1,
          wakes_bot                     INTEGER NOT NULL DEFAULT 0,
          exclude_from_model_context    INTEGER NOT NULL DEFAULT 1,
          exclude_from_shared_snapshots INTEGER NOT NULL DEFAULT 1,
          promoted_event_id             TEXT,
          promoted_by_user_id           TEXT,
          promoted_at_ms                INTEGER
        );

        CREATE INDEX IF NOT EXISTS ix_aside_messages_thread ON aside_messages (thread_id, seq);

        CREATE TABLE IF NOT EXISTS promoted_messages (
          seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
          event_id              TEXT    NOT NULL UNIQUE,
          thread_id             TEXT    NOT NULL,
          source_aside_event_id TEXT    NOT NULL UNIQUE,
          promoted_by_user_id   TEXT    NOT NULL,
          text                  TEXT    NOT NULL,
          created_at_ms         INTEGER NOT NULL
        );

        CREATE INDEX IF NOT EXISTS ix_promoted_messages_thread ON promoted_messages (thread_id, seq);

        CREATE TABLE IF NOT EXISTS workspace_member_counts (
          workspace_id TEXT    NOT NULL PRIMARY KEY,
          member_count INTEGER NOT NULL
        );
        """;
}

public static class MultiplayerSchemaInitializer
{
    /// <summary>
    /// Columns added after a table first shipped. <c>CREATE TABLE IF NOT EXISTS</c> leaves an existing table alone,
    /// so each is added by an idempotent <c>ALTER TABLE ... ADD COLUMN</c> when <c>pragma_table_info</c> lacks it.
    /// </summary>
    private static readonly (string Table, string Column, string Definition)[] AddedColumns =
    [
        // R-RET15A H1: binds a Drive learning proposal to its workspace; '' marks a legacy, unbound proposal.
        ("drive_learning_proposals", "workspace_id", "TEXT NOT NULL DEFAULT ''"),
    ];

    public static async ValueTask InitializeAsync(DbConnection connection, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(connection);
        if (connection.State != ConnectionState.Open)
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
        }

        await using (DbCommand command = connection.CreateCommand())
        {
            command.CommandText = MultiplayerSchemaSql.SchemaSql;
            await command.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }

        await AddMissingColumnsAsync(connection, transaction: null, ct).ConfigureAwait(false);
    }

    public static async ValueTask InitializeAsync(ISqliteWriteExecutor writeExecutor, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(writeExecutor);
        await writeExecutor.ExecuteAsync(
            static async (unit, token) =>
            {
                await using (DbCommand command = unit.Connection.CreateCommand())
                {
                    command.Transaction = unit.Transaction;
                    command.CommandText = MultiplayerSchemaSql.SchemaSql;
                    await command.ExecuteNonQueryAsync(token).ConfigureAwait(false);
                }

                await AddMissingColumnsAsync(unit.Connection, unit.Transaction, token).ConfigureAwait(false);
                return 0;
            },
            ct).ConfigureAwait(false);
    }

    private static async ValueTask AddMissingColumnsAsync(DbConnection connection, DbTransaction? transaction, CancellationToken ct)
    {
        foreach ((string table, string column, string definition) in AddedColumns)
        {
            await using DbCommand probe = connection.CreateCommand();
            probe.Transaction = transaction;
            probe.CommandText = "SELECT COUNT(*) FROM pragma_table_info(@table) WHERE name = @column;";
            AddParameter(probe, "@table", table);
            AddParameter(probe, "@column", column);
            long present = Convert.ToInt64(await probe.ExecuteScalarAsync(ct).ConfigureAwait(false), System.Globalization.CultureInfo.InvariantCulture);
            if (present > 0)
            {
                continue;
            }

            await using DbCommand alter = connection.CreateCommand();
            alter.Transaction = transaction;
            // Identifiers come from the constant table above, never from input.
            alter.CommandText = $"ALTER TABLE {table} ADD COLUMN {column} {definition};";
            await alter.ExecuteNonQueryAsync(ct).ConfigureAwait(false);
        }
    }

    private static void AddParameter(DbCommand command, string name, object value)
    {
        DbParameter parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value;
        command.Parameters.Add(parameter);
    }
}
