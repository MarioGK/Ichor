using System.Data.Common;
using Microsoft.Data.Sqlite;
using Noe.Contracts.Queues;

namespace Noe.Queues.Stream;

/// <summary>
/// Per-connection cache of prepared hot-path <see cref="DbCommand"/> instances for
/// <see cref="SqliteEventStream"/>, held via <see cref="System.Runtime.CompilerServices.ConditionalWeakTable{TKey, TValue}"/>
/// so connections can be closed and collected without leaking commands.
/// </summary>
internal sealed class SqliteStreamCommandCache : IDisposable
{
    private static readonly object BoxedZeroLong = 0L;

    private CachedInsertStreamEventCommand? _insert;
    private CachedSelectExistingSourceSeqCommand? _selectExisting;
    private CachedUpsertPresenceCommand? _upsertPresence;
    private CachedDeletePresenceCommand? _deletePresence;
    private int _disposed;

    public CachedInsertStreamEventCommand RentInsert(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _insert, null) ?? new CachedInsertStreamEventCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnInsert(CachedInsertStreamEventCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _insert, command);
    }

    public CachedSelectExistingSourceSeqCommand RentSelectExisting(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _selectExisting, null)
            ?? new CachedSelectExistingSourceSeqCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnSelectExisting(CachedSelectExistingSourceSeqCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _selectExisting, command);
    }

    public CachedUpsertPresenceCommand RentUpsertPresence(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _upsertPresence, null)
            ?? new CachedUpsertPresenceCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnUpsertPresence(CachedUpsertPresenceCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _upsertPresence, command);
    }

    public CachedDeletePresenceCommand RentDeletePresence(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _deletePresence, null)
            ?? new CachedDeletePresenceCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnDeletePresence(CachedDeletePresenceCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _deletePresence, command);
    }

    public void Dispose()
    {
        Volatile.Write(ref _disposed, 1);
        Interlocked.Exchange(ref _insert, null)?.Dispose();
        Interlocked.Exchange(ref _selectExisting, null)?.Dispose();
        Interlocked.Exchange(ref _upsertPresence, null)?.Dispose();
        Interlocked.Exchange(ref _deletePresence, null)?.Dispose();
    }

    private void ReturnSlot<T>(ref T? slot, T command) where T : class, IDisposable
    {
        if (Volatile.Read(ref _disposed) != 0 || Interlocked.CompareExchange(ref slot, command, null) is not null)
        {
            command.Dispose();
            return;
        }

        if (Volatile.Read(ref _disposed) != 0)
        {
            Interlocked.Exchange(ref slot, null)?.Dispose();
        }
    }

    private static DbParameter CreateParam(DbCommand cmd, string name, object initialValue)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = initialValue;
        cmd.Parameters.Add(param);
        return param;
    }

    private static void PrepareIfSqlite(DbCommand cmd)
    {
        if (cmd is SqliteCommand)
        {
            cmd.Prepare();
        }
    }

    internal sealed class CachedInsertStreamEventCommand : IDisposable
    {
        private readonly DbParameter _topic;
        private readonly DbParameter _workspaceId;
        private readonly DbParameter _projectId;
        private readonly DbParameter _threadId;
        private readonly DbParameter _kind;
        private readonly DbParameter _payloadJson;
        private readonly DbParameter _sourceDb;
        private readonly DbParameter _sourceRev;
        private readonly DbParameter _revision;
        private readonly DbParameter _createdAtMs;

        public DbCommand Command { get; }

        public CachedInsertStreamEventCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = StreamSqlStatements.InsertStreamEvent;

                _topic = CreateParam(cmd, "@topic", string.Empty);
                _workspaceId = CreateParam(cmd, "@workspace_id", string.Empty);
                _projectId = CreateParam(cmd, "@project_id", DBNull.Value);
                _threadId = CreateParam(cmd, "@thread_id", DBNull.Value);
                _kind = CreateParam(cmd, "@kind", string.Empty);
                _payloadJson = CreateParam(cmd, "@payload_json", DBNull.Value);
                _sourceDb = CreateParam(cmd, "@source_db", DBNull.Value);
                _sourceRev = CreateParam(cmd, "@source_rev", DBNull.Value);
                _revision = CreateParam(cmd, "@revision", DBNull.Value);
                _createdAtMs = CreateParam(cmd, "@created_at_ms", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(StreamAppend append, long createdAtMs)
        {
            _topic.Value = append.Topic.Value;
            _workspaceId.Value = append.WorkspaceId.Value;
            _projectId.Value = (object?)append.ProjectId?.Value ?? DBNull.Value;
            _threadId.Value = (object?)append.ThreadId?.Value ?? DBNull.Value;
            _kind.Value = append.Kind;
            _payloadJson.Value = append.PayloadJson;
            _sourceDb.Value = (object?)append.SourceDb ?? DBNull.Value;
            _sourceRev.Value = append.SourceRev.HasValue ? append.SourceRev.Value : DBNull.Value;
            _revision.Value = append.Revision.HasValue ? append.Revision.Value : DBNull.Value;
            _createdAtMs.Value = createdAtMs;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _payloadJson.Value = DBNull.Value;
            _projectId.Value = DBNull.Value;
            _threadId.Value = DBNull.Value;
            _sourceDb.Value = DBNull.Value;
            _sourceRev.Value = DBNull.Value;
            _revision.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedSelectExistingSourceSeqCommand : IDisposable
    {
        private readonly DbParameter _sourceDb;
        private readonly DbParameter _sourceRev;

        public DbCommand Command { get; }

        public CachedSelectExistingSourceSeqCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = StreamSqlStatements.SelectExistingSourceSeq;

                _sourceDb = CreateParam(cmd, "@source_db", string.Empty);
                _sourceRev = CreateParam(cmd, "@source_rev", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(string sourceDb, long sourceRev)
        {
            _sourceDb.Value = sourceDb;
            _sourceRev.Value = sourceRev;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _sourceDb.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedUpsertPresenceCommand : IDisposable
    {
        private readonly DbParameter _workspaceId;
        private readonly DbParameter _userId;
        private readonly DbParameter _connId;
        private readonly DbParameter _projectId;
        private readonly DbParameter _threadId;
        private readonly DbParameter _state;
        private readonly DbParameter _typingUntilMs;
        private readonly DbParameter _lastSeenMs;

        public DbCommand Command { get; }

        public CachedUpsertPresenceCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = StreamSqlStatements.UpsertPresence;

                _workspaceId = CreateParam(cmd, "@workspace_id", string.Empty);
                _userId = CreateParam(cmd, "@user_id", string.Empty);
                _connId = CreateParam(cmd, "@conn_id", string.Empty);
                _projectId = CreateParam(cmd, "@project_id", DBNull.Value);
                _threadId = CreateParam(cmd, "@thread_id", DBNull.Value);
                _state = CreateParam(cmd, "@state", string.Empty);
                _typingUntilMs = CreateParam(cmd, "@typing_until_ms", DBNull.Value);
                _lastSeenMs = CreateParam(cmd, "@last_seen_ms", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(PresenceEntry presence, string stateText, long? typingUntilMs, long lastSeenMs)
        {
            _workspaceId.Value = presence.WorkspaceId.Value;
            _userId.Value = presence.UserId.Value;
            _connId.Value = presence.ConnectionId;
            _projectId.Value = (object?)presence.ProjectId?.Value ?? DBNull.Value;
            _threadId.Value = (object?)presence.ThreadId?.Value ?? DBNull.Value;
            _state.Value = stateText;
            _typingUntilMs.Value = typingUntilMs.HasValue ? typingUntilMs.Value : DBNull.Value;
            _lastSeenMs.Value = lastSeenMs;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _projectId.Value = DBNull.Value;
            _threadId.Value = DBNull.Value;
            _typingUntilMs.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedDeletePresenceCommand : IDisposable
    {
        private readonly DbParameter _workspaceId;
        private readonly DbParameter _userId;
        private readonly DbParameter _connId;

        public DbCommand Command { get; }

        public CachedDeletePresenceCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = StreamSqlStatements.DeletePresence;

                _workspaceId = CreateParam(cmd, "@workspace_id", string.Empty);
                _userId = CreateParam(cmd, "@user_id", string.Empty);
                _connId = CreateParam(cmd, "@conn_id", string.Empty);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(string workspaceId, string userId, string connectionId)
        {
            _workspaceId.Value = workspaceId;
            _userId.Value = userId;
            _connId.Value = connectionId;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
        }

        public void Dispose() => Command.Dispose();
    }
}
