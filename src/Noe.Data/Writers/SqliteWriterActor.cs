using System.Data.Common;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Threading.Channels;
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
    private readonly ICommitNotifier _notifier;
    private readonly SqliteWriterOptions _options;
    private readonly WriterDiagnostics _diagnostics;
    private readonly Channel<WorkItem> _channel;
    private readonly Task _loop;
    private TimeSpan _delay = SqliteWriterOptions.InitialDelay;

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
        _channel = Channel.CreateBounded<WorkItem>(new BoundedChannelOptions(_options.ChannelCapacity)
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

    private protected async ValueTask<T> EnqueueAsync<T>(
        Func<WriteUnit, CancellationToken, ValueTask<T>> operation, int estimatedBytes, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(operation);
        if (estimatedBytes < 1 || estimatedBytes > _options.MaxBatchBytes)
            throw new ArgumentOutOfRangeException(nameof(estimatedBytes));

        var write = new Write<T>(operation, estimatedBytes, ct);
        await _channel.Writer.WriteAsync(write, ct).ConfigureAwait(false);
        // Once admitted, cancellation is cooperative. Never report a cancellation for a durable write.
        return await write.Receipt.Task.ConfigureAwait(false);
    }

    /// <summary>Drain earlier writes, then run exclusively outside any transaction, e.g. for BackupDatabase.</summary>
    public async ValueTask RunWithBarrierAsync(
        Func<SqliteConnection, CancellationToken, ValueTask> callback, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(callback);
        var barrier = new Barrier(callback, ct);
        await _channel.Writer.WriteAsync(barrier, ct).ConfigureAwait(false);
        await barrier.Receipt.Task.ConfigureAwait(false);
    }

    public ValueTask DisposeAsync()
    {
        _channel.Writer.TryComplete();
        return new(_loop);
    }

    private async Task RunAsync(SqliteDatabaseLockFile owner, SqliteConnection connection)
    {
        using var ownership = owner;
        using var database = connection;
        var reader = _channel.Reader;
        var batch = new List<Write>(_options.MaxBatchSize);
        try
        {
            await foreach (var item in reader.ReadAllAsync().ConfigureAwait(false))
            {
                if (item is Barrier barrier)
                {
                    await barrier.RunAsync(connection).ConfigureAwait(false);
                    continue;
                }

                batch.Add((Write)item);
                await FillAsync(batch).ConfigureAwait(false);
                while (batch.Count > 0)
                {
                    int processed = await CommitAsync(connection, batch).ConfigureAwait(false);
                    batch.RemoveRange(0, processed);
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

    private async ValueTask FillAsync(List<Write> batch)
    {
        var reader = _channel.Reader;
        int bytes = batch[0].Bytes;
        bool waited = false;
        while (batch.Count < _options.MaxBatchSize && bytes < _options.MaxBatchBytes)
        {
            if (reader.TryPeek(out var next))
            {
                if (next is not Write write || bytes + write.Bytes > _options.MaxBatchBytes)
                    break;

                reader.TryRead(out _); // This loop owns the only reader.
                batch.Add(write);
                bytes += write.Bytes;
                continue;
            }

            if (waited || _options.MaxBatchDelay == TimeSpan.Zero || reader.Completion.IsCompleted)
                break;

            waited = true;
            if (_delay < TimeSpan.FromMilliseconds(1))
            {
                // Avoid rounding a sub-millisecond delay up to a full timer tick or spinning.
                await Task.Yield();
            }
            else
            {
                using var timeout = new CancellationTokenSource(_delay);
                try
                {
                    await reader.WaitToReadAsync(timeout.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (timeout.IsCancellationRequested)
                {
                    break;
                }
            }
        }

        if (batch.Count == 1)
            _delay = SqliteWriterOptions.InitialDelay;
        else if (batch.Count == _options.MaxBatchSize)
            _delay = TimeSpan.FromTicks(Math.Min(_options.MaxBatchDelay.Ticks, _delay.Ticks * 2));
    }

    private async ValueTask<int> CommitAsync(SqliteConnection connection, List<Write> batch)
    {
        int count = batch.Count;
        HashSet<TopicKey> topics = [];
        int succeeded = 0;
        long commitStarted = 0;
        bool began = false;
        try
        {
            long started = _options.TimeProvider.GetTimestamp();
            using var transaction = await RetryBusyAsync(() => connection.BeginTransaction(deferred: false)).ConfigureAwait(false);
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
                var unit = new WriteUnit(connection, transaction);
                // Reuse the name only after RELEASE. A failed ROLLBACK TO or RELEASE means
                // isolation was lost, so the outer transaction must fail as a whole.
                transaction.Save("noe_item");
                try
                {
                    write.Token.ThrowIfCancellationRequested();
                    await write.ApplyAsync(unit).ConfigureAwait(false);
                }
                catch (Exception error)
                {
                    transaction.Rollback("noe_item");
                    write.Error = error;
                }
                transaction.Release("noe_item");

                if (write.Error is null)
                {
                    write.Unit = unit;
                    succeeded++;
                    if (unit.Topics is not null)
                        topics.UnionWith(unit.Topics);
                }
            }

            if (succeeded > 0)
            {
                commitStarted = Stopwatch.GetTimestamp();
                await RetryBusyAsync(() => { transaction.Commit(); return true; }).ConfigureAwait(false);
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
                if (topics.Count > 0)
                    _notifier.Publish([.. topics], seq);
            }
        }
        catch (Exception error)
        {
            // COMMIT is durable. A broken notifier must never prompt a caller to repeat a write.
            Trace.TraceWarning("SQLite post-commit notification failed: {0}", error.Message);
        }
        finally
        {
            RecordBatch(count);
            for (int i = 0; i < count; i++)
            {
                var write = batch[i];
                if (write.Error is { } error)
                    write.Fail(error);
                else
                {
                    write.Unit!.PostCommitCommitSeq = seq;
                    write.Succeed();
                }
            }
        }
        return count;
    }

    private void RecordBatch(int count)
    {
        try { _diagnostics.Batch(count); }
        catch (Exception)
        {
            // Meter listeners run inline. Their failures must never change a transaction's receipts.
        }
    }

    // Retry transaction boundaries only. Re-running a caller's callback could repeat side effects.
    private async ValueTask<T> RetryBusyAsync<T>(Func<T> action)
    {
        for (int retry = 0; ; retry++)
        {
            try
            {
                return action();
            }
            catch (SqliteException error) when (error.SqliteErrorCode is 5 or 6)
            {
                _diagnostics.Busy();
                if (retry == 5)
                    throw;

                _diagnostics.Retried();
                await Task.Delay(Random.Shared.Next(1, (2 << retry) + 1)).ConfigureAwait(false);
            }
        }
    }

    private protected sealed class WriteUnit(SqliteConnection connection, SqliteTransaction transaction)
        : IWriteUnit, IStreamWriteUnit
    {
        public DbConnection Connection => connection;
        public DbTransaction Transaction => transaction;
        public long PostCommitCommitSeq { get; set; }
        public HashSet<TopicKey>? Topics { get; private set; }
        public void RegisterPostCommitTopic(TopicKey topic) => (Topics ??= []).Add(topic);
    }

    private abstract class WorkItem(CancellationToken token)
    {
        public CancellationToken Token { get; } = token;
        public abstract void Fail(Exception error);
    }

    private sealed class Barrier(Func<SqliteConnection, CancellationToken, ValueTask> callback, CancellationToken ct)
        : WorkItem(ct)
    {
        public TaskCompletionSource Receipt { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public async ValueTask RunAsync(SqliteConnection connection)
        {
            try
            {
                Token.ThrowIfCancellationRequested();
                await callback(connection, Token).ConfigureAwait(false);
                Receipt.SetResult();
            }
            catch (Exception error)
            {
                Fail(error);
            }
        }

        public override void Fail(Exception error)
        {
            if (error is OperationCanceledException canceled)
                Receipt.TrySetCanceled(canceled.CancellationToken);
            else
                Receipt.TrySetException(error);
        }
    }

    private abstract class Write(int bytes, CancellationToken ct) : WorkItem(ct)
    {
        public long QueuedAt { get; } = Stopwatch.GetTimestamp();
        public int Bytes { get; } = bytes;
        public WriteUnit? Unit { get; set; }
        public Exception? Error { get; set; }
        public abstract ValueTask ApplyAsync(WriteUnit unit);
        public abstract void Succeed();
    }

    private sealed class Write<T>(Func<WriteUnit, CancellationToken, ValueTask<T>> operation, int bytes, CancellationToken ct)
        : Write(bytes, ct)
    {
        private T _result = default!;
        public TaskCompletionSource<T> Receipt { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public override async ValueTask ApplyAsync(WriteUnit unit) => _result = await operation(unit, Token).ConfigureAwait(false);
        public override void Succeed() => Receipt.SetResult(_result);
        public override void Fail(Exception error)
        {
            if (error is OperationCanceledException canceled)
                Receipt.TrySetCanceled(canceled.CancellationToken);
            else
                Receipt.TrySetException(error);
        }
    }
}
