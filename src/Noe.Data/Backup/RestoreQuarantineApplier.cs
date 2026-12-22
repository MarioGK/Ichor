using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Data.Internal;
using Noe.Primitives;

namespace Noe.Data.Backup;

/// <summary>
/// Atomically transitions restored SQLite databases into quarantine mode (§21.3):
/// settles in-flight effect attempts, marks non-terminal effects as <c>outcome_unknown</c>,
/// preserves any prior ordinary authority quarantine fence, and persists the restore quarantine
/// and newly minted peer incarnation into <c>authority_local_state</c>.
/// </summary>
internal static class RestoreQuarantineApplier
{
    /// <summary>
    /// Effect states whose canonical attempt may still be in flight: <c>dispatched</c> (about to become
    /// <c>outcome_unknown</c> in this restore) and an effect already marked unknown (<c>outcome_unknown</c>, or the legacy
    /// <c>unknown</c>) whose attempt a pre-R-RELDQ ledger left <c>dispatched</c> (R-REAUTH2 M7).
    /// </summary>
    private const string InFlightAttemptEffectStates = "'dispatched', 'outcome_unknown', 'unknown'";

    public static int ApplyAtomicQuarantineSql(
        string restoredMainDbPath,
        PeerId sourcePeerId,
        PeerIncarnationId newIncarnation,
        DateTimeOffset restoredAtUtc)
    {
        using var conn = SqliteMaintenanceHelpers.OpenUnpooled(restoredMainDbPath, SqliteOpenMode.ReadWrite);
        using var tx = conn.BeginTransaction(deferred: false);
        long nowMs = restoredAtUtc.ToUnixTimeMilliseconds();
        int quarantinedEffects = 0;

        // 1. Transition every planned / dispatched effect to outcome_unknown, leaving terminal effects untouched.
        if (SqliteMaintenanceHelpers.TableExists(conn, "effects", tx))
        {
            var columns = SqliteMaintenanceHelpers.GetTableColumns(conn, "effects", tx);
            string? stateColumn = columns.Contains("effect_state")
                ? "effect_state"
                : columns.Contains("state")
                    ? "state"
                    : null;

            if (stateColumn is not null)
            {
                // 1a. First settle each dispatched effect's canonical in-flight attempt, exactly as
                //     SqliteExecutionLedger.MarkAllNonTerminalUnknown does: once the effect leaves 'dispatched', ledger
                //     recovery can no longer find the attempt, which would stay 'dispatched' forever (R-RELDQ M7).
                SettleDispatchedAttempts(conn, tx, columns, stateColumn, nowMs);

                var setClauses = new List<string> { $"{stateColumn} = 'outcome_unknown'" };
                if (columns.Contains("failure_reason"))
                    setClauses.Add("failure_reason = $reason");
                if (columns.Contains("updated_at_ms"))
                    setClauses.Add("updated_at_ms = $now_ms");

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = $"""
                    UPDATE effects
                    SET {string.Join(", ", setClauses)}
                    WHERE LOWER({stateColumn}) IN ('planned', 'dispatched');
                    """;
                if (columns.Contains("failure_reason"))
                    cmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
                if (columns.Contains("updated_at_ms"))
                    cmd.Parameters.AddWithValue("$now_ms", nowMs);

                quarantinedEffects = cmd.ExecuteNonQuery();
            }
        }

        // 2. Mark authority_local_state as quarantined = 'true' and record the new incarnation. The table is created
        //    (ModeA key/value layout) when absent — Mode B or a fresh database — so the quarantine is always persisted in
        //    SQLite, not only in quarantine.json (RDUR-H2).
        using (var create = conn.CreateCommand())
        {
            create.Transaction = tx;
            create.CommandText = RestoreService.AuthorityLocalStateSchemaSql;
            create.ExecuteNonQuery();
        }

        ApplyAuthorityLocalStateQuarantine(conn, tx, sourcePeerId, newIncarnation, nowMs);

        tx.Commit();
        return quarantinedEffects;
    }

    /// <summary>
    /// Settles, as <c>outcome_unknown</c>, the canonical attempt (<c>effect_attempts.attempt_number = effects.attempts</c>) that
    /// is still <c>dispatched</c> for every effect that is <c>dispatched</c> or already unknown, in the restore transaction
    /// and before the effects themselves change state. Mirrors <c>SqliteExecutionLedger.MarkAllNonTerminalUnknown</c> and
    /// the ledger's start-up closing of unknown effects' outstanding attempts; an attempt that already has an outcome is
    /// never rewritten, and an existing <c>completed_at_ms</c> is kept. Skipped when the database has no ledger attempt table.
    /// </summary>
    private static int SettleDispatchedAttempts(
        SqliteConnection conn,
        SqliteTransaction tx,
        HashSet<string> effectColumns,
        string stateColumn,
        long nowMs)
    {
        if (!effectColumns.Contains("effect_id") || !effectColumns.Contains("attempts") ||
            !SqliteMaintenanceHelpers.TableExists(conn, "effect_attempts", tx))
        {
            return 0;
        }

        var attemptColumns = SqliteMaintenanceHelpers.GetTableColumns(conn, "effect_attempts", tx);
        if (!attemptColumns.Contains("effect_id") || !attemptColumns.Contains("attempt_number") || !attemptColumns.Contains("outcome"))
            return 0;

        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;

        var setClauses = new List<string> { "outcome = 'outcome_unknown'" };
        if (attemptColumns.Contains("error_message"))
        {
            setClauses.Add("error_message = $reason");
            cmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
        }
        if (attemptColumns.Contains("completed_at_ms"))
        {
            setClauses.Add("completed_at_ms = coalesce(completed_at_ms, $now_ms)");
            cmd.Parameters.AddWithValue("$now_ms", nowMs);
        }

        cmd.CommandText = $"""
            UPDATE effect_attempts
            SET {string.Join(", ", setClauses)}
            WHERE LOWER(outcome) = 'dispatched'
              AND (effect_id, attempt_number) IN (
                SELECT effect_id, attempts FROM effects WHERE LOWER({stateColumn}) IN ({InFlightAttemptEffectStates})
            );
            """;
        return cmd.ExecuteNonQuery();
    }

    private static void ApplyAuthorityLocalStateQuarantine(
        SqliteConnection conn,
        SqliteTransaction tx,
        PeerId sourcePeerId,
        PeerIncarnationId newIncarnation,
        long nowMs)
    {
        var columns = SqliteMaintenanceHelpers.GetTableColumns(conn, "authority_local_state", tx);

        // Column-oriented single-row schema (e.g. authority_local_state(id, quarantined, peer_incarnation, ...)).
        if (columns.Contains("quarantined"))
        {
            long rowCount;
            using (var countCmd = conn.CreateCommand())
            {
                countCmd.Transaction = tx;
                countCmd.CommandText = "SELECT COUNT(*) FROM authority_local_state;";
                rowCount = (long)countCmd.ExecuteScalar()!;
            }

            if (rowCount > 0)
            {
                var setClauses = new List<string> { "quarantined = 'true'" };
                using var updateCmd = conn.CreateCommand();
                updateCmd.Transaction = tx;

                if (columns.Contains(RestoreService.RestoreQuarantinedKey))
                    setClauses.Add($"{RestoreService.RestoreQuarantinedKey} = 'true'");

                if (columns.Contains("quarantine_reason"))
                {
                    setClauses.Add("quarantine_reason = $reason");
                    updateCmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
                }
                if (columns.Contains("peer_incarnation"))
                {
                    setClauses.Add("peer_incarnation = $incarnation");
                    updateCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                else if (columns.Contains("incarnation"))
                {
                    setClauses.Add("incarnation = $incarnation");
                    updateCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                if (columns.Contains("updated_at_ms"))
                {
                    setClauses.Add("updated_at_ms = $now_ms");
                    updateCmd.Parameters.AddWithValue("$now_ms", nowMs);
                }

                updateCmd.CommandText = $"UPDATE authority_local_state SET {string.Join(", ", setClauses)};";
                updateCmd.ExecuteNonQuery();
            }
            else
            {
                var insertCols = new List<string> { "quarantined" };
                var insertVals = new List<string> { "'true'" };
                using var insertCmd = conn.CreateCommand();
                insertCmd.Transaction = tx;

                if (columns.Contains(RestoreService.RestoreQuarantinedKey))
                {
                    insertCols.Add(RestoreService.RestoreQuarantinedKey);
                    insertVals.Add("'true'");
                }

                if (columns.Contains("id"))
                {
                    insertCols.Add("id");
                    insertVals.Add("1");
                }
                if (columns.Contains("peer_id"))
                {
                    insertCols.Add("peer_id");
                    insertVals.Add("$peer_id");
                    insertCmd.Parameters.AddWithValue("$peer_id", sourcePeerId.Value);
                }
                if (columns.Contains("peer_incarnation"))
                {
                    insertCols.Add("peer_incarnation");
                    insertVals.Add("$incarnation");
                    insertCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                else if (columns.Contains("incarnation"))
                {
                    insertCols.Add("incarnation");
                    insertVals.Add("$incarnation");
                    insertCmd.Parameters.AddWithValue("$incarnation", newIncarnation.Value);
                }
                if (columns.Contains("quarantine_reason"))
                {
                    insertCols.Add("quarantine_reason");
                    insertVals.Add("$reason");
                    insertCmd.Parameters.AddWithValue("$reason", RestoreQuarantineState.RestoredFromBackupReason);
                }
                if (columns.Contains("updated_at_ms"))
                {
                    insertCols.Add("updated_at_ms");
                    insertVals.Add("$now_ms");
                    insertCmd.Parameters.AddWithValue("$now_ms", nowMs);
                }

                insertCmd.CommandText = $"INSERT INTO authority_local_state ({string.Join(", ", insertCols)}) VALUES ({string.Join(", ", insertVals)});";
                insertCmd.ExecuteNonQuery();
            }

            return;
        }

        // Key-value schema (e.g. authority_local_state(key TEXT PRIMARY KEY, value TEXT)).
        string? keyCol = columns.Contains("key") ? "key" : columns.Contains("name") ? "name" : columns.Contains("k") ? "k" : null;
        string? valCol = columns.Contains("value") ? "value" : columns.Contains("v") ? "v" : null;

        if (keyCol is not null && valCol is not null)
        {
            // Before the compatibility pair is replaced by the restore reason, keep an ordinary quarantine that was
            // already active as its own fence, so clearing the restore quarantine cannot lift it (R-REAUTH2 H1).
            PreserveOrdinaryQuarantine(conn, tx, keyCol, valCol);

            UpsertAuthorityKv(conn, tx, keyCol, valCol, "quarantined", "true");
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "quarantine_reason", RestoreQuarantineState.RestoredFromBackupReason);
            UpsertAuthorityKv(conn, tx, keyCol, valCol, RestoreService.RestoreQuarantinedKey, "true");
            UpsertAuthorityKv(conn, tx, keyCol, valCol, "peer_incarnation", newIncarnation.Value);
            return;
        }

        // Fail closed: a restore whose quarantine cannot be persisted in SQLite must not be published.
        throw new BackupVerificationException(
            $"Cannot persist restore quarantine: authority_local_state has an unrecognized layout ({string.Join(", ", columns.Order(StringComparer.Ordinal))}).");
    }

    /// <summary>
    /// Copies an ordinary (non-restore) authority quarantine that is already active in the backed-up
    /// <c>authority_local_state</c> into <see cref="RestoreService.OrdinaryQuarantineReasonKey"/>, the independent fence
    /// <c>ModeAStore</c> keeps across a restore-quarantine clear (R-REAUTH2 H1).
    /// </summary>
    private static void PreserveOrdinaryQuarantine(SqliteConnection conn, SqliteTransaction tx, string keyCol, string valCol)
    {
        if (!string.IsNullOrEmpty(ReadAuthorityKv(conn, tx, keyCol, valCol, RestoreService.OrdinaryQuarantineReasonKey)))
            return;

        var legacy = ReadAuthorityKv(conn, tx, keyCol, valCol, RestoreService.LegacyOrdinaryQuarantineReasonKey);
        if (!string.IsNullOrEmpty(legacy))
        {
            UpsertAuthorityKv(conn, tx, keyCol, valCol, RestoreService.OrdinaryQuarantineReasonKey, legacy);
            return;
        }

        if (!IsQuarantineFlagSet(ReadAuthorityKv(conn, tx, keyCol, valCol, "quarantined")))
            return;

        var reason = ReadAuthorityKv(conn, tx, keyCol, valCol, "quarantine_reason");
        bool restoreReason = string.IsNullOrEmpty(reason) ||
            string.Equals(reason, RestoreQuarantineState.RestoredFromBackupReason, StringComparison.Ordinal);
        if (restoreReason && IsQuarantineFlagSet(ReadAuthorityKv(conn, tx, keyCol, valCol, RestoreService.RestoreQuarantinedKey)))
            return; // solely an earlier restore quarantine, which this restore replaces

        UpsertAuthorityKv(
            conn,
            tx,
            keyCol,
            valCol,
            RestoreService.OrdinaryQuarantineReasonKey,
            restoreReason ? RestoreService.PriorQuarantineReason : reason!);
    }

    /// <summary>
    /// A quarantine flag value is set unless it is absent, <c>0</c> or <c>false</c> (case-insensitive): exactly
    /// <c>AuthorityQuarantine.IsClear</c>'s reading, so an empty or unexpected value stays fenced.
    /// </summary>
    private static bool IsQuarantineFlagSet(string? value) =>
        value is not null && value != "0" && !string.Equals(value, "false", StringComparison.OrdinalIgnoreCase);

    private static string? ReadAuthorityKv(SqliteConnection conn, SqliteTransaction tx, string keyCol, string valCol, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"SELECT {valCol} FROM authority_local_state WHERE {keyCol} = $key LIMIT 1;";
        cmd.Parameters.AddWithValue("$key", key);
        return cmd.ExecuteScalar() is { } value and not DBNull
            ? Convert.ToString(value, CultureInfo.InvariantCulture)
            : null;
    }

    private static void UpsertAuthorityKv(
        SqliteConnection conn,
        SqliteTransaction tx,
        string keyCol,
        string valCol,
        string key,
        string value)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = $"""
            INSERT INTO authority_local_state ({keyCol}, {valCol})
            VALUES ($key, $value)
            ON CONFLICT ({keyCol}) DO UPDATE SET {valCol} = excluded.{valCol};
            """;
        cmd.Parameters.AddWithValue("$key", key);
        cmd.Parameters.AddWithValue("$value", value);
        cmd.ExecuteNonQuery();
    }
}
