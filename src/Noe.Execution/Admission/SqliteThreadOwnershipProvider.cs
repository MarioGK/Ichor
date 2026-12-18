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
/// closed from source freeze through ownership commit until the destination is activated.
/// </summary>
public sealed class SqliteThreadOwnershipProvider : IThreadOwnershipProvider
{
    public (PeerId OwnerPeerId, OwnerEpoch OwnerEpoch, bool IsFrozenForTransfer) GetOwnership(IWriteUnit unit, ThreadId threadId)
    {
        using var query = SqliteCommandReceiptStore.Command(unit, """
            SELECT o.owner_peer_id, o.owner_epoch,
                coalesce(t.state IN ('source_frozen','package_durable','destination_prepared','ownership_committed'), 0)
            FROM thread_owners o
            LEFT JOIN thread_transfers t ON t.thread_id = o.thread_id
                AND t.state NOT IN ('source_retired','rolled_back','failed')
            WHERE o.thread_id = $thread AND o.superseded_at_ms IS NULL
            """, ("$thread", threadId.Value));
        using var row = query.ExecuteReader();
        return row.Read() ? (new PeerId(row.GetString(0)), new OwnerEpoch(row.GetInt64(1)), row.GetBoolean(2)) : default;
    }
}
