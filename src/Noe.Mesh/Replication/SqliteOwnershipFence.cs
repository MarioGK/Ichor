using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>Validate the current owner and publish journal references in the same SQLite write unit.</summary>
internal static class SqliteOwnershipFence
{
    public static ValueTask<bool> TryCommitAsync(
        ISqliteWriteExecutor writer,
        ThreadOwnership expected,
        JournalGeneration generation,
        IReadOnlyList<JournalFrameReference> frames,
        TimeProvider clock,
        CancellationToken ct) =>
        writer.ExecuteAsync(async (unit, token) =>
        {
            await using var query = unit.Connection.CreateCommand();
            query.Transaction = unit.Transaction;
            // Standalone journal databases may have no ownership projection. The replicated
            // resolver has already been checked under the journal lock in that case.
            query.CommandText = "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_owners'";
            if (await query.ExecuteScalarAsync(token).ConfigureAwait(false) is not null)
            {
                query.CommandText = """
                    SELECT owner_peer_id, owner_epoch FROM thread_owners
                    WHERE thread_id = $thread AND superseded_at_ms IS NULL
                    """;
                var thread = query.CreateParameter();
                thread.ParameterName = "$thread";
                thread.Value = expected.ThreadId.Value;
                query.Parameters.Add(thread);
                await using var row = await query.ExecuteReaderAsync(token).ConfigureAwait(false);
                if (!await row.ReadAsync(token).ConfigureAwait(false) ||
                    row.GetString(0) != expected.OwnerPeerId.Value || row.GetInt64(1) != expected.OwnerEpoch.Value)
                    return false;
            }

            // Reuse the store's conflict checks, per-frame metadata and post-commit topic
            // without re-entering the writer actor.
            var references = new SqliteJournalReferenceStore(new TransactionWriter(unit), timeProvider: clock);
            await references.CommitFramesAsync(expected.ThreadId, generation, frames, token).ConfigureAwait(false);
            return true;
        }, ct);

    private sealed class TransactionWriter(IWriteUnit unit) : ISqliteWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default) => operation(unit, ct);
    }
}
