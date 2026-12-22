using System.Buffers;
using System.Collections.Concurrent;
using System.Data.Common;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Security.Cryptography;
using System.Text;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed partial class SqliteQueueEngine : INoeQueue, IQueueMaintenance, IQueueDeadLetterMaintenance, IDisposable
{
    private const string LeaseTokenMetaScope = "__noe_queue_meta__";
    private const string LeaseTokenMetaKey = "lease_token_hwm";
    private const int LeaseTokenTimeShift = 20;
    private const long LeaseTokenBlockSize = 65_536L;
    private const long MaxShiftableTimeMs = (long.MaxValue - LeaseTokenBlockSize) >> LeaseTokenTimeShift;
    private const int PayloadUtf8StackAllocThreshold = 512;
    private const int PayloadUtf8SinglePassMaxChars = 169; // UTF8Encoding.GetMaxByteCount(169) == 510 <= 512
    private const int MaxCachedQueueTopics = 256;

    // Compile-time ordinals matching QueueSqlStatements.Dequeue RETURNING projection.
    private const int DequeueOrdId = 0;
    private const int DequeueOrdSeq = 1;
    private const int DequeueOrdPriority = 2;
    private const int DequeueOrdOrderingKey = 3;
    private const int DequeueOrdIdempotencyKey = 4;
    private const int DequeueOrdPayloadJson = 5;
    private const int DequeueOrdPayloadDigest = 6;
    private const int DequeueOrdAttempts = 7;
    private const int DequeueOrdMaxAttempts = 8;
    private const int DequeueOrdAuthorityTerm = 9;
    private const int DequeueOrdActorUserId = 10;
    private const int DequeueOrdRunAs = 11;
    private const int DequeueOrdCorrelationId = 12;

    private static readonly byte[] LeaseTokenMetaDigest = new byte[32];
    private static readonly Encoding Utf8 = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true);
    private static readonly ConcurrentDictionary<(string Queue, QueueLane Lane), TopicKey> QueueTopicCache = new();
    private static int s_queueTopicCacheCount;

    [ThreadStatic]
    private static byte[]? t_digestReadBuffer;

    private readonly ISqliteWriteExecutor _writeExecutor;
    private readonly ICommitNotifier _commitNotifier;
    private readonly DeadlineScheduler _deadlineScheduler;
    private readonly QueueEngineOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly Random _random;
    private readonly Lock _randomLock = new();
    private readonly Lock _leaseTokenLock = new();
    private readonly SemaphoreSlim _leaseTokenReserveGate = new(1, 1);
    private readonly IDisposable _deadlineRegistration;
    private readonly ConditionalWeakTable<DbConnection, SqliteQueueCommandCache> _commandCaches = new();

    private long _seq;
    private bool _seqInitialized;
    private long _leaseToken;
    private long _leaseTokenBlockEnd;
    private int _disposed;

    private delegate TResult CachedSpanBody<in TCmd, in TState, out TResult>(
        TCmd command,
        TState state,
        ReadOnlySpan<byte> span);

    public SqliteQueueEngine(
        ISqliteWriteExecutor writeExecutor,
        ICommitNotifier commitNotifier,
        DeadlineScheduler deadlineScheduler,
        QueueEngineOptions? options = null,
        TimeProvider? timeProvider = null,
        Random? random = null)
    {
        ArgumentNullException.ThrowIfNull(writeExecutor);
        ArgumentNullException.ThrowIfNull(commitNotifier);
        ArgumentNullException.ThrowIfNull(deadlineScheduler);

        _options = options ?? new QueueEngineOptions();
        _options.Validate();

        _writeExecutor = writeExecutor;
        _commitNotifier = commitNotifier;
        _deadlineScheduler = deadlineScheduler;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _random = random ?? Random.Shared;

        _deadlineRegistration = _deadlineScheduler.RegisterCallback(OnDeadlineDueAsync);
    }

    public static TopicKey QueueTopic(QueueName queue, QueueLane lane)
    {
        ValidateQueueName(queue);
        var key = (queue.Value, lane);
        if (QueueTopicCache.TryGetValue(key, out var cached))
        {
            return cached;
        }

        var topic = new TopicKey($"queue:{queue.Value}:{LaneToDb(lane)}");
        if (Volatile.Read(ref s_queueTopicCacheCount) < MaxCachedQueueTopics && QueueTopicCache.TryAdd(key, topic))
        {
            Interlocked.Increment(ref s_queueTopicCacheCount);
        }

        return topic;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 0)
        {
            _deadlineRegistration.Dispose();
            foreach (var (_, cache) in _commandCaches)
            {
                cache.Dispose();
            }

            _commandCaches.Clear();
            _leaseTokenReserveGate.Dispose();
        }
    }

    private SqliteQueueCommandCache GetCommandCache(DbConnection connection) =>
        _commandCaches.GetOrCreateValue(connection);

    private static TResult ExecuteCached<TCmd, TState, TResult>(
        SqliteQueueCommandCache cache,
        TCmd command,
        Action<SqliteQueueCommandCache, TCmd> returnAction,
        TState state,
        Func<TCmd, TState, TResult> body)
        where TCmd : class, IDisposable
    {
        bool returnToCache = true;
        try
        {
            return body(command, state);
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
                returnAction(cache, command);
            }
            else
            {
                command.Dispose();
            }
        }
    }

    private static TResult ExecuteCachedSpan<TCmd, TState, TResult>(
        SqliteQueueCommandCache cache,
        TCmd command,
        Action<SqliteQueueCommandCache, TCmd> returnAction,
        TState state,
        ReadOnlySpan<byte> span,
        CachedSpanBody<TCmd, TState, TResult> body)
        where TCmd : class, IDisposable
    {
        bool returnToCache = true;
        try
        {
            return body(command, state, span);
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
                returnAction(cache, command);
            }
            else
            {
                command.Dispose();
            }
        }
    }

    private static async ValueTask<TResult> ExecuteCachedAsync<TCmd, TState, TResult>(
        SqliteQueueCommandCache cache,
        TCmd command,
        Action<SqliteQueueCommandCache, TCmd> returnAction,
        TState state,
        Func<TCmd, TState, CancellationToken, ValueTask<TResult>> body,
        CancellationToken ct)
        where TCmd : class, IDisposable
    {
        bool returnToCache = true;
        try
        {
            return await body(command, state, ct).ConfigureAwait(false);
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
                returnAction(cache, command);
            }
            else
            {
                command.Dispose();
            }
        }
    }

    private long NextSeq(DbConnection connection, DbTransaction transaction)
    {
        if (!_seqInitialized)
        {
            using var cmd = connection.CreateCommand();
            cmd.Transaction = transaction;
            cmd.CommandText = "SELECT COALESCE(MAX(seq), 0) FROM queue_items;";
            long maxSeq = Convert.ToInt64(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
            Volatile.Write(ref _seq, maxSeq);
            _seqInitialized = true;
        }

        return Interlocked.Increment(ref _seq);
    }

    private async ValueTask<long> AllocateLeaseTokenAsync(long nowMs, CancellationToken ct)
    {
        lock (_leaseTokenLock)
        {
            if (_leaseToken < _leaseTokenBlockEnd)
            {
                return ++_leaseToken;
            }
        }

        await _leaseTokenReserveGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            long currentLeaseToken;
            lock (_leaseTokenLock)
            {
                if (_leaseToken < _leaseTokenBlockEnd)
                {
                    return ++_leaseToken;
                }

                currentLeaseToken = _leaseToken;
            }

            // Reserve the next block in its own committed write transaction BEFORE any dequeue
            // savepoint runs, and do NOT publish the block in memory until commit succeeds.
            var (reservedFirstToken, newBlockEnd) = await _writeExecutor.ExecuteAsync(
                (unit, _) =>
                {
                    long maxFromItems;
                    using (var maxCmd = unit.Connection.CreateCommand())
                    {
                        maxCmd.Transaction = unit.Transaction;
                        maxCmd.CommandText = "SELECT COALESCE(MAX(lease_token), 0) FROM queue_items;";
                        maxFromItems = Convert.ToInt64(maxCmd.ExecuteScalar(), CultureInfo.InvariantCulture);
                    }

                    long persistedHwm = 0;
                    using (var hwmCmd = unit.Connection.CreateCommand())
                    {
                        hwmCmd.Transaction = unit.Transaction;
                        hwmCmd.CommandText = QueueSqlStatements.SelectLeaseTokenHighWater;
                        AddParam(hwmCmd, "@scope", LeaseTokenMetaScope);
                        AddParam(hwmCmd, "@key", LeaseTokenMetaKey);
                        object? raw = hwmCmd.ExecuteScalar();
                        if (raw is string text && long.TryParse(text, NumberStyles.Integer, CultureInfo.InvariantCulture, out long parsed))
                        {
                            persistedHwm = parsed;
                        }
                    }

                    long timeFloor = ComputeTimeFloor(nowMs);
                    long baseToken = Math.Max(Math.Max(maxFromItems, persistedHwm), Math.Max(currentLeaseToken, timeFloor));
                    long blockEnd = checked(baseToken + LeaseTokenBlockSize);

                    using (var upsertCmd = unit.Connection.CreateCommand())
                    {
                        upsertCmd.Transaction = unit.Transaction;
                        upsertCmd.CommandText = QueueSqlStatements.UpsertLeaseTokenHighWater;
                        AddParam(upsertCmd, "@scope", LeaseTokenMetaScope);
                        AddParam(upsertCmd, "@key", LeaseTokenMetaKey);
                        AddParam(upsertCmd, "@digest", LeaseTokenMetaDigest);
                        AddParam(upsertCmd, "@hwm", blockEnd.ToString(CultureInfo.InvariantCulture));
                        AddParam(upsertCmd, "@now", nowMs);
                        AddParam(upsertCmd, "@max_expires", long.MaxValue);
                        upsertCmd.ExecuteNonQuery();
                    }

                    return ValueTask.FromResult((baseToken + 1, blockEnd));
                },
                ct).ConfigureAwait(false);

            lock (_leaseTokenLock)
            {
                _leaseToken = reservedFirstToken;
                _leaseTokenBlockEnd = newBlockEnd;
            }

            return reservedFirstToken;
        }
        finally
        {
            _leaseTokenReserveGate.Release();
        }
    }

    private void ReclaimUnusedLeaseToken(long leaseToken)
    {
        lock (_leaseTokenLock)
        {
            if (_leaseToken == leaseToken)
            {
                _leaseToken--;
            }
        }
    }

    private static long ComputeTimeFloor(long nowMs) =>
        nowMs > 0 && nowMs <= MaxShiftableTimeMs ? nowMs << LeaseTokenTimeShift : 0L;

    private void RegisterTopic(IWriteUnit unit, TopicKey topic)
    {
        unit.RegisterPostCommitTopic(topic);
        if (_writeExecutor is SqliteWriterActor)
            return;

        if (unit.PostCommitCommitSeq == 0)
            unit.PostCommitCommitSeq = SqliteCommitSequence.Allocate(_commitNotifier);
        else
            SqliteCommitSequence.Observe(_commitNotifier, unit.PostCommitCommitSeq);
    }

    private void PublishTopics(ReadOnlySpan<TopicKey> topics) =>
        _commitNotifier.Publish(topics, SqliteCommitSequence.Allocate(_commitNotifier));

    private long NowMs() => _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();

    private static long ToPositiveMilliseconds(TimeSpan span) =>
        Math.Max(1L, (long)Math.Ceiling(span.TotalMilliseconds));

    private static void ValidateQueueName(QueueName queue)
    {
        if (string.IsNullOrEmpty(queue.Value))
        {
            throw new ArgumentException("QueueName cannot be empty.", nameof(queue));
        }
    }

    private static void ValidateEnqueueRequest(EnqueueRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.PayloadJson);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(request.MaxAttempts);
    }

    private static string FormatFailure(QueueFailure failure)
    {
        string reason = string.IsNullOrWhiteSpace(failure.Reason) ? "unknown_failure" : failure.Reason;
        if (!string.IsNullOrWhiteSpace(failure.Code) && !string.IsNullOrWhiteSpace(failure.Detail))
        {
            return $"{failure.Code}: {reason} ({failure.Detail})";
        }

        if (!string.IsNullOrWhiteSpace(failure.Code))
        {
            return $"{failure.Code}: {reason}";
        }

        if (!string.IsNullOrWhiteSpace(failure.Detail))
        {
            return $"{reason} ({failure.Detail})";
        }

        return reason;
    }

    private static DbParameter AddParam(DbCommand cmd, string name, object value)
    {
        var param = cmd.CreateParameter();
        param.ParameterName = name;
        param.Value = value;
        cmd.Parameters.Add(param);
        return param;
    }

    private static byte[] ReadBlob(DbDataReader reader, int ordinal)
    {
        if (reader.GetValue(ordinal) is byte[] bytes)
        {
            return bytes;
        }

        long length = reader.GetBytes(ordinal, 0, null, 0, 0);
        byte[] buffer = new byte[length];
        reader.GetBytes(ordinal, 0, buffer, 0, buffer.Length);
        return buffer;
    }

    private static Sha256Digest ReadDigest(DbDataReader reader, int ordinal)
    {
        Span<byte> digestBytes = stackalloc byte[SHA256.HashSizeInBytes];
        if (TryReadDigest32(reader, ordinal, digestBytes))
        {
            return DigestFromBytes(digestBytes);
        }

        return DigestFromBytes(ReadBlob(reader, ordinal));
    }

    private static bool TryReadDigest32(DbDataReader reader, int ordinal, Span<byte> destination)
    {
        var buffer = t_digestReadBuffer ??= new byte[SHA256.HashSizeInBytes + 1];
        int read = (int)reader.GetBytes(ordinal, 0, buffer, 0, buffer.Length);
        if (read == SHA256.HashSizeInBytes)
        {
            buffer.AsSpan(0, SHA256.HashSizeInBytes).CopyTo(destination);
            return true;
        }

        return false;
    }

    private static void ComputePayloadDigest(string payloadJson, Span<byte> destination)
    {
        ReadOnlySpan<char> chars = payloadJson.AsSpan();

        if (chars.Length <= PayloadUtf8SinglePassMaxChars)
        {
            Span<byte> utf8Buffer = stackalloc byte[PayloadUtf8StackAllocThreshold];
            int bytesWritten = Utf8.GetBytes(chars, utf8Buffer);
            bool hashed = SHA256.TryHashData(utf8Buffer[..bytesWritten], destination, out _);
            Debug.Assert(hashed);
            return;
        }

        int byteCount = Utf8.GetByteCount(chars);
        if (byteCount <= PayloadUtf8StackAllocThreshold)
        {
            Span<byte> utf8Buffer = stackalloc byte[PayloadUtf8StackAllocThreshold];
            int bytesWritten = Utf8.GetBytes(chars, utf8Buffer);
            bool hashed = SHA256.TryHashData(utf8Buffer[..bytesWritten], destination, out _);
            Debug.Assert(hashed);
            return;
        }

        byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
        try
        {
            int bytesWritten = Utf8.GetBytes(chars, rented);
            bool hashed = SHA256.TryHashData(rented.AsSpan(0, bytesWritten), destination, out _);
            Debug.Assert(hashed);
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(rented);
        }
    }

    private static Sha256Digest DigestFromBytes(ReadOnlySpan<byte> bytes) =>
        new(Convert.ToHexStringLower(bytes));

    internal static string LaneToDb(QueueLane lane) => lane switch
    {
        QueueLane.Control => "control",
        QueueLane.Turns => "turns",
        QueueLane.Titles => "titles",
        QueueLane.Housekeeping => "housekeeping",
        QueueLane.Default => "default",
        _ => throw new ArgumentOutOfRangeException(nameof(lane), lane, "Unknown QueueLane value.")
    };

    internal static QueueLane LaneFromDb(string value) => value switch
    {
        "control" => QueueLane.Control,
        "turns" => QueueLane.Turns,
        "titles" => QueueLane.Titles,
        "housekeeping" => QueueLane.Housekeeping,
        "default" => QueueLane.Default,
        _ => throw new InvalidOperationException($"Unknown queue lane value '{value}'.")
    };

    internal static QueueStatus StatusFromDb(string value) => value switch
    {
        "ready" => QueueStatus.Ready,
        "leased" => QueueStatus.Leased,
        "done" => QueueStatus.Completed,
        "dead" => QueueStatus.Dead,
        "cancelled" => QueueStatus.Cancelled,
        _ => throw new InvalidOperationException($"Unknown queue status value '{value}'.")
    };

    private static async ValueTask ObserveTaskAsync(Task task)
    {
        try
        {
            await task.ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Expected for losing waiter.
        }
        catch
        {
            // Swallow secondary faults on losing waiter to avoid UnobservedTaskException.
        }
    }
}

internal static class QueueValueTaskExtensions
{
    public static async ValueTask AsValueTaskVoid<T>(this ValueTask<T> task)
    {
        _ = await task.ConfigureAwait(false);
    }
}
