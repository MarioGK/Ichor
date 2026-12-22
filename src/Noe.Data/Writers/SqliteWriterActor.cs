using System.Data.Common;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Threading.Channels;
using System.Threading.Tasks.Sources;
using Microsoft.Data.Sqlite;
using Noe.Abstractions.Queues;
using Noe.Primitives;

namespace Noe.Data.Writers;

/// <summary>Keep SQLite writers and deadline publishers above any externally assigned commit sequence.</summary>
public static class SqliteCommitSequence
{
    // Custom notifiers need not track sequences supplied by a custom executor. Share the
    // floor across all SQLite producers using that notifier, without retaining the notifier.
    private static readonly ConditionalWeakTable<ICommitNotifier, StrongBox<long>> Floors = new();

    public static void Observe(ICommitNotifier notifier, long sequence)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(sequence);
        Advance(Floors.GetOrCreateValue(notifier), sequence, allocate: false);
    }

    public static long Allocate(ICommitNotifier notifier)
    {
        long next = CommitNotifier.AllocateSequence(notifier);
        return Floors.TryGetValue(notifier, out var floor) ? Advance(floor, next, allocate: true) : next;
    }

    private static long Advance(StrongBox<long> floor, long sequence, bool allocate)
    {
        while (true)
        {
            long current = Volatile.Read(ref floor.Value);
            long next = Math.Max(sequence, allocate ? checked(current + 1) : current);
            if (next == current || Interlocked.CompareExchange(ref floor.Value, next, current) == current)
                return next;
        }
    }
}

public sealed class MainSqliteWriterActor(string databasePath, ICommitNotifier notifier, SqliteWriterOptions? options = null)
    : SqliteWriterActor(databasePath, notifier, options, stream: false), ISqliteWriteExecutor
{
    public ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default) =>
        EnqueueAsync(operation, DefaultItemBytes, ct);

    public ValueTask<T> ExecuteAsync<T>(int estimatedBytes, Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default) =>
        EnqueueAsync(operation, estimatedBytes, ct);
}

public sealed class StreamSqliteWriterActor(string databasePath, ICommitNotifier notifier, SqliteWriterOptions? options = null)
    : SqliteWriterActor(databasePath, notifier, options, stream: true), IStreamWriteExecutor
{
    public ValueTask<T> ExecuteAsync<T>(Func<IStreamWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default) =>
        EnqueueAsync(operation, DefaultItemBytes, ct);

    public ValueTask<T> ExecuteAsync<T>(int estimatedBytes, Func<IStreamWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default) =>
        EnqueueAsync(operation, estimatedBytes, ct);
}

/// <summary>
/// One FIFO and one unpooled connection per file. Operations borrow the connection and transaction
/// for their callback only. They must leave transaction control to the actor and avoid re-entering it.
/// Byte limits apply to admission estimates. The executor interfaces carry no payload length, so
/// unsized calls are charged one SQLite page. Use the sized overload for larger payloads.
/// </summary>
public abstract class SqliteWriterActor : IAsyncDisposable
{
    private static readonly TimeSpan TimerJitterTolerance = TimeSpan.FromMicroseconds(250);

    private readonly ICommitNotifier _notifier;
    private readonly SqliteWriterOptions _options;
    private readonly WriterDiagnostics _diagnostics;
    private readonly Channel<IWorkItem> _channel;
    private readonly Task _loop;
    // Scratch topic collections owned exclusively by the single-threaded RunAsync/CommitAsync loop.
    private readonly List<TopicKey> _itemTopics = [];
    private readonly List<TopicKey> _batchTopics = [];
    private readonly HashSet<TopicKey> _batchTopicSet = [];
    private TimeSpan _delay = SqliteWriterOptions.InitialDelay;
    private int _lastBatchSize;

    public string DatabasePath { get; }
    public WriterMetrics Metrics => _diagnostics.Snapshot;
    private protected int DefaultItemBytes => Math.Min(4096, _options.MaxBatchBytes);

    private protected SqliteWriterActor(string databasePath, ICommitNotifier notifier, SqliteWriterOptions? options, bool stream)
    {
        ArgumentNullException.ThrowIfNull(notifier);
        DatabasePath = Path.GetFullPath(databasePath);
        _notifier = notifier;
        _options = options ?? new();
        var pragmas = new SqlitePragmaConfigurator(_options);
        _diagnostics = new(stream ? "noe-stream.db" : "noe.db");
        _channel = Channel.CreateBounded<IWorkItem>(new BoundedChannelOptions(_options.ChannelCapacity)
        {
            SingleReader = true,
            FullMode = BoundedChannelFullMode.Wait
        });

        var owner = new SqliteDatabaseLockFile(DatabasePath);
        var connection = new SqliteConnection();
        try
        {
            connection.ConnectionString = new SqliteConnectionStringBuilder
            {
                DataSource = DatabasePath,
                Pooling = false,
                DefaultTimeout = 5
            }.ToString();
            connection.Open();
            SqlitePragmaConfigurator.InitializeDatabase(connection);
            pragmas.ConfigureWriter(connection, stream);
            _loop = RunAsync(owner, connection);
        }
        catch
        {
            connection.Dispose();
            owner.Dispose();
            throw;
        }
    }

    private protected ValueTask<T> EnqueueAsync<T>(
        Func<IWriteUnitTarget, CancellationToken, ValueTask<T>> operation, int estimatedBytes, CancellationToken ct)
    {
        if (operation is null)
            return ValueTask.FromException<T>(new ArgumentNullException(nameof(operation)));
        if (estimatedBytes < 1 || estimatedBytes > _options.MaxBatchBytes)
            return ValueTask.FromException<T>(new ArgumentOutOfRangeException(nameof(estimatedBytes)));
        if (ct.IsCancellationRequested)
            return ValueTask.FromCanceled<T>(ct);

        var write = new Write<T>(operation, estimatedBytes, ct);
        if (_channel.Writer.TryWrite(write))
            return new ValueTask<T>(write.Task);

        return EnqueueSlowAsync(write, ct);
    }

    private async ValueTask<T> EnqueueSlowAsync<T>(Write<T> write, CancellationToken ct)
    {
        await _channel.Writer.WriteAsync(write, ct).ConfigureAwait(false);
        // Once admitted, cancellation is cooperative. Never report a cancellation for a durable write.
        return await write.Task.ConfigureAwait(false);
    }

    /// <summary>Drain earlier writes, then run exclusively outside any transaction, e.g. for BackupDatabase.</summary>
    public ValueTask RunWithBarrierAsync(
        Func<SqliteConnection, CancellationToken, ValueTask> callback, CancellationToken ct = default)
    {
        if (callback is null)
            return ValueTask.FromException(new ArgumentNullException(nameof(callback)));
        if (ct.IsCancellationRequested)
            return ValueTask.FromCanceled(ct);

        var barrier = new Barrier(callback, ct);
        if (_channel.Writer.TryWrite(barrier))
            return new ValueTask(barrier.Task);

        return RunWithBarrierSlowAsync(barrier, ct);
    }

    private async ValueTask RunWithBarrierSlowAsync(Barrier barrier, CancellationToken ct)
    {
        await _channel.Writer.WriteAsync(barrier, ct).ConfigureAwait(false);
        await barrier.Task.ConfigureAwait(false);
    }

    public ValueTask DisposeAsync()
    {
        _channel.Writer.TryComplete();
        return new(_loop);
    }

    private async Task RunAsync(SqliteDatabaseLockFile owner, SqliteConnection connection)
    {
        // Reverse disposal order: finalize prepared savepoint statements before closing SQLite and releasing the lock file.
        using var ownership = owner;
        using var database = connection;
        using var savepoints = new SavepointStatements();
        var reader = _channel.Reader;
        using var waiter = new ChannelWaiter(reader);
        var batch = new List<IWriteItem>(_options.MaxBatchSize);
        try
        {
            while (await waiter.WaitToReadAsync().ConfigureAwait(false))
            {
                while (reader.TryRead(out var item))
                {
                    if (item is Barrier barrier)
                    {
                        await barrier.RunAsync(connection).ConfigureAwait(false);
                        continue;
                    }

                    batch.Add((IWriteItem)item);
                    var fillTask = FillAsync(batch, waiter);
                    if (!fillTask.IsCompletedSuccessfully)
                        await fillTask.ConfigureAwait(false);

                    while (batch.Count > 0)
                    {
                        int processed = await CommitAsync(connection, savepoints, batch).ConfigureAwait(false);
                        if (processed == batch.Count)
                            batch.Clear();
                        else
                            batch.RemoveRange(0, processed);
                    }
                }
            }
            try { SqlitePragmaConfigurator.Optimize(connection); }
            catch (Exception error) when (error is SqliteException or InvalidOperationException)
            {
                // Shutdown maintenance is best effort. Always release the connection and file lock.
                Trace.TraceWarning("SQLite shutdown optimization failed: {0}", error.Message);
            }
        }
        catch (Exception error)
        {
            _channel.Writer.TryComplete(error);
            foreach (var write in batch)
                write.Fail(error);
            while (reader.TryRead(out var item))
                item.Fail(error);
            throw;
        }
    }

    private ValueTask FillAsync(List<IWriteItem> batch, ChannelWaiter waiter)
    {
        var reader = _channel.Reader;
        int bytes = batch[0].Bytes;
        while (batch.Count < _options.MaxBatchSize && bytes < _options.MaxBatchBytes)
        {
            if (reader.TryPeek(out var next))
            {
                if (next is not IWriteItem write || bytes + write.Bytes > _options.MaxBatchBytes)
                    break;

                reader.TryRead(out _); // This loop owns the only reader.
                batch.Add(write);
                bytes += write.Bytes;
                continue;
            }

            // Avoid Task.Yield() / timer overhead on idle single-item writes; only coalesce when the previous
            // batch saw concurrent arrival pressure (> 1 item) and coalescing is enabled.
            if (_lastBatchSize <= 1 || _options.MaxBatchDelay == TimeSpan.Zero || reader.Completion.IsCompleted)
                break;

            return FillSlowAsync(batch, bytes, waiter);
        }

        // Synchronous drain (waited == false): never escalate _delay when items were already queued.
        if (batch.Count == 1)
            _delay = SqliteWriterOptions.InitialDelay;
        _lastBatchSize = batch.Count;
        return ValueTask.CompletedTask;
    }

    private async ValueTask FillSlowAsync(List<IWriteItem> batch, int bytes, ChannelWaiter waiter)
    {
        var reader = _channel.Reader;
        if (_delay < TimeSpan.FromMilliseconds(1))
        {
            // Avoid rounding a sub-millisecond delay up to a full timer tick or spinning.
            await Task.Yield();
        }
        else if (!await waiter.WaitToReadOrDelayAsync(_delay).ConfigureAwait(false))
        {
            if (batch.Count == 1)
                _delay = SqliteWriterOptions.InitialDelay;
            _lastBatchSize = batch.Count;
            return;
        }

        while (batch.Count < _options.MaxBatchSize && bytes < _options.MaxBatchBytes)
        {
            if (!reader.TryPeek(out var next) || next is not IWriteItem write || bytes + write.Bytes > _options.MaxBatchBytes)
                break;

            reader.TryRead(out _); // This loop owns the only reader.
            batch.Add(write);
            bytes += write.Bytes;
        }

        if (batch.Count == 1)
            _delay = SqliteWriterOptions.InitialDelay;
        else if (batch.Count == _options.MaxBatchSize)
            _delay = TimeSpan.FromTicks(Math.Min(_options.MaxBatchDelay.Ticks, _delay.Ticks * 2));
        _lastBatchSize = batch.Count;
    }

    private async ValueTask<int> CommitAsync(
        SqliteConnection connection,
        SavepointStatements savepoints,
        List<IWriteItem> batch)
    {
        int count = batch.Count;
        bool useSavepoint = count > 1;
        int succeeded = 0;
        long commitStarted = 0;
        bool began = false;
        try
        {
            long started = _options.TimeProvider.GetTimestamp();
            var beginTask = BeginTransactionWithRetryAsync(connection);
            using var transaction = beginTask.IsCompletedSuccessfully
                ? beginTask.Result
                : await beginTask.ConfigureAwait(false);
            began = true;
            for (int i = 0; i < count; i++)
            {
                // Stop admitting work at the budget. A running operation or fsync cannot be preempted.
                if (i > 0 && _options.TimeProvider.GetElapsedTime(started) >= _options.MaxBatchDuration)
                {
                    count = i;
                    break;
                }

                var write = batch[i];
                try { _diagnostics.Dequeued(write.QueuedAt); }
                catch (Exception) { /* An inline listener must not abort the batch. */ }
                write.Bind(connection, transaction, _itemTopics);
                // Reuse the name only after RELEASE. A failed ROLLBACK TO or RELEASE means
                // isolation was lost, so the outer transaction must fail as a whole.
                // When count == 1, outer transaction rollback provides identical isolation.
                if (useSavepoint)
                    savepoints.Save(connection, transaction);
                try
                {
                    write.Token.ThrowIfCancellationRequested();
                    var applyTask = write.ApplyAsync();
                    if (!applyTask.IsCompletedSuccessfully)
                        await applyTask.ConfigureAwait(false);
                }
                catch (Exception error)
                {
                    if (useSavepoint)
                        savepoints.Rollback(connection, transaction);
                    write.Error = error;
                }
                finally
                {
                    write.Detach();
                }
                if (useSavepoint)
                    savepoints.Release(connection, transaction);

                if (write.Error is null)
                {
                    succeeded++;
                    if (_itemTopics.Count > 0)
                        AddBatchTopics();
                }
                if (_itemTopics.Count > 0)
                    _itemTopics.Clear();
            }

            if (succeeded > 0)
            {
                commitStarted = Stopwatch.GetTimestamp();
                var commitTask = CommitTransactionWithRetryAsync(transaction);
                if (!commitTask.IsCompletedSuccessfully)
                    await commitTask.ConfigureAwait(false);
            }
            else
            {
                transaction.Rollback();
                _diagnostics.RolledBack();
            }
        }
        catch (Exception error)
        {
            // Disposing an incomplete transaction above rolls it back before any receipts are released.
            ClearScratchTopics();
            if (began)
                _diagnostics.RolledBack();
            RecordBatch(count);
            for (int i = 0; i < count; i++)
                batch[i].Fail(error);
            return count;
        }

        long seq = 0;
        try
        {
            if (succeeded > 0)
            {
                seq = SqliteCommitSequence.Allocate(_notifier);
                try { _diagnostics.Committed(seq, commitStarted); }
                catch (Exception) { /* Always publish committed topics, even if a listener failed. */ }
                if (_batchTopics.Count > 0)
                    _notifier.Publish(CollectionsMarshal.AsSpan(_batchTopics), seq);
            }
        }
        catch (Exception error)
        {
            // COMMIT is durable. A broken notifier must never prompt a caller to repeat a write.
            Trace.TraceWarning("SQLite post-commit notification failed: {0}", error.Message);
        }
        finally
        {
            ClearScratchTopics();
            RecordBatch(count);
            for (int i = 0; i < count; i++)
            {
                var write = batch[i];
                if (write.Error is { } error)
                    write.Fail(error);
                else
                    write.Succeed(seq);
            }
        }
        return count;
    }

    private void AddBatchTopics()
    {
        int itemCount = _itemTopics.Count;
        if (_batchTopics.Count == 0 && itemCount == 1)
        {
            _batchTopics.Add(_itemTopics[0]);
            return;
        }

        if (_batchTopicSet.Count == 0)
        {
            if (_batchTopics.Count == 0)
            {
                var first = _itemTopics[0];
                _batchTopics.Add(first);
                for (int j = 1; j < itemCount; j++)
                {
                    var topic = _itemTopics[j];
                    if (topic == first)
                        continue;

                    _batchTopicSet.Add(first);
                    AddUniqueBatchTopic(topic);
                    for (int k = j + 1; k < itemCount; k++)
                        AddUniqueBatchTopic(_itemTopics[k]);
                    return;
                }
                return;
            }

            var existing = _batchTopics[0];
            for (int j = 0; j < itemCount; j++)
            {
                var topic = _itemTopics[j];
                if (topic == existing)
                    continue;

                _batchTopicSet.Add(existing);
                AddUniqueBatchTopic(topic);
                for (int k = j + 1; k < itemCount; k++)
                    AddUniqueBatchTopic(_itemTopics[k]);
                return;
            }
            return;
        }

        for (int j = 0; j < itemCount; j++)
            AddUniqueBatchTopic(_itemTopics[j]);
    }

    private void AddUniqueBatchTopic(TopicKey topic)
    {
        if (_batchTopicSet.Add(topic))
            _batchTopics.Add(topic);
    }

    private void ClearScratchTopics()
    {
        if (_itemTopics.Count > 0)
            _itemTopics.Clear();
        if (_batchTopics.Count > 0)
            _batchTopics.Clear();
        if (_batchTopicSet.Count > 0)
            _batchTopicSet.Clear();
    }

    private void RecordBatch(int count)
    {
        try { _diagnostics.Batch(count); }
        catch (Exception)
        {
            // Meter listeners run inline. Their failures must never change a transaction's receipts.
        }
    }

    private ValueTask<SqliteTransaction> BeginTransactionWithRetryAsync(SqliteConnection connection)
    {
        try
        {
            return new ValueTask<SqliteTransaction>(connection.BeginTransaction(deferred: false));
        }
        catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6)
        {
            return RetryBusySlowAsync(connection, static db => db.BeginTransaction(deferred: false));
        }
    }

    private ValueTask CommitTransactionWithRetryAsync(SqliteTransaction transaction)
    {
        try
        {
            transaction.Commit();
            return ValueTask.CompletedTask;
        }
        catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6)
        {
            return RetryBusyCommitAsync(transaction);
        }
    }

    private async ValueTask RetryBusyCommitAsync(SqliteTransaction transaction)
    {
        await RetryBusySlowAsync(transaction, static tx =>
        {
            tx.Commit();
            return 0;
        }).ConfigureAwait(false);
    }

    // Retry transaction boundaries only. Re-running a caller's callback could repeat side effects.
    private async ValueTask<T> RetryBusySlowAsync<TState, T>(TState state, Func<TState, T> action)
    {
        _diagnostics.Busy();
        _diagnostics.Retried();
        await Task.Delay(TimeSpan.FromMilliseconds(Random.Shared.Next(1, (2 << 0) + 1)), _options.TimeProvider)
            .ConfigureAwait(false);
        for (int retry = 1; ; retry++)
        {
            try
            {
                return action(state);
            }
            catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6)
            {
                _diagnostics.Busy();
                if (retry == 5)
                    throw;

                _diagnostics.Retried();
                await Task.Delay(TimeSpan.FromMilliseconds(Random.Shared.Next(1, (2 << retry) + 1)), _options.TimeProvider)
                    .ConfigureAwait(false);
            }
        }
    }

    /// <summary>
    /// Reusable prepared SQLite statements for per-item savepoint isolation on the actor's single connection.
    /// Finalized cleanly before the connection is closed.
    /// </summary>
    private sealed class SavepointStatements : IDisposable
    {
        private SQLitePCL.sqlite3? _handle;
        private SQLitePCL.sqlite3_stmt? _save;
        private SQLitePCL.sqlite3_stmt? _rollback;
        private SQLitePCL.sqlite3_stmt? _release;

        public void Save(SqliteConnection connection, SqliteTransaction transaction)
        {
            if (TryGetStatement(connection, transaction, ref _save, "SAVEPOINT noe_item;", out var handle, out var stmt))
                ExecuteStatement(handle, stmt);
            else
                transaction.Save("noe_item");
        }

        public void Rollback(SqliteConnection connection, SqliteTransaction transaction)
        {
            if (TryGetStatement(connection, transaction, ref _rollback, "ROLLBACK TO SAVEPOINT noe_item;", out var handle, out var stmt))
                ExecuteStatement(handle, stmt);
            else
                transaction.Rollback("noe_item");
        }

        public void Release(SqliteConnection connection, SqliteTransaction transaction)
        {
            if (TryGetStatement(connection, transaction, ref _release, "RELEASE SAVEPOINT noe_item;", out var handle, out var stmt))
                ExecuteStatement(handle, stmt);
            else
                transaction.Release("noe_item");
        }

        private bool TryGetStatement(
            SqliteConnection connection,
            SqliteTransaction transaction,
            ref SQLitePCL.sqlite3_stmt? stmt,
            string sql,
            out SQLitePCL.sqlite3 handle,
            out SQLitePCL.sqlite3_stmt prepared)
        {
            if (transaction.Connection == connection && connection.Handle is { IsInvalid: false, IsClosed: false } activeHandle)
            {
                if (!ReferenceEquals(_handle, activeHandle))
                {
                    FinalizeAll();
                    _handle = activeHandle;
                }

                if (stmt is null || stmt.IsInvalid || stmt.IsClosed)
                {
                    int rc = SQLitePCL.raw.sqlite3_prepare_v2(activeHandle, sql, out var nextStmt);
                    if (rc != SQLitePCL.raw.SQLITE_OK)
                    {
                        nextStmt?.Dispose();
                        SqliteException.ThrowExceptionForRC(rc, activeHandle);
                    }

                    stmt = nextStmt;
                }

                handle = activeHandle;
                prepared = stmt!;
                return true;
            }

            handle = null!;
            prepared = null!;
            return false;
        }

        private static void ExecuteStatement(SQLitePCL.sqlite3 handle, SQLitePCL.sqlite3_stmt stmt)
        {
            int stepRc = SQLitePCL.raw.sqlite3_step(stmt);
            int resetRc = SQLitePCL.raw.sqlite3_reset(stmt);
            if (stepRc != SQLitePCL.raw.SQLITE_DONE && stepRc != SQLitePCL.raw.SQLITE_OK)
                SqliteException.ThrowExceptionForRC(stepRc, handle);
            if (resetRc != SQLitePCL.raw.SQLITE_OK)
                SqliteException.ThrowExceptionForRC(resetRc, handle);
        }

        private void FinalizeAll()
        {
            FinalizeStmt(ref _save);
            FinalizeStmt(ref _rollback);
            FinalizeStmt(ref _release);
            _handle = null;
        }

        private static void FinalizeStmt(ref SQLitePCL.sqlite3_stmt? stmt)
        {
            var current = stmt;
            stmt = null;
            if (current is not null && !current.IsInvalid && !current.IsClosed)
                _ = SQLitePCL.raw.sqlite3_finalize(current);
            current?.Dispose();
        }

        public void Dispose() => FinalizeAll();
    }

    /// <summary>
    /// Single-reader waiter combining ChannelReader.WaitToReadAsync with a reusable timer so adaptive
    /// batch coalescing neither allocates a CancellationTokenSource nor throws OperationCanceledException.
    /// </summary>
    private sealed class ChannelWaiter : IValueTaskSource<bool>, IDisposable
    {
        private readonly ChannelReader<IWorkItem> _reader;
        private readonly Lock _gate = new();
        private readonly Timer _timer;
        private readonly Action _onChannelReady;
        private ManualResetValueTaskSourceCore<bool> _core;
        private ValueTask<bool> _pendingWait;
        private TimeSpan _delay;
        private long _waitStartedAt;
        private bool _waitInFlight;
        private bool _awaiting;
        private bool _timerActive;
        private bool _disposed;

        public ChannelWaiter(ChannelReader<IWorkItem> reader)
        {
            _reader = reader;
            _core.RunContinuationsAsynchronously = true;
            _onChannelReady = OnChannelReady;
            _timer = new Timer(static state => ((ChannelWaiter)state!).OnTimer(), this, Timeout.Infinite, Timeout.Infinite);
        }

        public ValueTask<bool> WaitToReadAsync()
        {
            if (_reader.TryPeek(out _))
                return new ValueTask<bool>(true);
            if (_reader.Completion.IsCompleted)
                return new ValueTask<bool>(false);

            return WaitCore(Timeout.InfiniteTimeSpan);
        }

        public ValueTask<bool> WaitToReadOrDelayAsync(TimeSpan delay)
        {
            if (_reader.TryPeek(out _))
                return new ValueTask<bool>(true);
            if (_reader.Completion.IsCompleted)
                return new ValueTask<bool>(false);

            return WaitCore(delay);
        }

        private ValueTask<bool> WaitCore(TimeSpan delay)
        {
            short token;
            bool needStart;
            lock (_gate)
            {
                _core.Reset();
                token = _core.Version;
                _awaiting = true;
                _timerActive = false;
                needStart = !_waitInFlight;
                if (needStart)
                    _waitInFlight = true;
            }

            if (needStart)
            {
                var wait = _reader.WaitToReadAsync();
                if (wait.IsCompleted)
                {
                    try
                    {
                        return new ValueTask<bool>(wait.GetAwaiter().GetResult());
                    }
                    finally
                    {
                        lock (_gate)
                        {
                            _waitInFlight = false;
                            _awaiting = false;
                        }
                    }
                }

                _pendingWait = wait;
                wait.ConfigureAwait(false).GetAwaiter().UnsafeOnCompleted(_onChannelReady);
            }

            if (delay != Timeout.InfiniteTimeSpan)
            {
                lock (_gate)
                {
                    if (_awaiting && !_disposed)
                    {
                        _delay = delay;
                        _waitStartedAt = Stopwatch.GetTimestamp();
                        _timerActive = true;
                        _timer.Change(delay, Timeout.InfiniteTimeSpan);
                    }
                }
            }

            return new ValueTask<bool>(this, token);
        }

        private void OnChannelReady()
        {
            bool result = false;
            Exception? error = null;
            try
            {
                result = _pendingWait.GetAwaiter().GetResult();
            }
            catch (Exception ex)
            {
                error = ex;
            }

            lock (_gate)
            {
                _waitInFlight = false;
                if (!_awaiting)
                    return;

                _awaiting = false;
                if (_timerActive)
                {
                    _timerActive = false;
                    if (!_disposed)
                        _timer.Change(Timeout.Infinite, Timeout.Infinite);
                }

                if (error is not null)
                    _core.SetException(error);
                else
                    _core.SetResult(result);
            }
        }

        private void OnTimer()
        {
            lock (_gate)
            {
                if (_disposed || !_awaiting || !_timerActive)
                    return;

                var remaining = _delay - Stopwatch.GetElapsedTime(_waitStartedAt);
                if (remaining > TimerJitterTolerance)
                {
                    int ms = Math.Max(1, (int)Math.Ceiling(remaining.TotalMilliseconds));
                    _timer.Change(ms, Timeout.Infinite);
                    return;
                }

                _timerActive = false;
                _awaiting = false;
                _core.SetResult(false);
            }
        }

        bool IValueTaskSource<bool>.GetResult(short token) => _core.GetResult(token);

        ValueTaskSourceStatus IValueTaskSource<bool>.GetStatus(short token) => _core.GetStatus(token);

        void IValueTaskSource<bool>.OnCompleted(
            Action<object?> continuation, object? state, short token, ValueTaskSourceOnCompletedFlags flags) =>
            _core.OnCompleted(continuation, state, token, flags);

        public void Dispose()
        {
            lock (_gate)
            {
                _disposed = true;
                _timerActive = false;
                _timer.Dispose();
            }
        }
    }

    private protected interface IWriteUnitTarget : IWriteUnit, IStreamWriteUnit;

    private interface IWorkItem
    {
        CancellationToken Token { get; }
        void Fail(Exception error);
    }

    private interface IWriteItem : IWorkItem, IWriteUnitTarget
    {
        long QueuedAt { get; }
        int Bytes { get; }
        Exception? Error { get; set; }
        void Bind(SqliteConnection connection, SqliteTransaction transaction, List<TopicKey> activeTopics);
        void Detach();
        ValueTask ApplyAsync();
        void Succeed(long commitSeq);
    }

    private sealed class Barrier(Func<SqliteConnection, CancellationToken, ValueTask> callback, CancellationToken ct)
        : TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously), IWorkItem
    {
        public CancellationToken Token { get; } = ct;

        public async ValueTask RunAsync(SqliteConnection connection)
        {
            try
            {
                Token.ThrowIfCancellationRequested();
                await callback(connection, Token).ConfigureAwait(false);
                SetResult();
            }
            catch (Exception error)
            {
                Fail(error);
            }
        }

        public void Fail(Exception error)
        {
            if (error is OperationCanceledException canceled)
                TrySetCanceled(canceled.CancellationToken);
            else
                TrySetException(error);
        }
    }

    private sealed class Write<T>(
        Func<IWriteUnitTarget, CancellationToken, ValueTask<T>> operation, int bytes, CancellationToken ct)
        : TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously), IWriteItem
    {
        private Func<IWriteUnitTarget, CancellationToken, ValueTask<T>>? _operation = operation;
        private T _result = default!;
        private SqliteConnection? _connection;
        private SqliteTransaction? _transaction;
        private List<TopicKey>? _activeTopics;

        public CancellationToken Token { get; } = ct;
        public long QueuedAt { get; } = Stopwatch.GetTimestamp();
        public int Bytes { get; } = bytes;
        public Exception? Error { get; set; }
        public DbConnection Connection => _connection!;
        public DbTransaction Transaction => _transaction!;
        public long PostCommitCommitSeq { get; set; }

        public void Bind(SqliteConnection connection, SqliteTransaction transaction, List<TopicKey> activeTopics)
        {
            _connection = connection;
            _transaction = transaction;
            _activeTopics = activeTopics;
        }

        public void Detach()
        {
            _activeTopics = null;
            _connection = null;
            // Clear transaction reference for every normal caller; retain only when the callback
            // explicitly returned this write unit itself (e.g. transaction-identity assertions in tests).
            if (!ReferenceEquals(_result, this))
                _transaction = null;
        }

        public void RegisterPostCommitTopic(TopicKey topic) => _activeTopics?.Add(topic);

        public ValueTask ApplyAsync()
        {
            var op = _operation!;
            _operation = null;
            var task = op(this, Token);
            if (task.IsCompletedSuccessfully)
            {
                _result = task.Result;
                return ValueTask.CompletedTask;
            }

            return AwaitApplyAsync(task);
        }

        private async ValueTask AwaitApplyAsync(ValueTask<T> task) =>
            _result = await task.ConfigureAwait(false);

        public void Succeed(long commitSeq)
        {
            PostCommitCommitSeq = commitSeq;
            var result = _result;
            _result = default!;
            SetResult(result);
        }

        public void Fail(Exception error)
        {
            _operation = null;
            _result = default!;
            _activeTopics = null;
            _connection = null;
            _transaction = null;
            if (error is OperationCanceledException canceled)
                TrySetCanceled(canceled.CancellationToken);
            else
                TrySetException(error);
        }
    }
}
