using System.Globalization;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;

namespace Noe.Queues.Stream;

public sealed partial class SqliteEventStream
{
    public void Append(IStreamWriteUnit unit, StreamAppend append)
    {
        ArgumentNullException.ThrowIfNull(unit);
        ArgumentNullException.ThrowIfNull(append);

        var (_, seq, inserted) = AppendCore(unit, append);
        if (inserted)
        {
            _ring.RecordBypass(seq);
        }
    }

    public async ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(append);
        var (seq, _) = await AppendWithStatusAsync(append, ct).ConfigureAwait(false);
        return seq;
    }

    internal async ValueTask<(long StreamSeq, bool Inserted)> AppendWithStatusAsync(StreamAppend append, CancellationToken ct)
    {
        long? reservedSeq = null;
        try
        {
            var (entry, seq, inserted) = await _writeExecutor.ExecuteAsync((unit, _) =>
            {
                if (reservedSeq.HasValue)
                {
                    _ring.CancelPending(reservedSeq.Value);
                    reservedSeq = null;
                }

                var result = AppendCore(unit, append);
                if (result.Inserted)
                {
                    reservedSeq = result.Seq;
                    _ring.ReservePending(result.Seq);
                }

                return ValueTask.FromResult(result);
            }, ct).ConfigureAwait(false);

            if (inserted && entry is not null)
            {
                _ring.CommitPending(entry);
            }

            return (seq, inserted);
        }
        catch
        {
            if (reservedSeq.HasValue)
            {
                _ring.CancelPending(reservedSeq.Value);
            }

            throw;
        }
    }

    internal async ValueTask<(int InsertedCount, int DeduplicatedCount, long LastStreamSeq)> AppendBatchAsync(
        IReadOnlyList<StreamAppend> appends,
        CancellationToken ct)
    {
        if (appends.Count == 0)
            return (0, 0, 0);

        List<long>? reservedSeqs = null;
        try
        {
            var batchResult = await _writeExecutor.ExecuteAsync((unit, _) =>
            {
                if (reservedSeqs is not null)
                {
                    _ring.CancelPendingBatch(reservedSeqs);
                    reservedSeqs = null;
                }

                var insertedEntries = new List<StreamEntry>(appends.Count);
                var seqs = new List<long>(appends.Count);
                int deduped = 0;
                long lastSeq = 0;

                var cache = GetCommandCache(unit.Connection);
                var insertCmd = cache.RentInsert(unit.Connection, unit.Transaction);
                SqliteStreamCommandCache.CachedSelectExistingSourceSeqCommand? existingCmd = null;
                bool returnToCache = true;

                try
                {
                    for (int i = 0; i < appends.Count; i++)
                    {
                        var (entry, seq, inserted) = ExecuteInsertSingle(
                            unit,
                            cache,
                            insertCmd,
                            ref existingCmd,
                            appends[i]);

                        if (seq > lastSeq)
                        {
                            lastSeq = seq;
                        }

                        if (inserted && entry is not null)
                        {
                            insertedEntries.Add(entry);
                            seqs.Add(seq);
                        }
                        else
                        {
                            deduped++;
                        }
                    }
                }
                catch
                {
                    returnToCache = false;
                    throw;
                }
                finally
                {
                    if (returnToCache)
                    {
                        cache.ReturnInsert(insertCmd);
                        if (existingCmd is not null)
                        {
                            cache.ReturnSelectExisting(existingCmd);
                        }
                    }
                    else
                    {
                        insertCmd.Dispose();
                        existingCmd?.Dispose();
                    }
                }

                if (seqs.Count > 0)
                {
                    reservedSeqs = seqs;
                    _ring.ReservePendingBatch(seqs);
                }

                return ValueTask.FromResult((InsertedEntries: insertedEntries, DeduplicatedCount: deduped, LastSeq: lastSeq));
            }, ct).ConfigureAwait(false);

            if (batchResult.InsertedEntries.Count > 0)
            {
                _ring.CommitPendingBatch(batchResult.InsertedEntries);
            }

            return (batchResult.InsertedEntries.Count, batchResult.DeduplicatedCount, batchResult.LastSeq);
        }
        catch
        {
            if (reservedSeqs is not null)
            {
                _ring.CancelPendingBatch(reservedSeqs);
            }

            throw;
        }
    }

    private (StreamEntry? Entry, long Seq, bool Inserted) AppendCore(IStreamWriteUnit unit, StreamAppend append)
    {
        var cache = GetCommandCache(unit.Connection);
        var insertCmd = cache.RentInsert(unit.Connection, unit.Transaction);
        SqliteStreamCommandCache.CachedSelectExistingSourceSeqCommand? existingCmd = null;
        bool returnToCache = true;
        try
        {
            return ExecuteInsertSingle(unit, cache, insertCmd, ref existingCmd, append);
        }
        catch
        {
            returnToCache = false;
            throw;
        }
        finally
        {
            if (returnToCache)
            {
                cache.ReturnInsert(insertCmd);
                if (existingCmd is not null)
                {
                    cache.ReturnSelectExisting(existingCmd);
                }
            }
            else
            {
                insertCmd.Dispose();
                existingCmd?.Dispose();
            }
        }
    }

    private (StreamEntry? Entry, long Seq, bool Inserted) ExecuteInsertSingle(
        IStreamWriteUnit unit,
        SqliteStreamCommandCache cache,
        SqliteStreamCommandCache.CachedInsertStreamEventCommand insertCmd,
        ref SqliteStreamCommandCache.CachedSelectExistingSourceSeqCommand? existingCmd,
        StreamAppend append)
    {
        ValidateAppend(append);

        DateTimeOffset createdAt = append.CreatedAt == default ? _timeProvider.GetUtcNow() : append.CreatedAt;
        long createdAtMs = createdAt.ToUnixTimeMilliseconds();

        insertCmd.Bind(append, createdAtMs);

        object? scalar = insertCmd.Command.ExecuteScalar();
        if (scalar is not null && scalar is not DBNull)
        {
            long seq = scalar is long l ? l : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
            unit.RegisterPostCommitTopic(append.Topic);

            var entry = new StreamEntry(
                Seq: seq,
                Topic: append.Topic,
                WorkspaceId: append.WorkspaceId,
                Kind: append.Kind,
                PayloadJson: append.PayloadJson,
                CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(createdAtMs),
                ProjectId: append.ProjectId,
                ThreadId: append.ThreadId,
                Revision: append.Revision);

            return (entry, seq, true);
        }

        // Deduplicated via ON CONFLICT(source_db, source_rev) DO NOTHING.
        if (append.SourceRev.HasValue && append.SourceDb is not null)
        {
            existingCmd ??= cache.RentSelectExisting(unit.Connection, unit.Transaction);
            existingCmd.Bind(append.SourceDb, append.SourceRev.Value);
            object? existing = existingCmd.Command.ExecuteScalar();
            if (existing is not null && existing is not DBNull)
            {
                long existingSeq = existing is long l ? l : Convert.ToInt64(existing, CultureInfo.InvariantCulture);
                return (null, existingSeq, false);
            }
        }

        return (null, 0, false);
    }

    private static void ValidateAppend(StreamAppend append)
    {
        ArgumentNullException.ThrowIfNull(append);
        ArgumentException.ThrowIfNullOrWhiteSpace(append.Kind);
        ArgumentNullException.ThrowIfNull(append.PayloadJson);

        if (append.SourceRev.HasValue && string.IsNullOrWhiteSpace(append.SourceDb))
        {
            throw new ArgumentException("SourceDb must be provided when SourceRev is set.", nameof(append));
        }
    }
}
