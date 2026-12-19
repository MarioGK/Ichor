using System.Data.Common;
using System.Security.Cryptography;
using Microsoft.Data.Sqlite;

namespace Noe.Queues.Engine;

/// <summary>
/// Per-connection cache of prepared hot-path <see cref="DbCommand"/> instances for
/// <see cref="SqliteQueueEngine"/>. Keyed externally via <see cref="System.Runtime.CompilerServices.ConditionalWeakTable{TKey, TValue}"/>
/// so connections can be collected/disposed cleanly without leaks.
/// </summary>
internal sealed class SqliteQueueCommandCache : IDisposable
{
    private static readonly object BoxedZero = 0;
    private static readonly object BoxedOne = 1;
    private static readonly object BoxedEight = 8;
    private static readonly object BoxedZeroLong = 0L;

    private CachedEnqueueCommand? _enqueue;
    private CachedDequeueCommand? _dequeue;
    private CachedAckCommand? _ack;
    private CachedNackCommand? _nack;
    private CachedExtendCommand? _extend;
    private CachedSelectEligibleGroupHeadCommand? _selectGroupHead;
    private CachedLookupActiveDedupeReceiptCommand? _lookupDedupeReceipt;
    private CachedLookupByIdempotencyKeyCommand? _lookupByIdemKey;
    private int _disposed;

    public CachedEnqueueCommand RentEnqueue(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _enqueue, null) ?? new CachedEnqueueCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnEnqueue(CachedEnqueueCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _enqueue, command);
    }

    public CachedDequeueCommand RentDequeue(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _dequeue, null) ?? new CachedDequeueCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnDequeue(CachedDequeueCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _dequeue, command);
    }

    public CachedAckCommand RentAck(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _ack, null) ?? new CachedAckCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnAck(CachedAckCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _ack, command);
    }

    public CachedNackCommand RentNack(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _nack, null) ?? new CachedNackCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnNack(CachedNackCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _nack, command);
    }

    public CachedExtendCommand RentExtend(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _extend, null) ?? new CachedExtendCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnExtend(CachedExtendCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _extend, command);
    }

    public CachedSelectEligibleGroupHeadCommand RentSelectEligibleGroupHead(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _selectGroupHead, null)
            ?? new CachedSelectEligibleGroupHeadCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnSelectEligibleGroupHead(CachedSelectEligibleGroupHeadCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _selectGroupHead, command);
    }

    public CachedLookupActiveDedupeReceiptCommand RentLookupActiveDedupeReceipt(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _lookupDedupeReceipt, null)
            ?? new CachedLookupActiveDedupeReceiptCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnLookupActiveDedupeReceipt(CachedLookupActiveDedupeReceiptCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _lookupDedupeReceipt, command);
    }

    public CachedLookupByIdempotencyKeyCommand RentLookupByIdempotencyKey(DbConnection connection, DbTransaction transaction)
    {
        var cached = Interlocked.Exchange(ref _lookupByIdemKey, null)
            ?? new CachedLookupByIdempotencyKeyCommand(connection, transaction);
        cached.Command.Transaction = transaction;
        return cached;
    }

    public void ReturnLookupByIdempotencyKey(CachedLookupByIdempotencyKeyCommand command)
    {
        command.ResetForCache();
        ReturnSlot(ref _lookupByIdemKey, command);
    }

    public void Dispose()
    {
        Volatile.Write(ref _disposed, 1);
        Interlocked.Exchange(ref _enqueue, null)?.Dispose();
        Interlocked.Exchange(ref _dequeue, null)?.Dispose();
        Interlocked.Exchange(ref _ack, null)?.Dispose();
        Interlocked.Exchange(ref _nack, null)?.Dispose();
        Interlocked.Exchange(ref _extend, null)?.Dispose();
        Interlocked.Exchange(ref _selectGroupHead, null)?.Dispose();
        Interlocked.Exchange(ref _lookupDedupeReceipt, null)?.Dispose();
        Interlocked.Exchange(ref _lookupByIdemKey, null)?.Dispose();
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

    internal sealed class CachedEnqueueCommand : IDisposable
    {
        private readonly DbParameter _seq;
        private readonly DbParameter _q;
        private readonly DbParameter _lane;
        private readonly DbParameter _prio;
        private readonly DbParameter _okey;
        private readonly DbParameter _idem;
        private readonly DbParameter _payload;
        private readonly DbParameter _visible;
        private readonly DbParameter _max;
        private readonly DbParameter _term;
        private readonly DbParameter _actor;
        private readonly DbParameter _runAs;
        private readonly DbParameter _corr;
        private readonly DbParameter _now;
        private readonly byte[] _digestBuffer;

        private int _lastPrio;
        private int _lastMax;
        private long _lastTerm;

        public DbCommand Command { get; }

        public CachedEnqueueCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.Enqueue;

                _digestBuffer = new byte[SHA256.HashSizeInBytes];
                _seq = CreateParam(cmd, "@seq", BoxedZeroLong);
                _q = CreateParam(cmd, "@q", string.Empty);
                _lane = CreateParam(cmd, "@lane", string.Empty);
                _prio = CreateParam(cmd, "@prio", BoxedZero);
                _okey = CreateParam(cmd, "@okey", DBNull.Value);
                _idem = CreateParam(cmd, "@idem", DBNull.Value);
                _payload = CreateParam(cmd, "@payload", DBNull.Value);
                _ = CreateParam(cmd, "@digest", _digestBuffer);
                _visible = CreateParam(cmd, "@visible", BoxedZeroLong);
                _max = CreateParam(cmd, "@max", BoxedEight);
                _term = CreateParam(cmd, "@term", BoxedZeroLong);
                _actor = CreateParam(cmd, "@actor", DBNull.Value);
                _runAs = CreateParam(cmd, "@runAs", DBNull.Value);
                _corr = CreateParam(cmd, "@corr", DBNull.Value);
                _now = CreateParam(cmd, "@now", BoxedZeroLong);

                _lastPrio = 0;
                _lastMax = 8;
                _lastTerm = 0L;

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(
            long seq,
            string queueName,
            string laneDb,
            int priority,
            string? orderingKey,
            string? idempotencyKey,
            string payloadJson,
            ReadOnlySpan<byte> digestBytes,
            long visibleAtMs,
            int maxAttempts,
            long authorityTerm,
            string? actorUserId,
            string? runAs,
            string? correlationId,
            long nowMs)
        {
            digestBytes.CopyTo(_digestBuffer);

            _seq.Value = seq;
            _q.Value = queueName;
            _lane.Value = laneDb;

            if (priority != _lastPrio)
            {
                _lastPrio = priority;
                _prio.Value = priority == 0 ? BoxedZero : priority;
            }

            _okey.Value = (object?)orderingKey ?? DBNull.Value;
            _idem.Value = (object?)idempotencyKey ?? DBNull.Value;
            _payload.Value = payloadJson;

            object boxedNow = nowMs;
            _now.Value = boxedNow;
            _visible.Value = visibleAtMs == nowMs ? boxedNow : visibleAtMs;

            if (maxAttempts != _lastMax)
            {
                _lastMax = maxAttempts;
                _max.Value = maxAttempts == 8 ? BoxedEight : maxAttempts;
            }

            if (authorityTerm != _lastTerm)
            {
                _lastTerm = authorityTerm;
                _term.Value = authorityTerm == 0L ? BoxedZeroLong : authorityTerm;
            }

            _actor.Value = (object?)actorUserId ?? DBNull.Value;
            _runAs.Value = (object?)runAs ?? DBNull.Value;
            _corr.Value = (object?)correlationId ?? DBNull.Value;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _payload.Value = DBNull.Value;
            _okey.Value = DBNull.Value;
            _idem.Value = DBNull.Value;
            _actor.Value = DBNull.Value;
            _runAs.Value = DBNull.Value;
            _corr.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedDequeueCommand : IDisposable
    {
        private readonly DbParameter _owner;
        private readonly DbParameter _token;
        private readonly DbParameter _leaseExpiresMs;
        private readonly DbParameter _now;
        private readonly DbParameter _q;
        private readonly DbParameter _lane;
        private readonly DbParameter _batch;

        private int _lastBatch;

        public DbCommand Command { get; }

        public CachedDequeueCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.Dequeue;

                _owner = CreateParam(cmd, "@owner", string.Empty);
                _token = CreateParam(cmd, "@token", BoxedZeroLong);
                _leaseExpiresMs = CreateParam(cmd, "@lease_expires_ms", BoxedZeroLong);
                _now = CreateParam(cmd, "@now", BoxedZeroLong);
                _q = CreateParam(cmd, "@q", string.Empty);
                _lane = CreateParam(cmd, "@lane", string.Empty);
                _batch = CreateParam(cmd, "@batch", BoxedOne);
                _lastBatch = 1;

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(
            string leaseOwner,
            long leaseToken,
            long leaseExpiresMs,
            long nowMs,
            string queueName,
            string laneDb,
            int maxBatch)
        {
            _owner.Value = leaseOwner;
            _token.Value = leaseToken;
            _leaseExpiresMs.Value = leaseExpiresMs;
            _now.Value = nowMs;
            _q.Value = queueName;
            _lane.Value = laneDb;

            if (maxBatch != _lastBatch)
            {
                _lastBatch = maxBatch;
                _batch.Value = maxBatch == 1 ? BoxedOne : maxBatch;
            }
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedAckCommand : IDisposable
    {
        private readonly DbParameter _now;
        private readonly DbParameter _id;
        private readonly DbParameter _token;

        public DbCommand Command { get; }

        public CachedAckCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.Ack;

                _now = CreateParam(cmd, "@now", BoxedZeroLong);
                _id = CreateParam(cmd, "@id", BoxedZeroLong);
                _token = CreateParam(cmd, "@token", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(long nowMs, long id, long leaseToken)
        {
            _now.Value = nowMs;
            _id.Value = id;
            _token.Value = leaseToken;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedNackCommand : IDisposable
    {
        private readonly DbParameter _permanent;
        private readonly DbParameter _visibleAtMs;
        private readonly DbParameter _error;
        private readonly DbParameter _now;
        private readonly DbParameter _id;
        private readonly DbParameter _token;

        public DbCommand Command { get; }

        public CachedNackCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.Nack;

                _permanent = CreateParam(cmd, "@permanent", BoxedZero);
                _visibleAtMs = CreateParam(cmd, "@visible_at_ms", BoxedZeroLong);
                _error = CreateParam(cmd, "@error", DBNull.Value);
                _now = CreateParam(cmd, "@now", BoxedZeroLong);
                _id = CreateParam(cmd, "@id", BoxedZeroLong);
                _token = CreateParam(cmd, "@token", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(bool permanent, long visibleAtMs, string formattedError, long nowMs, long id, long leaseToken)
        {
            _permanent.Value = permanent ? BoxedOne : BoxedZero;
            object boxedNow = nowMs;
            _now.Value = boxedNow;
            _visibleAtMs.Value = visibleAtMs == nowMs ? boxedNow : visibleAtMs;
            _error.Value = formattedError;
            _id.Value = id;
            _token.Value = leaseToken;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _error.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedExtendCommand : IDisposable
    {
        private readonly DbParameter _leaseExpiresMs;
        private readonly DbParameter _now;
        private readonly DbParameter _id;
        private readonly DbParameter _token;

        public DbCommand Command { get; }

        public CachedExtendCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.Extend;

                _leaseExpiresMs = CreateParam(cmd, "@lease_expires_ms", BoxedZeroLong);
                _now = CreateParam(cmd, "@now", BoxedZeroLong);
                _id = CreateParam(cmd, "@id", BoxedZeroLong);
                _token = CreateParam(cmd, "@token", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(long leaseExpiresMs, long nowMs, long id, long leaseToken)
        {
            _leaseExpiresMs.Value = leaseExpiresMs;
            _now.Value = nowMs;
            _id.Value = id;
            _token.Value = leaseToken;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedSelectEligibleGroupHeadCommand : IDisposable
    {
        private readonly DbParameter _q;
        private readonly DbParameter _okey;

        public DbCommand Command { get; }

        public CachedSelectEligibleGroupHeadCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.SelectEligibleGroupHead;

                _q = CreateParam(cmd, "@q", string.Empty);
                _okey = CreateParam(cmd, "@okey", DBNull.Value);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(string queueName, string orderingKey)
        {
            _q.Value = queueName;
            _okey.Value = orderingKey;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _okey.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedLookupActiveDedupeReceiptCommand : IDisposable
    {
        private readonly DbParameter _scope;
        private readonly DbParameter _key;
        private readonly DbParameter _now;

        public DbCommand Command { get; }

        public CachedLookupActiveDedupeReceiptCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.LookupActiveDedupeReceipt;

                _scope = CreateParam(cmd, "@scope", string.Empty);
                _key = CreateParam(cmd, "@key", DBNull.Value);
                _now = CreateParam(cmd, "@now", BoxedZeroLong);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(string scope, string key, long nowMs)
        {
            _scope.Value = scope;
            _key.Value = key;
            _now.Value = nowMs;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _key.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }

    internal sealed class CachedLookupByIdempotencyKeyCommand : IDisposable
    {
        private readonly DbParameter _q;
        private readonly DbParameter _idem;

        public DbCommand Command { get; }

        public CachedLookupByIdempotencyKeyCommand(DbConnection connection, DbTransaction transaction)
        {
            var cmd = connection.CreateCommand();
            try
            {
                cmd.Transaction = transaction;
                cmd.CommandText = QueueSqlStatements.LookupByIdempotencyKey;

                _q = CreateParam(cmd, "@q", string.Empty);
                _idem = CreateParam(cmd, "@idem", DBNull.Value);

                PrepareIfSqlite(cmd);
                Command = cmd;
            }
            catch
            {
                cmd.Dispose();
                throw;
            }
        }

        public void Bind(string queueName, string idempotencyKey)
        {
            _q.Value = queueName;
            _idem.Value = idempotencyKey;
        }

        public void ResetForCache()
        {
            Command.Transaction = null;
            _idem.Value = DBNull.Value;
        }

        public void Dispose() => Command.Dispose();
    }
}
