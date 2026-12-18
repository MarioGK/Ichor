using System.Data;
using System.Data.Common;
using System.Globalization;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Stream;

/// <summary>
/// Projects durable <c>ui_outbox</c> rows from <c>noe.db</c> into <c>noe-stream.db</c>
/// with idempotent <c>(source_db, source_rev)</c> deduplication and crash-recovery replay.
/// </summary>
public sealed class UiOutboxProjector
{
    public const int DefaultBatchSize = 256;
    public static readonly TopicKey OutboxTopic = new("internal:ui_outbox");

    private const string InsertOutboxRowSql =
        """
        INSERT INTO ui_outbox (
          topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms, projected_at_ms
        ) VALUES (
          @topic, @workspace_id, @project_id, @thread_id, @kind, @payload_json, @revision, @created_at_ms, NULL
        )
        RETURNING id;
        """;

    private const string SelectPendingOutboxSql =
        """
        SELECT id, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms, projected_at_ms
        FROM ui_outbox
        WHERE projected_at_ms IS NULL
        ORDER BY id
        LIMIT @limit;
        """;

    private const string SelectReplayOutboxSql =
        """
        SELECT id, topic, workspace_id, project_id, thread_id, kind, payload_json, revision, created_at_ms, projected_at_ms
        FROM ui_outbox
        WHERE id > @after_id
        ORDER BY id
        LIMIT @limit;
        """;

    private const string MarkProjectedSql =
        """
        UPDATE ui_outbox
        SET projected_at_ms = @projected_at_ms
        WHERE id = @id AND projected_at_ms IS NULL;
        """;

    private readonly ISqliteWriteExecutor _mainWriteExecutor;
    private readonly Func<CancellationToken, ValueTask<DbConnection>> _mainReadConnectionFactory;
    private readonly SqliteEventStream _eventStream;
    private readonly TimeProvider _timeProvider;

    public UiOutboxProjector(
        ISqliteWriteExecutor mainWriteExecutor,
        Func<CancellationToken, ValueTask<DbConnection>> mainReadConnectionFactory,
        SqliteEventStream eventStream,
        TimeProvider? timeProvider = null)
    {
        _mainWriteExecutor = mainWriteExecutor ?? throw new ArgumentNullException(nameof(mainWriteExecutor));
        _mainReadConnectionFactory = mainReadConnectionFactory ?? throw new ArgumentNullException(nameof(mainReadConnectionFactory));
        _eventStream = eventStream ?? throw new ArgumentNullException(nameof(eventStream));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public UiOutboxProjector(
        ISqliteWriteExecutor mainWriteExecutor,
        string mainReadConnectionString,
        SqliteEventStream eventStream,
        TimeProvider? timeProvider = null)
        : this(
            mainWriteExecutor,
            CreateConnectionFactory(mainReadConnectionString),
            eventStream,
            timeProvider)
    {
    }

    /// <summary>
    /// Enqueues a <c>ui_outbox</c> row inside the caller's authoritative <c>noe.db</c> transaction.
    /// Rolls back atomically if the caller's transaction fails.
    /// </summary>
    public static long EnqueueOutboxRow(IWriteUnit unit, UiOutboxEntry entry, TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(unit);
        ArgumentNullException.ThrowIfNull(entry);
        ArgumentException.ThrowIfNullOrWhiteSpace(entry.Kind);
        ArgumentNullException.ThrowIfNull(entry.PayloadJson);

        long createdAtMs = (entry.CreatedAt ?? (timeProvider ?? TimeProvider.System).GetUtcNow())
            .ToUnixTimeMilliseconds();

        using var cmd = unit.Connection.CreateCommand();
        cmd.Transaction = unit.Transaction;
        cmd.CommandText = InsertOutboxRowSql;
        AddParameter(cmd, "@topic", entry.Topic.Value);
        AddParameter(cmd, "@workspace_id", entry.WorkspaceId.Value);
        AddParameter(cmd, "@project_id", entry.ProjectId?.Value);
        AddParameter(cmd, "@thread_id", entry.ThreadId?.Value);
        AddParameter(cmd, "@kind", entry.Kind);
        AddParameter(cmd, "@payload_json", entry.PayloadJson);
        AddParameter(cmd, "@revision", entry.Revision);
        AddParameter(cmd, "@created_at_ms", createdAtMs);

        object? scalar = cmd.ExecuteScalar();
        long id = Convert.ToInt64(scalar, CultureInfo.InvariantCulture);

        if (id > unit.PostCommitCommitSeq)
        {
            unit.PostCommitCommitSeq = id;
        }

        unit.RegisterPostCommitTopic(OutboxTopic);
        return id;
    }

    /// <summary>
    /// Reads pending (unprojected) <c>ui_outbox</c> rows from <c>noe.db</c> in batches,
    /// appends them to <c>noe-stream.db</c> with <c>source_db = 'noe'</c> and <c>source_rev = outbox.id</c>,
    /// and marks them projected in <c>noe.db</c>.
    /// </summary>
    public ValueTask<UiOutboxProjectionResult> ProjectPendingAsync(CancellationToken ct = default) =>
        ProjectPendingAsync(DefaultBatchSize, ct);

    public async ValueTask<UiOutboxProjectionResult> ProjectPendingAsync(int batchSize, CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(batchSize);

        int totalRead = 0;
        int totalInserted = 0;
        int totalDeduplicated = 0;
        long lastOutboxId = 0;
        long lastStreamSeq = 0;

        while (!ct.IsCancellationRequested)
        {
            var rows = await ReadPendingRowsAsync(batchSize, ct).ConfigureAwait(false);
            if (rows.Count == 0)
            {
                break;
            }

            var (inserted, deduped, batchLastSeq) = await ProjectBatchAsync(rows, ct).ConfigureAwait(false);
            totalRead += rows.Count;
            totalInserted += inserted;
            totalDeduplicated += deduped;
            lastOutboxId = rows[^1].Id;
            if (batchLastSeq > lastStreamSeq)
            {
                lastStreamSeq = batchLastSeq;
            }

            if (rows.Count < batchSize)
            {
                break;
            }
        }

        return new UiOutboxProjectionResult(
            ReadCount: totalRead,
            InsertedCount: totalInserted,
            DeduplicatedCount: totalDeduplicated,
            LastOutboxId: lastOutboxId,
            LastStreamSeq: lastStreamSeq);
    }

    /// <summary>
    /// Crash-recovery replay of <c>ui_outbox</c> rows with <c>id &gt; afterOutboxId</c> (including rows
    /// already marked projected), used after <c>noe-stream.db</c> loss or recreation.
    /// Existing rows in <c>noe-stream.db</c> are deduplicated idempotently by <c>(source_db, source_rev)</c>.
    /// </summary>
    public ValueTask<UiOutboxProjectionResult> ReplayFromOutboxAsync(
        long afterOutboxId = 0,
        CancellationToken ct = default) =>
        ReplayFromOutboxAsync(afterOutboxId, DefaultBatchSize, ct);

    public async ValueTask<UiOutboxProjectionResult> ReplayFromOutboxAsync(
        long afterOutboxId,
        int batchSize,
        CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(afterOutboxId);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(batchSize);

        int totalRead = 0;
        int totalInserted = 0;
        int totalDeduplicated = 0;
        long cursorId = afterOutboxId;
        long lastOutboxId = afterOutboxId;
        long lastStreamSeq = 0;

        while (!ct.IsCancellationRequested)
        {
            var rows = await ReadRowsAfterAsync(cursorId, batchSize, ct).ConfigureAwait(false);
            if (rows.Count == 0)
            {
                break;
            }

            var (inserted, deduped, batchLastSeq) = await ProjectBatchAsync(rows, ct).ConfigureAwait(false);
            totalRead += rows.Count;
            totalInserted += inserted;
            totalDeduplicated += deduped;
            cursorId = rows[^1].Id;
            lastOutboxId = cursorId;
            if (batchLastSeq > lastStreamSeq)
            {
                lastStreamSeq = batchLastSeq;
            }

            if (rows.Count < batchSize)
            {
                break;
            }
        }

        return new UiOutboxProjectionResult(
            ReadCount: totalRead,
            InsertedCount: totalInserted,
            DeduplicatedCount: totalDeduplicated,
            LastOutboxId: lastOutboxId,
            LastStreamSeq: lastStreamSeq);
    }

    private async ValueTask<(int Inserted, int Deduplicated, long LastStreamSeq)> ProjectBatchAsync(
        IReadOnlyList<UiOutboxRow> rows,
        CancellationToken ct)
    {
        var appends = new StreamAppend[rows.Count];
        List<long>? unprojectedIds = null;

        for (int i = 0; i < rows.Count; i++)
        {
            var row = rows[i];
            appends[i] = new StreamAppend(
                Topic: row.Topic,
                WorkspaceId: row.WorkspaceId,
                Kind: row.Kind,
                PayloadJson: row.PayloadJson,
                CreatedAt: row.CreatedAt,
                ProjectId: row.ProjectId,
                ThreadId: row.ThreadId,
                SourceDb: StreamSchemaSql.MainSourceDbName,
                SourceRev: row.Id,
                Revision: row.Revision);

            if (!row.ProjectedAt.HasValue)
            {
                unprojectedIds ??= new List<long>(rows.Count);
                unprojectedIds.Add(row.Id);
            }
        }

        var (inserted, deduped, lastStreamSeq) = await _eventStream.AppendBatchAsync(appends, ct).ConfigureAwait(false);

        if (unprojectedIds is { Count: > 0 })
        {
            long projectedAtMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
            await _mainWriteExecutor.ExecuteAsync(async (unit, innerCt) =>
            {
                await using var cmd = unit.Connection.CreateCommand();
                cmd.Transaction = unit.Transaction;
                cmd.CommandText = MarkProjectedSql;

                var projectedParam = cmd.CreateParameter();
                projectedParam.ParameterName = "@projected_at_ms";
                projectedParam.Value = projectedAtMs;
                cmd.Parameters.Add(projectedParam);

                var idParam = cmd.CreateParameter();
                idParam.ParameterName = "@id";
                idParam.Value = 0L;
                cmd.Parameters.Add(idParam);

                await cmd.PrepareAsync(innerCt).ConfigureAwait(false);

                for (int i = 0; i < unprojectedIds.Count; i++)
                {
                    idParam.Value = unprojectedIds[i];
                    await cmd.ExecuteNonQueryAsync(innerCt).ConfigureAwait(false);
                }

                return 0;
            }, ct).ConfigureAwait(false);
        }

        return (inserted, deduped, lastStreamSeq);
    }

    private async ValueTask<List<UiOutboxRow>> ReadPendingRowsAsync(int limit, CancellationToken ct)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SelectPendingOutboxSql;
        AddParameter(cmd, "@limit", limit);
        return await ReadRowsAsync(cmd, ct).ConfigureAwait(false);
    }

    private async ValueTask<List<UiOutboxRow>> ReadRowsAfterAsync(long afterOutboxId, int limit, CancellationToken ct)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);
        await using var cmd = connection.CreateCommand();
        cmd.CommandText = SelectReplayOutboxSql;
        AddParameter(cmd, "@after_id", afterOutboxId);
        AddParameter(cmd, "@limit", limit);
        return await ReadRowsAsync(cmd, ct).ConfigureAwait(false);
    }

    private static async ValueTask<List<UiOutboxRow>> ReadRowsAsync(DbCommand cmd, CancellationToken ct)
    {
        var rows = new List<UiOutboxRow>();
        await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
        while (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            rows.Add(new UiOutboxRow(
                Id: reader.GetInt64(0),
                Topic: new TopicKey(reader.GetString(1)),
                WorkspaceId: new WorkspaceId(reader.GetString(2)),
                ProjectId: reader.IsDBNull(3) ? null : new ProjectId(reader.GetString(3)),
                ThreadId: reader.IsDBNull(4) ? null : new ThreadId(reader.GetString(4)),
                Kind: reader.GetString(5),
                PayloadJson: reader.GetString(6),
                Revision: reader.IsDBNull(7) ? null : reader.GetInt64(7),
                CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)),
                ProjectedAt: reader.IsDBNull(9) ? null : DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(9))));
        }

        return rows;
    }

    private async ValueTask<DbConnection> OpenReadConnectionAsync(CancellationToken ct)
    {
        var connection = await _mainReadConnectionFactory(ct).ConfigureAwait(false);
        if (connection.State != ConnectionState.Open)
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
        }

        return connection;
    }

    private static Func<CancellationToken, ValueTask<DbConnection>> CreateConnectionFactory(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        return async ct =>
        {
            var connection = new SqliteConnection(connectionString);
            await connection.OpenAsync(ct).ConfigureAwait(false);
            return connection;
        };
    }

    private static void AddParameter(DbCommand command, string name, object? value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        command.Parameters.Add(parameter);
    }
}
