using System.Data.Common;
using System.Globalization;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Backup;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeA;

internal sealed record ModeAState(AuthorityTerm Term, PeerId Holder, AuthorityTerm Highest, string? QuarantineReason,
    long AppliedProjectionIndex, long LastIndex, bool RestoreQuarantined, string? OrdinaryQuarantineReason, string? Directory)
{
    internal bool ProjectionsReady => AppliedProjectionIndex == LastIndex;
}

internal static partial class ModeAStore
{
    internal static readonly TopicKey LogTopic = new("authority:log");

    private static DbCommand Command(DbConnection connection, DbTransaction? transaction, string sql,
        params (string Name, object? Value)[] parameters)
    {
        var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = sql;
        foreach (var (name, value) in parameters)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }
        return command;
    }

    private static int Execute(IWriteUnit unit, string sql, params (string, object?)[] parameters)
    {
        using var command = Command(unit.Connection, unit.Transaction, sql, parameters);
        return command.ExecuteNonQuery();
    }

    private static void Set(IWriteUnit unit, string key, string value) =>
        Execute(unit, """
            INSERT INTO authority_local_state(key, value) VALUES ($key, $value)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value
            """, ("$key", key), ("$value", value));

    // Installing an intermediate historical term must never lower the live fence.
    internal static void SetHighest(IWriteUnit unit, AuthorityTerm epoch) =>
        Execute(unit, """
            INSERT INTO authority_local_state(key, value) VALUES ('highest_observed_epoch', $epoch)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE CAST(value AS INTEGER) < $epoch
            """, ("$epoch", epoch.Value));

    internal static void SetAppliedIndex(IWriteUnit unit, long index) =>
        Set(unit, "applied_projection_index", index.ToString(CultureInfo.InvariantCulture));

    internal static bool HasEffects(IWriteUnit unit)
    {
        using var query = Command(unit.Connection, unit.Transaction,
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='effects'");
        return query.ExecuteScalar() is 1L;
    }

    internal static void VerifyRecovery(IWriteUnit unit, AuthorityTerm? beforeTerm = null)
    {
        using var query = beforeTerm is { } term
            ? Command(unit.Connection, unit.Transaction, """
                SELECT 1 FROM effects WHERE (effect_state='planned' AND planned_term < $before)
                    OR (effect_state='dispatched' AND coalesce(dispatched_term, planned_term) < $before) LIMIT 1
                """, ("$before", term.Value))
            : Command(unit.Connection, unit.Transaction,
                "SELECT 1 FROM effects WHERE effect_state IN ('planned','dispatched') LIMIT 1");
        if (query.ExecuteScalar() is 1L)
            throw new InvalidOperationException("Ledger recovery left active effects.");
    }

    internal static void Quarantine(IWriteUnit unit, string? reason)
    {
        // RestoreService can replace the compatibility keys in a backup. Keep the
        // operator's ordinary quarantine independent of that replacement.
        if (reason != AuthorityQuarantine.RestoreReason)
            Set(unit, "ordinary_quarantine_reason", reason ?? "");
        SetQuarantineStatus(unit, reason);
    }

    private static void SetQuarantineStatus(IWriteUnit unit, string? reason)
    {
        Set(unit, "quarantined", reason is null ? "false" : "true");
        Set(unit, "quarantine_reason", reason ?? "");
    }

    internal static void ClearRestoreQuarantine(IWriteUnit unit, ModeAState state, string reason)
    {
        if (!string.IsNullOrEmpty(state.Directory))
            File.Delete(Path.Combine(state.Directory, RestoreQuarantineState.QuarantineFileName));
        Set(unit, "restore_clear_reason", reason);
        Set(unit, "restore_quarantined", "false");
        SetQuarantineStatus(unit, state.OrdinaryQuarantineReason);
    }

    internal static ModeAState Initialize(IWriteUnit unit, ModeAOptions options, long now)
    {
        var local = options.LocalPeerId;
        UpgradeStandaloneSchema(unit);
        Execute(unit, ModeAAuthoritySchemaSql.Create);
        // Earlier builds used this name for the independent operator fence.
        Execute(unit, """
            UPDATE OR IGNORE authority_local_state SET key='ordinary_quarantine_reason'
            WHERE key='authority_quarantine_reason'
            """);
        using var peer = Command(unit.Connection, unit.Transaction,
            "SELECT value FROM authority_local_state WHERE key = 'local_peer_id'");
        if (peer.ExecuteScalar() is not string previous)
        {
            using var existing = Command(unit.Connection, unit.Transaction, """
                SELECT EXISTS(SELECT 1 FROM authority_terms) OR EXISTS(SELECT 1 FROM authority_log)
                    OR EXISTS(SELECT 1 FROM authority_local_state
                        WHERE key NOT IN ('quarantined','quarantine_reason','peer_incarnation','restore_quarantined',
                                          'ordinary_quarantine_reason','restore_quarantine_reason'))
                """);
            if (existing.ExecuteScalar() is 1L)
                throw new InvalidDataException("Authority data has no local peer identity.");

            // Bootstrap membership is only needed on an empty file. The original anchor may
            // have been retired since a transfer or recovery.
            if (options.InitialAnchor == default || options.RoleOf(options.InitialAnchor) != NodeRole.Anchor)
                throw new InvalidOperationException("Mode A must bootstrap with a known anchor.");
            StartTerm(unit, AuthorityTerm.New(), options.InitialAnchor, "bootstrap", now);
            SetAppliedIndex(unit, 0);
            Execute(unit, "INSERT OR IGNORE INTO authority_local_state VALUES ('quarantined','false')");
            Set(unit, "local_peer_id", local.Value);
        }
        else if (previous != local.Value)
        {
            // Changing identity requires ordinary quarantine too. Keep any existing
            // operator reason intact when restoring on a different peer.
            if (ReadState(unit, new PeerId(previous)).OrdinaryQuarantineReason is null)
                Quarantine(unit, "Local peer identity changed after restore.");
            Set(unit, "local_peer_id", local.Value);
        }
        return ReadState(unit, local);
    }

    internal static ModeAState ReadState(IWriteUnit unit, PeerId local)
    {
        using var command = Command(unit.Connection, unit.Transaction, """
            SELECT term, authority_peer_id,
                (SELECT value FROM authority_local_state WHERE key = 'highest_observed_epoch'),
                (SELECT value FROM authority_local_state WHERE key = 'quarantined'),
                (SELECT value FROM authority_local_state WHERE key = 'quarantine_reason'),
                coalesce((SELECT value FROM authority_local_state WHERE key = 'applied_projection_index'), '0'),
                (SELECT coalesce(max(log_index), 0) FROM authority_log),
                (SELECT value FROM authority_local_state WHERE key = 'restore_quarantined'),
                (SELECT nullif(value, '') FROM authority_local_state WHERE key = 'ordinary_quarantine_reason')
            FROM authority_terms WHERE ended_at_ms IS NULL AND mode = 'anchor_authoritative'
                AND (SELECT value FROM authority_local_state WHERE key = 'local_peer_id') = $local
            """, ("$local", local.Value));
        using var row = command.ExecuteReader();
        if (!row.Read())
            throw new InvalidDataException("No active Mode A term for the local peer.");
        var term = new AuthorityTerm(row.GetInt64(0));
        var highest = AuthorityTerm.Parse(row.GetString(2));
        if (highest < term)
            throw new InvalidDataException("Authority epoch regressed.");
        string? reason = AuthorityQuarantine.IsClear(row.GetString(3)) ? null :
            row.IsDBNull(4) || row.GetString(4).Length == 0 ? AuthorityQuarantine.RestoreReason : row.GetString(4);
        long applied = long.Parse(row.GetString(5), CultureInfo.InvariantCulture);
        long last = row.GetInt64(6);
        var holder = new PeerId(row.GetString(1));
        bool restore = !row.IsDBNull(7) && !AuthorityQuarantine.IsClear(row.GetString(7));
        string? ordinary = row.IsDBNull(8) ? null : row.GetString(8);
        if (applied < 0 || applied > last || row.Read())
            throw new InvalidDataException("Invalid projection cursor or multiple open authority terms.");
        row.Close();

        // Import the legacy compatibility pair before a restore can replace it. A saved
        // ordinary reason remains a fence even if only the compatibility flag was reset.
        if (ordinary is null && reason is not null && reason != AuthorityQuarantine.RestoreReason)
        {
            ordinary = reason;
            Set(unit, "ordinary_quarantine_reason", reason);
        }
        if (reason is null && ordinary is not null)
        {
            reason = ordinary;
            SetQuarantineStatus(unit, reason);
        }

        // Import the backup service's original key pair or a newly arrived manifest.
        // Once observed, removing the file alone cannot release the SQLite fence.
        var directory = Path.GetDirectoryName(unit.Connection.DataSource);
        if (!restore && (reason == AuthorityQuarantine.RestoreReason || AuthorityQuarantine.ReadRestoreMarker(directory)))
        {
            Set(unit, "restore_quarantined", "true");
            restore = true;
        }
        if (restore && reason is null)
        {
            reason = AuthorityQuarantine.RestoreReason;
            SetQuarantineStatus(unit, reason);
        }
        return new(term, holder, highest, reason, applied, last, restore, ordinary, directory);
    }

    internal static void StartTerm(IWriteUnit unit, AuthorityTerm epoch, PeerId holder, string reason, long now)
    {
        Execute(unit, """
            UPDATE authority_terms SET ended_at_ms = $now WHERE ended_at_ms IS NULL;
            INSERT INTO authority_terms(term, authority_peer_id, mode, start_log_index, reason, started_at_ms)
            VALUES ($epoch, $holder, 'anchor_authoritative', $index, $reason, $now);
            """, ("$now", now), ("$epoch", epoch.Value), ("$holder", holder.Value),
            ("$index", LastIndex(unit)), ("$reason", reason));
        SetHighest(unit, epoch);
    }

    private static long LastIndex(IWriteUnit unit)
    {
        using var command = Command(unit.Connection, unit.Transaction,
            "SELECT coalesce(max(log_index), 0) FROM authority_log");
        return (long)command.ExecuteScalar()!;
    }

    // Pending drafts have no ownership columns. Preserve the exact payload bytes in their envelope.
    private static string EncodePending(AuthoritativeCommand command) =>
        $$"""{"payload":{{command.Payload.GetRawText()}},"ownership":{{JsonSerializer.Serialize(command.Ownership, NoeJsonConventions.Options)}}}""";

    private static AuthoritativeCommand ReadPendingCommand(DbDataReader row)
    {
        var body = JsonElement.Parse(row.GetString(3), new() { MaxDepth = 65 });
        return ReadCommand(row, body.GetProperty("payload"),
            body.GetProperty("ownership").Deserialize<ThreadOwnership>(NoeJsonConventions.Options));
    }

    private static AuthoritativeCommand ReadCommand(DbDataReader row, JsonElement payload, ThreadOwnership? ownership)
    {
        var digest = new Sha256Digest(row.GetString(2));
        if (digest != Sha256Digest.Compute(payload.GetRawText()))
            throw new InvalidDataException("Stored authority payload does not match its digest.");
        return new(new(row.GetString(0)), row.GetString(1), digest, payload, ownership);
    }

    internal static void Append(IWriteUnit unit, CommittedCommand entry)
    {
        var command = entry.Command;
        Execute(unit, """
            INSERT INTO authority_log(log_index, term, authority_peer_id, command_id, kind,
                payload_digest, payload_json, owner_thread_id, owner_peer_id, owner_epoch, committed_at_ms)
            VALUES ($index, $term, $holder, $id, $kind, $digest, $json, $thread, $peer, $epoch, $time)
            """, ("$index", entry.Index), ("$term", entry.Term.Value), ("$holder", entry.AuthorityPeerId.Value),
            ("$id", command.CommandId.Value), ("$kind", command.Kind), ("$digest", command.PayloadDigest.Value),
            ("$json", command.Payload.GetRawText()), ("$thread", command.Ownership?.ThreadId.Value),
            ("$peer", command.Ownership?.OwnerPeerId.Value), ("$epoch", command.Ownership?.OwnerEpoch.Value),
            ("$time", entry.CommittedAtMs));
        unit.RegisterPostCommitTopic(LogTopic);
    }

    private const string SelectLog = """
        SELECT command_id, kind, payload_digest, payload_json, log_index, term, authority_peer_id, committed_at_ms,
            owner_thread_id, owner_peer_id, owner_epoch
        FROM authority_log
        """;

    private static CommittedCommand ReadEntry(DbDataReader row)
    {
        ThreadOwnership? owner = row.IsDBNull(8) && row.IsDBNull(9) && row.IsDBNull(10)
            ? null : new(new(row.GetString(8)), new(row.GetString(9)), new(row.GetInt64(10)));
        var command = ReadCommand(row, JsonElement.Parse(row.GetString(3)), owner);
        return new(row.GetInt64(4), new(row.GetInt64(5)), new(row.GetString(6)), command, row.GetInt64(7));
    }

    internal static CommittedCommand? Find(IWriteUnit unit, CommandId id)
    {
        using var command = Command(unit.Connection, unit.Transaction, SelectLog + " WHERE command_id = $id", ("$id", id.Value));
        using var row = command.ExecuteReader();
        return row.Read() ? ReadEntry(row) : null;
    }

    internal static List<CommittedCommand> Replay(DbConnection db, long after, DbTransaction? transaction = null)
    {
        using var command = Command(db, transaction, SelectLog + " WHERE log_index > $after ORDER BY log_index LIMIT 128",
            ("$after", after));
        using var rows = command.ExecuteReader();
        List<CommittedCommand> entries = [];
        while (rows.Read())
            entries.Add(ReadEntry(rows));
        return entries;
    }

    internal static AuthoritativeCommand? FindPending(IWriteUnit unit, CommandId id)
    {
        using var command = Command(unit.Connection, unit.Transaction, """
            SELECT command_id, kind, payload_digest, payload_json FROM pending_authority_commands WHERE command_id = $id
            """, ("$id", id.Value));
        using var row = command.ExecuteReader();
        return row.Read() ? ReadPendingCommand(row) : null;
    }

    internal static void Enqueue(IWriteUnit unit, AuthoritativeCommand command, UserId? actor, long now) =>
        Execute(unit, """
            INSERT INTO pending_authority_commands(command_id, kind, payload_digest, payload_json,
                actor_user_id, state, created_at_ms)
            VALUES ($id, $kind, $digest, $json, $actor, 'pending_authority', $now)
            """, ("$id", command.CommandId.Value), ("$kind", command.Kind), ("$digest", command.PayloadDigest.Value),
            ("$json", EncodePending(command)), ("$actor", actor?.Value), ("$now", now));

    internal sealed record Pending(long RowId, AuthoritativeCommand Command, UserId? Actor);

    internal static List<Pending> ReadPending(DbConnection db, long after)
    {
        using var command = Command(db, null, """
            SELECT command_id, kind, payload_digest, payload_json, rowid, actor_user_id
            FROM pending_authority_commands WHERE state = 'pending_authority' AND rowid > $after
            ORDER BY rowid LIMIT 128
            """, ("$after", after));
        using var rows = command.ExecuteReader();
        List<Pending> pending = [];
        while (rows.Read())
            pending.Add(new(rows.GetInt64(4), ReadPendingCommand(rows), rows.IsDBNull(5) ? null : new UserId(rows.GetString(5))));
        return pending;
    }

    internal static int FinishPending(IWriteUnit unit, AuthoritativeCommand command, string? error)
    {
        const string match = " WHERE command_id = $id AND payload_digest = $digest";
        return error is null
            ? Execute(unit, "DELETE FROM pending_authority_commands" + match,
                ("$id", command.CommandId.Value), ("$digest", command.PayloadDigest.Value))
            : Execute(unit, "UPDATE pending_authority_commands SET last_error = $error" + match,
                ("$id", command.CommandId.Value), ("$digest", command.PayloadDigest.Value), ("$error", error));
    }
}
