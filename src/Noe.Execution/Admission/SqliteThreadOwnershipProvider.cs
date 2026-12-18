using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Execution.Admission;

/// <summary>Read the ownership and transfer projection in the caller's write unit. Never re-enter the writer.</summary>
public interface IThreadOwnershipProvider
{
    (PeerId OwnerPeerId, OwnerEpoch OwnerEpoch, bool IsFrozenForTransfer) GetOwnership(IWriteUnit unit, ThreadId threadId);
}

/// <summary>
/// Noe.Data has one current owner and at most one nonterminal transfer per thread. Keep admission
/// closed from source freeze through ownership commit until the destination is activated, and respect
/// any explicit <c>thread_owners.frozen</c> flag or uncommitted transfer activation fence written by
/// follower replay.
/// </summary>
public sealed class SqliteThreadOwnershipProvider : IThreadOwnershipProvider
{
    public (PeerId OwnerPeerId, OwnerEpoch OwnerEpoch, bool IsFrozenForTransfer) GetOwnership(IWriteUnit unit, ThreadId threadId)
    {
        bool hasFrozenColumn = SqliteExecutionReadinessGuard.HasColumn(unit, "thread_owners", "frozen");
        bool hasTransferIdColumn = SqliteExecutionReadinessGuard.HasColumn(unit, "thread_owners", "transfer_id");
        bool hasTransfersTable = SqliteExecutionReadinessGuard.HasTable(unit, "thread_transfers");

        string frozenExpr = hasFrozenColumn ? "coalesce(o.frozen, 0) <> 0" : "0";
        string inFlightExpr = hasTransfersTable
            ? """
              EXISTS (
                  SELECT 1 FROM thread_transfers t
                  WHERE t.thread_id = o.thread_id
                    AND t.state IN ('source_frozen','package_durable','destination_prepared','ownership_committed')
              )
              """
            : "0";
        string uncommittedActivationExpr = hasTransferIdColumn && hasTransfersTable
            ? """
              (o.transfer_id IS NOT NULL AND NOT EXISTS (
                  SELECT 1 FROM thread_transfers act
                  WHERE act.transfer_id = o.transfer_id
                    AND act.state IN ('destination_activated', 'source_retired')
              ))
              """
            : "0";

        using var query = SqliteCommandReceiptStore.Command(unit, $"""
            SELECT o.owner_peer_id, o.owner_epoch,
                CASE
                    WHEN ({frozenExpr}) OR ({inFlightExpr}) OR ({uncommittedActivationExpr}) THEN 1
                    ELSE 0
                END
            FROM thread_owners o
            WHERE o.thread_id = $thread AND o.superseded_at_ms IS NULL
            """, ("$thread", threadId.Value));
        using var row = query.ExecuteReader();
        return row.Read() ? (new PeerId(row.GetString(0)), new OwnerEpoch(row.GetInt64(1)), row.GetBoolean(2)) : default;
    }
}
