using System.Data.Common;
using System.Text.Json;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeA;

internal sealed record ModeAState(AuthorityTerm Term, PeerId Holder, AuthorityTerm Highest, string? QuarantineReason);

internal static class ModeAStore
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

    internal static void SetHighest(IWriteUnit unit, AuthorityTerm epoch) =>
        Set(unit, "highest_observed_epoch", epoch.ToString());

    internal static void Quarantine(IWriteUnit unit, string? reason)
    {
        Set(unit, "quarantined", reason is null ? "0" : "1");
        Set(unit, "quarantine_reason", reason ?? "");
    }

    internal static ModeAState Initialize(IWriteUnit unit, ModeAOptions options, long now)
    {
        var local = options.LocalPeerId;
        Execute(unit, ModeAAuthoritySchemaSql.Create);
        using var peer = Command(unit.Connection, unit.Transaction,
            "SELECT value FROM authority_local_state WHERE key = 'local_peer_id'");
        if (peer.ExecuteScalar() is not string previous)
        {
            using var existing = Command(unit.Connection, unit.Transaction, """
                SELECT EXISTS(SELECT 1 FROM authority_terms) OR EXISTS(SELECT 1 FROM authority_log)
                    OR EXISTS(SELECT 1 FROM authority_local_state)
                """);
            if (existing.ExecuteScalar() is 1L)
                throw new InvalidDataException("Authority data has no local peer identity.");

            // Bootstrap membership is only needed on an empty file. The original anchor may
            // have been retired since a transfer or recovery.
            if (options.InitialAnchor == default || options.RoleOf(options.InitialAnchor) != NodeRole.Anchor)
                throw new InvalidOperationException("Mode A must bootstrap with a known anchor.");
            StartTerm(unit, AuthorityTerm.New(), options.InitialAnchor, "bootstrap", now);
            Quarantine(unit, null);
            Set(unit, "local_peer_id", local.Value);
        }
        else if (previous != local.Value)
        {
            Quarantine(unit, "Local peer identity changed after restore.");
            Set(unit, "local_peer_id", local.Value);
        }
        return ReadState(unit, local);
    }

    internal static ModeAState ReadState(IWriteUnit unit, PeerId local)
    {
        using var command = Command(unit.Connection, unit.Transaction, """
            SELECT term_epoch, holder_peer_id,
                (SELECT value FROM authority_local_state WHERE key = 'highest_observed_epoch'),
                (SELECT value FROM authority_local_state WHERE key = 'quarantined'),
                (SELECT value FROM authority_local_state WHERE key = 'quarantine_reason')
            FROM authority_terms WHERE ended_at_ms IS NULL AND mode = 'anchor'
                AND (SELECT value FROM authority_local_state WHERE key = 'local_peer_id') = $local
            """, ("$local", local.Value));
        using var row = command.ExecuteReader();
        if (!row.Read())
            throw new InvalidDataException("No active Mode A term for the local peer.");
        var term = new AuthorityTerm(row.GetInt64(0));
        var highest = AuthorityTerm.Parse(row.GetString(2));
        if (highest < term)
            throw new InvalidDataException("Authority epoch regressed.");
        return new(term, new(row.GetString(1)), highest, row.GetString(3) == "0" ? null : row.GetString(4));
    }

    internal static void StartTerm(IWriteUnit unit, AuthorityTerm epoch, PeerId holder, string reason, long now)
    {
        Execute(unit, """
            UPDATE authority_terms SET ended_at_ms = $now WHERE ended_at_ms IS NULL;
            INSERT INTO authority_terms(term_epoch, holder_peer_id, mode, reason, started_at_ms)
            VALUES ($epoch, $holder, 'anchor', $reason, $now);
            """, ("$now", now), ("$epoch", epoch.Value), ("$holder", holder.Value), ("$reason", reason));
        SetHighest(unit, epoch);
    }

    internal static long LastIndex(IWriteUnit unit)
    {
        using var command = Command(unit.Connection, unit.Transaction,
            "SELECT coalesce(max(log_index), 0) FROM authority_log");
        return (long)command.ExecuteScalar()!;
    }

    // The contract hashes Payload.GetRawText(). Keep those bytes intact alongside optional thread
    // ownership, including whitespace and number formatting that a JSON round trip could change.
    private static string Encode(AuthoritativeCommand command) =>
        $$"""{"payload":{{command.Payload.GetRawText()}},"ownership":{{JsonSerializer.Serialize(command.Ownership, NoeJsonConventions.Options)}}}""";

    private static AuthoritativeCommand ReadCommand(DbDataReader row)
    {
        var body = JsonElement.Parse(row.GetString(3), new() { MaxDepth = 65 }); // payload plus envelope
        var payload = body.GetProperty("payload");
        var digest = new Sha256Digest(row.GetString(2));
        if (digest != Sha256Digest.Compute(payload.GetRawText()))
            throw new InvalidDataException("Stored authority payload does not match its digest.");
        return new(new(row.GetString(0)), row.GetString(1), digest, payload,
            body.GetProperty("ownership").Deserialize<ThreadOwnership>(NoeJsonConventions.Options));
    }

    internal static void Append(IWriteUnit unit, CommittedCommand entry)
    {
        var command = entry.Command;
        Execute(unit, """
            INSERT INTO authority_log(log_index, term_epoch, holder_peer_id, command_id, kind,
                payload_digest, payload_json, committed_at_ms)
            VALUES ($index, $term, $holder, $id, $kind, $digest, $json, $time)
            """, ("$index", entry.Index), ("$term", entry.Term.Value), ("$holder", entry.AuthorityPeerId.Value),
            ("$id", command.CommandId.Value), ("$kind", command.Kind), ("$digest", command.PayloadDigest.Value),
            ("$json", Encode(command)), ("$time", entry.CommittedAtMs));
        unit.RegisterPostCommitTopic(LogTopic);
    }

    private const string SelectLog = """
        SELECT command_id, kind, payload_digest, payload_json, log_index, term_epoch, holder_peer_id, committed_at_ms
        FROM authority_log
        """;

    private static CommittedCommand ReadEntry(DbDataReader row) =>
        new(row.GetInt64(4), new(row.GetInt64(5)), new(row.GetString(6)), ReadCommand(row), row.GetInt64(7));

    internal static CommittedCommand? Find(IWriteUnit unit, CommandId id)
    {
        using var command = Command(unit.Connection, unit.Transaction, SelectLog + " WHERE command_id = $id", ("$id", id.Value));
        using var row = command.ExecuteReader();
        return row.Read() ? ReadEntry(row) : null;
    }

    internal static List<CommittedCommand> Replay(DbConnection db, long after)
    {
        using var command = Command(db, null, SelectLog + " WHERE log_index > $after ORDER BY log_index LIMIT 128",
            ("$after", after));
        using var rows = command.ExecuteReader();
        List<CommittedCommand> entries = [];
        while (rows.Read())
            entries.Add(ReadEntry(rows));
        return entries;
    }

    internal static Sha256Digest? PendingDigest(IWriteUnit unit, CommandId id)
    {
        using var command = Command(unit.Connection, unit.Transaction,
            "SELECT payload_digest FROM pending_authority_commands WHERE command_id = $id", ("$id", id.Value));
        return command.ExecuteScalar() is string digest ? new Sha256Digest(digest) : null;
    }

    internal static void Enqueue(IWriteUnit unit, AuthoritativeCommand command, UserId? actor, long now) =>
        Execute(unit, """
            INSERT INTO pending_authority_commands(command_id, kind, payload_digest, payload_json,
                actor_user_id, state, created_at_ms)
            VALUES ($id, $kind, $digest, $json, $actor, 'pending_authority', $now)
            """, ("$id", command.CommandId.Value), ("$kind", command.Kind), ("$digest", command.PayloadDigest.Value),
            ("$json", Encode(command)), ("$actor", actor?.Value), ("$now", now));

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
            pending.Add(new(rows.GetInt64(4), ReadCommand(rows), rows.IsDBNull(5) ? null : new UserId(rows.GetString(5))));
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
