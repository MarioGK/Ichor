using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Journals;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>Validate the current owner and read or publish journal references in one SQLite write unit.</summary>
internal static class SqliteOwnershipFence
{
    public static ValueTask<bool> TryCommitAsync(
        ISqliteWriteExecutor writer,
        ThreadOwnership expected,
        JournalGeneration generation,
        IReadOnlyList<JournalFrameReference> frames,
        bool requireProjection,
        TimeProvider clock,
        CancellationToken ct) =>
        writer.ExecuteAsync(async (unit, token) =>
        {
            if (!await IsCurrentAsync(unit, expected, requireProjection, token).ConfigureAwait(false))
                return false;

            // Reuse the store's conflict checks, per-frame metadata and post-commit topic
            // without re-entering the writer actor.
            var references = new SqliteJournalReferenceStore(new TransactionWriter(unit), timeProvider: clock);
            await references.CommitFramesAsync(expected.ThreadId, generation, frames, token).ConfigureAwait(false);
            return true;
        }, ct);

    public static ValueTask<NoeResult<JournalReference?>> ReadTipAsync(
        ISqliteWriteExecutor writer, ThreadOwnership expected, JournalGeneration generation, CancellationToken ct) =>
        writer.ExecuteAsync(async (unit, token) =>
        {
            if (!await IsCurrentAsync(unit, expected, requireProjection: true, token).ConfigureAwait(false))
                return NoeResult<JournalReference?>.Failure(NoeErrorCode.StaleEpoch, "Journal owner is unavailable, stale or frozen.");

            var references = new SqliteJournalReferenceStore(new TransactionWriter(unit));
            var tip = await references.GetReferenceAsync(expected.ThreadId, generation, token).ConfigureAwait(false);
            return NoeResult<JournalReference?>.Success(tip);
        }, ct);

    private static async ValueTask<bool> IsCurrentAsync(
        IWriteUnit unit, ThreadOwnership expected, bool requireProjection, CancellationToken ct)
    {
        await using var query = unit.Connection.CreateCommand();
        query.Transaction = unit.Transaction;
        query.CommandText = """
            SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_owners' COLLATE NOCASE),
                   EXISTS(SELECT 1 FROM pragma_table_info('thread_owners') WHERE name = 'frozen' COLLATE NOCASE),
                   EXISTS(SELECT 1 FROM pragma_table_info('thread_owners') WHERE name = 'transfer_id' COLLATE NOCASE),
                   EXISTS(SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'thread_transfers' COLLATE NOCASE)
            """;
        bool frozen, transferId, transfers;
        await using (var schema = await query.ExecuteReaderAsync(ct).ConfigureAwait(false))
        {
            await schema.ReadAsync(ct).ConfigureAwait(false);
            if (!schema.GetBoolean(0))
                return !requireProjection;
            frozen = schema.GetBoolean(1);
            transferId = schema.GetBoolean(2);
            transfers = schema.GetBoolean(3);
        }

        // Match SqliteThreadOwnershipProvider from source freeze through destination activation.
        query.CommandText = """
            SELECT o.owner_peer_id, o.owner_epoch FROM thread_owners o
            WHERE o.thread_id = $thread AND o.superseded_at_ms IS NULL
            """;
        if (frozen)
            query.CommandText += " AND coalesce(o.frozen, 0) = 0";
        if (transfers)
            query.CommandText += """

                AND NOT EXISTS (
                    SELECT 1 FROM thread_transfers t WHERE t.thread_id = o.thread_id
                    AND t.state IN ('source_frozen','package_durable','destination_prepared','ownership_committed'))
                """;
        if (transferId && transfers)
            query.CommandText += """

                AND (o.transfer_id IS NULL OR EXISTS (
                    SELECT 1 FROM thread_transfers t WHERE t.transfer_id = o.transfer_id AND t.thread_id = o.thread_id
                    AND t.state IN ('destination_activated','source_retired')))
                """;
        var thread = query.CreateParameter();
        thread.ParameterName = "$thread";
        thread.Value = expected.ThreadId.Value;
        query.Parameters.Add(thread);
        await using var row = await query.ExecuteReaderAsync(ct).ConfigureAwait(false);
        return await row.ReadAsync(ct).ConfigureAwait(false) &&
            row.GetString(0) == expected.OwnerPeerId.Value && row.GetInt64(1) == expected.OwnerEpoch.Value &&
            !await row.ReadAsync(ct).ConfigureAwait(false);
    }

    private sealed class TransactionWriter(IWriteUnit unit) : ISqliteWriteExecutor
    {
        public ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default) => operation(unit, ct);
    }
}
