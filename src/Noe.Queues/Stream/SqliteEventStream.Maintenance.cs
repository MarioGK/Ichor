using System.Globalization;
using System.Text;
using Noe.Contracts.Ui;
using Noe.Primitives;

namespace Noe.Queues.Stream;

public sealed partial class SqliteEventStream
{
    public async ValueTask<StreamPruneResult> PruneRetentionAsync(CancellationToken ct = default)
    {
        long cutoffMs = _timeProvider.GetUtcNow().AddHours(-_options.RetentionHours).ToUnixTimeMilliseconds();

        var result = await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            int deletedCount = 0;
            long maxDeletedSeq = 0;

            await using (var deleteCmd = unit.Connection.CreateCommand())
            {
                deleteCmd.Transaction = unit.Transaction;
                deleteCmd.CommandText = StreamSqlStatements.PruneEvents;
                AddParameter(deleteCmd, "@max_rows", _options.MaxRows);
                AddParameter(deleteCmd, "@cutoff_ms", cutoffMs);
                AddParameter(deleteCmd, "@limit", _options.PurgeBatchSize);

                await using var reader = await deleteCmd.ExecuteReaderAsync(innerCt).ConfigureAwait(false);
                while (await reader.ReadAsync(innerCt).ConfigureAwait(false))
                {
                    long seq = reader.GetInt64(0);
                    deletedCount++;
                    if (seq > maxDeletedSeq)
                    {
                        maxDeletedSeq = seq;
                    }
                }
            }

            if (deletedCount == 0)
            {
                long currentFloor = await ReadRetentionFloorAsync(unit.Connection, unit.Transaction, innerCt).ConfigureAwait(false);
                return new StreamPruneResult(0, currentFloor);
            }

            long? remainingMinSeq;
            await using (var minCmd = unit.Connection.CreateCommand())
            {
                minCmd.Transaction = unit.Transaction;
                minCmd.CommandText = StreamSqlStatements.SelectMinStreamSeq;
                object? scalar = await minCmd.ExecuteScalarAsync(innerCt).ConfigureAwait(false);
                remainingMinSeq = scalar is null or DBNull
                    ? null
                    : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
            }

            // When rows remain, retention_floor is the lowest remaining seq (per §5.8).
            // When all rows were pruned, retention_floor advances to maxDeletedSeq so clients
            // behind maxDeletedSeq trigger a fat morph without skipping the next inserted seq.
            long candidateFloor = remainingMinSeq ?? maxDeletedSeq;

            long updatedFloor;
            await using (var metaCmd = unit.Connection.CreateCommand())
            {
                metaCmd.Transaction = unit.Transaction;
                metaCmd.CommandText = StreamSqlStatements.UpsertRetentionFloor;
                AddParameter(metaCmd, "@floor", candidateFloor);
                object? scalar = await metaCmd.ExecuteScalarAsync(innerCt).ConfigureAwait(false);
                updatedFloor = Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
            }

            return new StreamPruneResult(deletedCount, updatedFloor);
        }, ct).ConfigureAwait(false);

        Volatile.Write(ref _retentionFloor, result.RetentionFloor);
        Volatile.Write(ref _metaInitialized, 1);

        if (result.DeletedCount > 0)
        {
            _ring.AdvanceFloor(result.RetentionFloor);
        }

        return result;
    }

    public async ValueTask UpdatePresenceAsync(PresenceEntry presence, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(presence);
        ArgumentException.ThrowIfNullOrWhiteSpace(presence.ConnectionId);

        long lastSeenMs = (presence.LastSeenAt == default ? _timeProvider.GetUtcNow() : presence.LastSeenAt)
            .ToUnixTimeMilliseconds();
        long? typingUntilMs = presence.TypingUntil?.ToUnixTimeMilliseconds();
        string stateText = FormatPresenceState(presence.State);

        await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            var cache = GetCommandCache(unit.Connection);
            var cmd = cache.RentUpsertPresence(unit.Connection, unit.Transaction);
            bool returnToCache = true;
            try
            {
                cmd.Bind(presence, stateText, typingUntilMs, lastSeenMs);
                await cmd.Command.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
                return 0;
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
                    cache.ReturnUpsertPresence(cmd);
                }
                else
                {
                    cmd.Dispose();
                }
            }
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask<bool> RemovePresenceAsync(
        WorkspaceId workspaceId,
        UserId userId,
        string connectionId,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionId);

        int affected = await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            var cache = GetCommandCache(unit.Connection);
            var cmd = cache.RentDeletePresence(unit.Connection, unit.Transaction);
            bool returnToCache = true;
            try
            {
                cmd.Bind(workspaceId.Value, userId.Value, connectionId);
                return await cmd.Command.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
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
                    cache.ReturnDeletePresence(cmd);
                }
                else
                {
                    cmd.Dispose();
                }
            }
        }, ct).ConfigureAwait(false);

        return affected > 0;
    }

    public async ValueTask<IReadOnlyList<PresenceEntry>> ListPresenceAsync(
        WorkspaceId workspaceId,
        ProjectId? projectId = null,
        ThreadId? threadId = null,
        CancellationToken ct = default)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);
        await using var cmd = connection.CreateCommand();

        var sql = new StringBuilder(
            """
            SELECT workspace_id, user_id, conn_id, project_id, thread_id, state, typing_until_ms, last_seen_ms
            FROM presence
            WHERE workspace_id = @workspace_id
            """);
        AddParameter(cmd, "@workspace_id", workspaceId.Value);

        if (projectId.HasValue)
        {
            sql.Append(" AND project_id = @project_id");
            AddParameter(cmd, "@project_id", projectId.Value.Value);
        }

        if (threadId.HasValue)
        {
            sql.Append(" AND thread_id = @thread_id");
            AddParameter(cmd, "@thread_id", threadId.Value.Value);
        }

        sql.Append(" ORDER BY user_id, conn_id;");
        cmd.CommandText = sql.ToString();

        var results = new List<PresenceEntry>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            results.Add(new PresenceEntry(
                WorkspaceId: new WorkspaceId(reader.GetString(0)),
                UserId: new UserId(reader.GetString(1)),
                ConnectionId: reader.GetString(2),
                ProjectId: reader.IsDBNull(3) ? null : new ProjectId(reader.GetString(3)),
                ThreadId: reader.IsDBNull(4) ? null : new ThreadId(reader.GetString(4)),
                State: ParsePresenceState(reader.GetString(5)),
                TypingUntil: reader.IsDBNull(6) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(6)),
                LastSeenAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(7))));
        }

        return results;
    }

    public async ValueTask<int> PruneStalePresenceAsync(TimeSpan maxAge, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfLessThan(maxAge, TimeSpan.Zero);

        long cutoffMs = _timeProvider.GetUtcNow().Subtract(maxAge).ToUnixTimeMilliseconds();
        return await _writeExecutor.ExecuteAsync(async (unit, innerCt) =>
        {
            await using var cmd = unit.Connection.CreateCommand();
            cmd.Transaction = unit.Transaction;
            cmd.CommandText = StreamSqlStatements.PrunePresence;
            AddParameter(cmd, "@cutoff_ms", cutoffMs);
            return await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
        }, ct).ConfigureAwait(false);
    }

    private static string FormatPresenceState(PresenceState state) => state switch
    {
        PresenceState.Online => "online",
        PresenceState.Away => "away",
        PresenceState.Typing => "typing",
        _ => throw new ArgumentOutOfRangeException(nameof(state), state, "Unsupported presence state.")
    };

    private static PresenceState ParsePresenceState(string state) => state switch
    {
        "online" => PresenceState.Online,
        "away" => PresenceState.Away,
        "typing" => PresenceState.Typing,
        _ => throw new InvalidOperationException($"Unknown presence state '{state}'.")
    };
}
