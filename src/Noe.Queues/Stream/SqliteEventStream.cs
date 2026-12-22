using System.Data;
using System.Data.Common;
using System.Globalization;
using System.Runtime.CompilerServices;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Stream;

/// <summary>
/// Real-time stream engine backed by <c>noe-stream.db</c> with a bounded in-memory ring buffer,
/// indexed bound-parameter replay queries, retention floor enforcement, and presence tracking.
/// </summary>
public sealed partial class SqliteEventStream : IEventStream
{
    private const int CachedReplaySqlMaxTopics = 64;
    private static readonly string?[] CachedBoundTopicReplaySql = new string?[CachedReplaySqlMaxTopics + 1];
    private static readonly string[] BoundTopicParamNames = CreateBoundTopicParamNames(CachedReplaySqlMaxTopics);

    private readonly IStreamWriteExecutor _writeExecutor;
    private readonly ICommitNotifier _commitNotifier;
    private readonly Func<CancellationToken, ValueTask<DbConnection>> _readConnectionFactory;
    private readonly StreamEngineOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly StreamRingBuffer _ring;
    private readonly ConditionalWeakTable<DbConnection, SqliteStreamCommandCache> _commandCaches = new();

    private long _retentionFloor;
    private int _metaInitialized;
    private long _ringHits;
    private long _sqliteReplayReads;

    public SqliteEventStream(
        IStreamWriteExecutor writeExecutor,
        ICommitNotifier commitNotifier,
        Func<CancellationToken, ValueTask<DbConnection>> readConnectionFactory,
        StreamEngineOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _writeExecutor = writeExecutor ?? throw new ArgumentNullException(nameof(writeExecutor));
        _commitNotifier = commitNotifier ?? throw new ArgumentNullException(nameof(commitNotifier));
        _readConnectionFactory = readConnectionFactory ?? throw new ArgumentNullException(nameof(readConnectionFactory));
        _options = options ?? new StreamEngineOptions();
        _options.Validate();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _ring = new StreamRingBuffer(_options.InMemoryRingCapacity);
    }

    public SqliteEventStream(
        IStreamWriteExecutor writeExecutor,
        ICommitNotifier commitNotifier,
        string readConnectionString,
        StreamEngineOptions? options = null,
        TimeProvider? timeProvider = null)
        : this(
            writeExecutor,
            commitNotifier,
            CreateConnectionFactory(readConnectionString),
            options,
            timeProvider)
    {
    }

    public long RetentionFloor => Volatile.Read(ref _retentionFloor);

    public long HeadSeq => _ring.HeadSeq;

    public long RingHits => Interlocked.Read(ref _ringHits);

    public long SqliteReplayReads => Interlocked.Read(ref _sqliteReplayReads);

    public int RingCount => _ring.Count;

    /// <summary>
    /// Loads <c>retention_floor</c> from <c>stream_meta</c> and warms the in-memory ring buffer
    /// from the tail of <c>stream_events</c>.
    /// </summary>
    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        await using var connection = await OpenReadConnectionAsync(ct).ConfigureAwait(false);

        long floor = await ReadRetentionFloorAsync(connection, ct).ConfigureAwait(false);
        Volatile.Write(ref _retentionFloor, floor);
        Volatile.Write(ref _metaInitialized, 1);

        long dbMaxSeq;
        await using (var maxCmd = connection.CreateCommand())
        {
            maxCmd.CommandText = StreamSqlStatements.SelectMaxStreamSeq;
            object? scalar = await maxCmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
            dbMaxSeq = scalar is long l ? l : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
        }

        if (_options.InMemoryRingCapacity == 0 || dbMaxSeq == 0)
        {
            _ring.InitializeFromSnapshot([], dbMaxSeq, floor, truncated: false);
            return;
        }

        int fetchLimit = _options.InMemoryRingCapacity + 1;
        var tail = new List<StreamEntry>(Math.Min(fetchLimit, 1024));
        await using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = StreamSqlStatements.SelectTailEvents;
            AddParameter(cmd, "@limit", fetchLimit);
            await using var reader = await cmd.ExecuteReaderAsync(ct).ConfigureAwait(false);
            while (await reader.ReadAsync(ct).ConfigureAwait(false))
            {
                tail.Add(ReadStreamEntry(reader));
            }
        }

        bool truncated = tail.Count > _options.InMemoryRingCapacity;
        if (truncated)
        {
            tail.RemoveAt(0);
        }

        _ring.InitializeFromSnapshot(tail, dbMaxSeq, floor, truncated);
    }

    private SqliteStreamCommandCache GetCommandCache(DbConnection connection) =>
        _commandCaches.GetOrCreateValue(connection);

    private static ValueTask<long> ReadRetentionFloorAsync(DbConnection connection, CancellationToken ct) =>
        ReadRetentionFloorAsync(connection, transaction: null, ct);

    private static async ValueTask<long> ReadRetentionFloorAsync(
        DbConnection connection,
        DbTransaction? transaction,
        CancellationToken ct)
    {
        await using var cmd = connection.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = StreamSqlStatements.SelectRetentionFloor;
        object? scalar = await cmd.ExecuteScalarAsync(ct).ConfigureAwait(false);
        return scalar is null or DBNull ? 0L : Convert.ToInt64(scalar, CultureInfo.InvariantCulture);
    }

    private async ValueTask<DbConnection> OpenReadConnectionAsync(CancellationToken ct)
    {
        var connection = await _readConnectionFactory(ct).ConfigureAwait(false);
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

    private static StreamEntry ReadStreamEntry(DbDataReader reader) =>
        new(
            Seq: reader.GetInt64(0),
            Topic: new TopicKey(reader.GetString(1)),
            WorkspaceId: new WorkspaceId(reader.GetString(2)),
            ProjectId: reader.IsDBNull(3) ? null : new ProjectId(reader.GetString(3)),
            ThreadId: reader.IsDBNull(4) ? null : new ThreadId(reader.GetString(4)),
            Kind: reader.GetString(5),
            PayloadJson: reader.GetString(6),
            Revision: reader.IsDBNull(7) ? null : reader.GetInt64(7),
            CreatedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(8)));

    private static void AddParameter(DbCommand command, string name, object? value)
    {
        var parameter = command.CreateParameter();
        parameter.ParameterName = name;
        parameter.Value = value ?? DBNull.Value;
        command.Parameters.Add(parameter);
    }
}
