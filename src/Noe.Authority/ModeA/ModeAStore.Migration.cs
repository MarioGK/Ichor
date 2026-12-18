using System.Globalization;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;

namespace Noe.Authority.ModeA;

internal static partial class ModeAStore
{
    // Consume the old key in this transaction even when the canonical reason wins.
    // Otherwise a later operator clear could resurrect the old fence on restart.
    private static void ImportLegacyQuarantine(IWriteUnit unit)
    {
        using var legacy = Command(unit.Connection, unit.Transaction,
            "DELETE FROM authority_local_state WHERE key='authority_quarantine_reason' RETURNING value");
        if (legacy.ExecuteScalar() is not string reason || string.IsNullOrWhiteSpace(reason))
            return;
        using var current = Command(unit.Connection, unit.Transaction,
            "SELECT value FROM authority_local_state WHERE key='ordinary_quarantine_reason'");
        if (string.IsNullOrWhiteSpace(current.ExecuteScalar() as string))
            Set(unit, "ordinary_quarantine_reason", reason);
    }

    // Older cursors could cover recoveries and ownership commits that were never
    // projected. The caller commits this entire prefix repair before publishing state.
    internal static async ValueTask RepairProjectionsAsync(IWriteUnit unit, ModeAState state,
        Func<IWriteUnit, CommittedCommand, bool, CancellationToken, ValueTask> project, CancellationToken ct)
    {
        // A missing cursor predates projection tracking. Replay the entire initial log in
        // this transaction so failures cannot turn its remaining suffix into live work.
        // A real zero cursor (including on a fresh database) leaves replication live.
        bool cursorless = state.AppliedProjectionIndex is null;
        long through = state.AppliedProjectionIndex ?? state.LastIndex;
        using var version = Command(unit.Connection, unit.Transaction,
            "SELECT value FROM authority_local_state WHERE key='projection_repair_version'");
        // Version 1 trusted any registered hook, including hooks unrelated to ownership.
        const int repairVersion = 2;
        if (!cursorless && long.TryParse(version.ExecuteScalar() as string, CultureInfo.InvariantCulture, out long current)
            && current >= repairVersion)
            return;

        long after = 0;
        while (after < through)
        {
            using var query = Command(unit.Connection, unit.Transaction, SelectLog + """

                WHERE log_index > $after AND log_index <= $through
                    AND ($cursorless OR kind IN ('authority.recover','xfer.commit'))
                ORDER BY log_index LIMIT 128
                """, ("$after", after), ("$through", through), ("$cursorless", cursorless));
            List<CommittedCommand> page = [];
            using (var reader = query.ExecuteReader())
                while (reader.Read())
                    page.Add(ReadEntry(reader));
            if (page.Count == 0)
                break;
            foreach (var entry in page)
            {
                ct.ThrowIfCancellationRequested();
                if (cursorless && entry.Index != after + 1)
                    throw new InvalidDataException("Gap in authority projection history.");
                await project(unit, entry, cursorless, ct);
                after = entry.Index;
            }
        }
        if (cursorless)
        {
            if (after != through)
                throw new InvalidDataException("Incomplete authority projection history.");
            SetAppliedIndex(unit, after);
        }
        Set(unit, "projection_repair_version", repairVersion.ToString(CultureInfo.InvariantCulture));
    }

    internal static bool HasOwnershipProjection(IWriteUnit unit, CommittedCommand entry)
    {
        using var table = Command(unit.Connection, unit.Transaction,
            "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='thread_owners'");
        if (entry.Command.Ownership is not { } owner || table.ExecuteScalar() is not 1L)
            return false;

        using var query = Command(unit.Connection, unit.Transaction, """
            SELECT 1 FROM thread_owners AS o WHERE thread_id=$thread AND superseded_at_ms IS NULL AND (
                (owner_epoch=$epoch AND owner_peer_id=$peer AND authority_term=$term AND authority_log_index=$index)
                OR (owner_epoch>$epoch AND authority_log_index>$index AND authority_term>=$term AND EXISTS (
                    SELECT 1 FROM authority_log AS l WHERE l.log_index=o.authority_log_index AND l.kind='xfer.commit'
                        AND l.term=o.authority_term AND l.owner_thread_id=o.thread_id
                        AND l.owner_peer_id=o.owner_peer_id AND l.owner_epoch=o.owner_epoch)))
            """, ("$thread", owner.ThreadId.Value), ("$peer", owner.OwnerPeerId.Value), ("$epoch", owner.OwnerEpoch.Value),
            ("$term", entry.Term.Value), ("$index", entry.Index));
        return query.ExecuteScalar() is 1L;
    }

    // Run before the current indexes reference the renamed columns. The caller owns the
    // transaction, so a corrupt legacy envelope rolls back both DDL and row conversion.
    private static void UpgradeStandaloneSchema(IWriteUnit unit)
    {
        bool Legacy(string table)
        {
            using var query = Command(unit.Connection, unit.Transaction,
                "SELECT 1 FROM pragma_table_info($table) WHERE name='term_epoch'", ("$table", table));
            return query.ExecuteScalar() is 1L;
        }

        if (Legacy("authority_log"))
        {
            Execute(unit, """
                ALTER TABLE authority_log RENAME COLUMN term_epoch TO term;
                ALTER TABLE authority_log RENAME COLUMN holder_peer_id TO authority_peer_id;
                ALTER TABLE authority_log ADD COLUMN owner_thread_id TEXT;
                ALTER TABLE authority_log ADD COLUMN owner_peer_id TEXT;
                ALTER TABLE authority_log ADD COLUMN owner_epoch INTEGER;
                """);
            UnwrapLegacyCommands(unit);
        }

        if (Legacy("authority_terms"))
        {
            Execute(unit, """
                ALTER TABLE authority_terms RENAME COLUMN term_epoch TO term;
                ALTER TABLE authority_terms RENAME COLUMN holder_peer_id TO authority_peer_id;
                ALTER TABLE authority_terms ADD COLUMN start_log_index INTEGER NOT NULL DEFAULT 0;
                ALTER TABLE authority_terms ADD COLUMN step_up_request_id TEXT;
                UPDATE authority_terms SET mode = 'anchor_authoritative' WHERE mode = 'anchor';
                UPDATE authority_terms SET reason = substr(reason, 11)
                    WHERE reason IN ('authority.transfer', 'authority.recover');
                """);
            // Transfers are issued under the previous term. Recovery is issued under the new one.
            using var log = Command(unit.Connection, unit.Transaction, "SELECT 1 FROM pragma_table_info('authority_log')");
            if (log.ExecuteScalar() is 1L)
                Execute(unit, """
                    UPDATE authority_terms AS t SET start_log_index = coalesce((
                        SELECT log_index FROM authority_log AS l WHERE l.kind = 'authority.' || t.reason
                            AND l.term = t.term - (t.reason = 'transfer')
                    ), 0) WHERE reason IN ('transfer', 'recover');
                    """);
        }
    }

    private static void UnwrapLegacyCommands(IWriteUnit unit)
    {
        long after = 0;
        while (true)
        {
            using var query = Command(unit.Connection, unit.Transaction, """
                SELECT command_id, kind, payload_digest, payload_json, log_index
                FROM authority_log WHERE log_index > $after ORDER BY log_index LIMIT 128
                """, ("$after", after));
            List<(long Index, AuthoritativeCommand Command)> page = [];
            using (var reader = query.ExecuteReader())
                while (reader.Read())
                    page.Add((reader.GetInt64(4), ReadPendingCommand(reader)));
            if (page.Count == 0)
                return;
            foreach (var (index, command) in page)
            {
                // JSON extraction in SQL would change the bytes covered by the digest.
                Execute(unit, """
                    UPDATE authority_log SET payload_json=$payload, owner_thread_id=$thread,
                        owner_peer_id=$peer, owner_epoch=$epoch WHERE log_index=$index
                    """, ("$payload", command.Payload.GetRawText()), ("$thread", command.Ownership?.ThreadId.Value),
                    ("$peer", command.Ownership?.OwnerPeerId.Value), ("$epoch", command.Ownership?.OwnerEpoch.Value),
                    ("$index", index));
                after = index;
            }
        }
    }
}
