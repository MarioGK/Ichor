using System.Data;
using System.Data.Common;
using System.Globalization;
using Noe.Primitives;

namespace Noe.Queues.Engine;

/// <summary>
/// Process-wide zero-polling deadline scheduler backed by an in-memory min-heap
/// and a single <see cref="ITimer"/> armed strictly for the earliest upcoming deadline.
/// </summary>
public sealed class DeadlineScheduler : IAsyncDisposable
{
    // ITimer / Timer maximum due time is uint.MaxValue - 1 milliseconds (~49.7 days).
    private const long MaxTimerDelayMs = 0xFFFFFFFE;
    private static readonly long[] RetryBackoffMs = [250L, 1000L, 5000L];

    private readonly record struct DeadlineEntry(long DeadlineMs, TopicKey? Topic);

    private readonly TimeProvider _timeProvider;
    private readonly Action<Exception>? _onError;
    private readonly Lock _lock = new();
    private readonly Lock _timerApplyLock = new();
    private readonly PriorityQueue<DeadlineEntry, long> _heap = new();
    private readonly HashSet<DeadlineEntry> _entries = [];
    private readonly List<Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask>> _handlers = [];
    private readonly CancellationTokenSource _disposeCts = new();
    private readonly ITimer _timer;

    private TaskCompletionSource<long> _wakeupTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Task _activeProcessingTask = Task.CompletedTask;
    private long? _armedDeadlineMs;
    private long _desiredTimerVersion;
    private long _wakeupEpoch;
    private int _retryAttempt;
    private bool _processing;
    private bool _pendingFire;
    private bool _disposed;

    public DeadlineScheduler(TimeProvider? timeProvider = null, Action<Exception>? onError = null)
    {
        _timeProvider = timeProvider ?? TimeProvider.System;
        _onError = onError;
        _timer = _timeProvider.CreateTimer(
            static state => ((DeadlineScheduler)state!).OnTimerCallback(),
            this,
            Timeout.InfiniteTimeSpan,
            Timeout.InfiniteTimeSpan);
    }

    public long CurrentEpoch => Volatile.Read(ref _wakeupEpoch);

    public int PendingCount
    {
        get
        {
            lock (_lock)
            {
                return _heap.Count;
            }
        }
    }

    public long? NextDeadlineMs
    {
        get
        {
            lock (_lock)
            {
                return _heap.TryPeek(out var entry, out _) ? entry.DeadlineMs : null;
            }
        }
    }

    public IDisposable RegisterCallback(Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask> callback)
    {
        ArgumentNullException.ThrowIfNull(callback);

        lock (_lock)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            _handlers.Add(callback);
        }

        return new CallbackRegistration(this, callback);
    }

    public IDisposable RegisterCallback(Func<CancellationToken, ValueTask> callback)
    {
        ArgumentNullException.ThrowIfNull(callback);
        return RegisterCallback((_, ct) => callback(ct));
    }

    public void Schedule(long deadlineMs) => ScheduleCore(deadlineMs, topic: null);

    public void Schedule(long deadlineMs, TopicKey topic)
    {
        if (string.IsNullOrEmpty(topic.Value))
        {
            throw new ArgumentException("TopicKey cannot be empty.", nameof(topic));
        }

        ScheduleCore(deadlineMs, topic);
    }

    public void Schedule(DateTimeOffset deadline) => ScheduleCore(deadline.ToUnixTimeMilliseconds(), topic: null);

    public void Schedule(DateTimeOffset deadline, TopicKey topic)
    {
        if (string.IsNullOrEmpty(topic.Value))
        {
            throw new ArgumentException("TopicKey cannot be empty.", nameof(topic));
        }

        ScheduleCore(deadline.ToUnixTimeMilliseconds(), topic);
    }

    public async ValueTask SeedFromConnectionAsync(DbConnection connection, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(connection);

        if (connection.State != ConnectionState.Open)
        {
            await connection.OpenAsync(ct).ConfigureAwait(false);
        }

        long nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
        await using var command = connection.CreateCommand();
        command.CommandText = """
            SELECT
              (SELECT MIN(visible_at_ms) FROM queue_items WHERE status = 'ready' AND visible_at_ms > @now),
              (SELECT MIN(lease_expires_ms) FROM queue_items WHERE status = 'leased');
            """;

        var nowParam = command.CreateParameter();
        nowParam.ParameterName = "@now";
        nowParam.Value = nowMs;
        command.Parameters.Add(nowParam);

        await using var reader = await command.ExecuteReaderAsync(ct).ConfigureAwait(false);
        if (await reader.ReadAsync(ct).ConfigureAwait(false))
        {
            if (!reader.IsDBNull(0))
            {
                ScheduleCore(Convert.ToInt64(reader.GetValue(0), CultureInfo.InvariantCulture), topic: null);
            }

            if (!reader.IsDBNull(1))
            {
                ScheduleCore(Convert.ToInt64(reader.GetValue(1), CultureInfo.InvariantCulture), topic: null);
            }
        }
    }

    public ValueTask<long> WaitForWakeupAsync(long afterEpoch, CancellationToken ct = default)
    {
        long current = Volatile.Read(ref _wakeupEpoch);
        if (current > afterEpoch)
        {
            return ValueTask.FromResult(current);
        }

        TaskCompletionSource<long> tcs;
        lock (_lock)
        {
            current = _wakeupEpoch;
            if (current > afterEpoch)
            {
                return ValueTask.FromResult(current);
            }

            if (_disposed)
            {
                return ValueTask.FromCanceled<long>(new CancellationToken(canceled: true));
            }

            tcs = _wakeupTcs;
        }

        if (!ct.CanBeCanceled)
        {
            return new ValueTask<long>(tcs.Task);
        }

        return new ValueTask<long>(tcs.Task.WaitAsync(ct));
    }

    public async ValueTask DisposeAsync()
    {
        Task activeTask;
        TaskCompletionSource<long> pendingWaiters;

        lock (_lock)
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            _heap.Clear();
            _entries.Clear();
            _handlers.Clear();
            _armedDeadlineMs = null;
            _desiredTimerVersion++;
            activeTask = _activeProcessingTask;
            pendingWaiters = _wakeupTcs;
        }

        await _disposeCts.CancelAsync().ConfigureAwait(false);

        lock (_timerApplyLock)
        {
            _timer.Change(Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        }

        await _timer.DisposeAsync().ConfigureAwait(false);
        pendingWaiters.TrySetCanceled();

        try
        {
            await activeTask.ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            // Expected during disposal.
        }

        _disposeCts.Dispose();
    }

    private void ScheduleCore(long deadlineMs, TopicKey? topic)
    {
        var entry = new DeadlineEntry(deadlineMs, topic);

        lock (_lock)
        {
            if (_disposed)
            {
                return;
            }

            if (!_entries.Add(entry))
            {
                return;
            }

            _heap.Enqueue(entry, deadlineMs);
        }

        SyncTimer();
    }

    private void UnregisterCallback(Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask> callback)
    {
        lock (_lock)
        {
            _handlers.Remove(callback);
        }
    }

    private void OnTimerCallback()
    {
        lock (_lock)
        {
            if (_disposed)
            {
                return;
            }

            _armedDeadlineMs = null;
            _desiredTimerVersion++;

            if (_processing)
            {
                _pendingFire = true;
                return;
            }

            _processing = true;
            _activeProcessingTask = Task.Run(ProcessDueDeadlinesAsync);
        }
    }

    private async Task ProcessDueDeadlinesAsync()
    {
        try
        {
            while (true)
            {
                List<TopicKey>? dueTopics = null;
                bool hadNullTopic = false;
                bool hadDue;

                lock (_lock)
                {
                    if (_disposed)
                    {
                        _processing = false;
                        return;
                    }

                    _pendingFire = false;
                    long nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
                    hadDue = DrainDueLocked(nowMs, ref dueTopics, ref hadNullTopic);

                    if (!hadDue)
                    {
                        if (_pendingFire)
                        {
                            continue;
                        }

                        _processing = false;
                        break;
                    }
                }

                try
                {
                    await InvokeHandlersAsync(dueTopics, _disposeCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (_disposeCts.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    _onError?.Invoke(ex);
                    RearmAfterFailure(dueTopics, hadNullTopic);
                    SignalWakeup();
                    SyncTimer();
                    return;
                }

                lock (_lock)
                {
                    _retryAttempt = 0;
                }

                SignalWakeup();

                lock (_lock)
                {
                    if (_disposed)
                    {
                        _processing = false;
                        return;
                    }

                    long nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
                    if (_pendingFire || (_heap.TryPeek(out var next, out _) && next.DeadlineMs <= nowMs))
                    {
                        continue;
                    }

                    _processing = false;
                    break;
                }
            }

            SyncTimer();
        }
        catch (OperationCanceledException) when (_disposeCts.IsCancellationRequested)
        {
            lock (_lock)
            {
                _processing = false;
            }
        }
        catch (Exception ex)
        {
            _onError?.Invoke(ex);
            SignalWakeup();

            lock (_lock)
            {
                _processing = false;
            }

            SyncTimer();
        }
    }

    private void RearmAfterFailure(List<TopicKey>? dueTopics, bool hadNullTopic)
    {
        lock (_lock)
        {
            if (!_disposed)
            {
                long backoffMs = RetryBackoffMs[Math.Min(_retryAttempt, RetryBackoffMs.Length - 1)];
                _retryAttempt = Math.Min(_retryAttempt + 1, RetryBackoffMs.Length - 1);
                long retryDeadlineMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds() + backoffMs;

                if (dueTopics is { Count: > 0 })
                {
                    foreach (var topic in dueTopics)
                    {
                        var entry = new DeadlineEntry(retryDeadlineMs, topic);
                        if (_entries.Add(entry))
                        {
                            _heap.Enqueue(entry, retryDeadlineMs);
                        }
                    }
                }

                if (hadNullTopic || dueTopics is null || dueTopics.Count == 0)
                {
                    var entry = new DeadlineEntry(retryDeadlineMs, null);
                    if (_entries.Add(entry))
                    {
                        _heap.Enqueue(entry, retryDeadlineMs);
                    }
                }
            }

            _processing = false;
        }
    }

    private bool DrainDueLocked(long nowMs, ref List<TopicKey>? dueTopics, ref bool hadNullTopic)
    {
        bool hadDue = false;
        HashSet<TopicKey>? seenTopics = null;

        while (_heap.TryPeek(out var next, out _) && next.DeadlineMs <= nowMs)
        {
            var entry = _heap.Dequeue();
            _entries.Remove(entry);
            hadDue = true;

            if (entry.Topic is { } topic)
            {
                seenTopics ??= [];
                if (seenTopics.Add(topic))
                {
                    dueTopics ??= [];
                    dueTopics.Add(topic);
                }
            }
            else
            {
                hadNullTopic = true;
            }
        }

        return hadDue;
    }

    private async ValueTask InvokeHandlersAsync(List<TopicKey>? dueTopics, CancellationToken ct)
    {
        Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask>[] snapshot;
        lock (_lock)
        {
            if (_disposed || _handlers.Count == 0)
            {
                return;
            }

            snapshot = [.. _handlers];
        }

        IReadOnlyCollection<TopicKey> topicsArg = dueTopics is { Count: > 0 }
            ? dueTopics
            : Array.Empty<TopicKey>();

        foreach (var handler in snapshot)
        {
            await handler(topicsArg, ct).ConfigureAwait(false);
        }
    }

    private void SignalWakeup()
    {
        TaskCompletionSource<long> toComplete;
        long nextEpoch;

        lock (_lock)
        {
            if (_disposed)
            {
                return;
            }

            nextEpoch = Interlocked.Increment(ref _wakeupEpoch);
            toComplete = _wakeupTcs;
            _wakeupTcs = new TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        toComplete.TrySetResult(nextEpoch);
    }

    private void SyncTimer()
    {
        while (true)
        {
            long targetVersion;
            TimeSpan delay;

            lock (_lock)
            {
                if (_disposed)
                {
                    return;
                }

                long nowMs = _timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
                if (_heap.TryPeek(out var earliest, out _) && earliest.DeadlineMs <= nowMs)
                {
                    _armedDeadlineMs = null;
                    targetVersion = ++_desiredTimerVersion;
                    delay = Timeout.InfiniteTimeSpan;

                    if (_processing)
                    {
                        _pendingFire = true;
                    }
                    else
                    {
                        _processing = true;
                        _activeProcessingTask = Task.Run(ProcessDueDeadlinesAsync);
                    }
                }
                else if (_heap.Count == 0)
                {
                    if (_armedDeadlineMs is null)
                    {
                        return;
                    }

                    _armedDeadlineMs = null;
                    targetVersion = ++_desiredTimerVersion;
                    delay = Timeout.InfiniteTimeSpan;
                }
                else
                {
                    long nextDeadlineMs = earliest.DeadlineMs;
                    if (_armedDeadlineMs is { } armed && armed <= nextDeadlineMs)
                    {
                        return;
                    }

                    _armedDeadlineMs = nextDeadlineMs;
                    long delayMs = Math.Max(1L, nextDeadlineMs - nowMs);
                    delay = TimeSpan.FromMilliseconds(Math.Min(delayMs, MaxTimerDelayMs));
                    targetVersion = ++_desiredTimerVersion;
                }
            }

            lock (_timerApplyLock)
            {
                lock (_lock)
                {
                    if (_disposed)
                    {
                        return;
                    }

                    if (targetVersion != _desiredTimerVersion)
                    {
                        continue;
                    }
                }

                _timer.Change(delay, Timeout.InfiniteTimeSpan);
                return;
            }
        }
    }

    private sealed class CallbackRegistration(
        DeadlineScheduler owner,
        Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask> callback) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                owner.UnregisterCallback(callback);
            }
        }
    }
}
