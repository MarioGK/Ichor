using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;

namespace Noe.Authority.ModeA;

internal static partial class ModeAStore
{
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
