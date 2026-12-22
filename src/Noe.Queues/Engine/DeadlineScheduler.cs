using System.Data;
using System.Data.Common;
using System.Globalization;
using Noe.Primitives;

namespace Noe.Queues.Engine;

/// <summary>
/// Process-wide zero-polling deadline scheduler backed by an in-memory min-heap
/// and a single <see cref="ITimer"/> armed strictly for the earliest upcoming deadline.
/// Coalesced lease-expiry wakeups scheduled via <see cref="ScheduleCoalescedLeaseCheck"/>
/// share a single earliest hint slot alongside exact min-heap entries to avoid unbounded
/// heap growth under high dequeue rates without dropping exact deadlines.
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
    private readonly CancellationTokenSource _disposeCts = new();
    private readonly ITimer _timer;

    private Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask>[] _handlers = [];
    private TaskCompletionSource<long> _wakeupTcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private Task _activeProcessingTask = Task.CompletedTask;
    private long? _earliestLeaseCheckDeadlineMs;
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
                return _heap.Count + (_earliestLeaseCheckDeadlineMs.HasValue ? 1 : 0);
            }
        }
    }

    public long? NextDeadlineMs
    {
        get
        {
            lock (_lock)
            {
                return PeekEarliestDeadlineLocked();
            }
        }
    }

    public IDisposable RegisterCallback(Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask> callback)
    {
        ArgumentNullException.ThrowIfNull(callback);

        lock (_lock)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var current = _handlers;
            var next = new Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask>[current.Length + 1];
            Array.Copy(current, next, current.Length);
            next[current.Length] = callback;
            Volatile.Write(ref _handlers, next);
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

    internal void ScheduleCoalescedLeaseCheck(long deadlineMs)
    {
        lock (_lock)
        {
            if (_disposed)
            {
                return;
            }

            if (_earliestLeaseCheckDeadlineMs is { } existing && existing <= deadlineMs)
            {
                return;
            }

            _earliestLeaseCheckDeadlineMs = deadlineMs;

            // Short-circuit SyncTimer when the timer is already armed for an equal or earlier deadline.
            if (_armedDeadlineMs is { } armed && armed <= deadlineMs)
            {
                return;
            }
        }

        SyncTimer();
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
            _earliestLeaseCheckDeadlineMs = null;
            Volatile.Write(ref _handlers, []);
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
        lock (_lock)
        {
            if (_disposed)
            {
                return;
            }

            var entry = new DeadlineEntry(deadlineMs, topic);
            if (!_entries.Add(entry))
            {
                return;
            }

            _heap.Enqueue(entry, deadlineMs);

            // Short-circuit SyncTimer when the timer is already armed for an equal or earlier deadline.
            if (_armedDeadlineMs is { } armed && armed <= deadlineMs)
            {
                return;
            }
        }

        SyncTimer();
    }

    private void UnregisterCallback(Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask> callback)
    {
        lock (_lock)
        {
            var current = _handlers;
            int index = Array.IndexOf(current, callback);
            if (index < 0)
            {
                return;
            }

            if (current.Length == 1)
            {
                Volatile.Write(ref _handlers, []);
                return;
            }

            var next = new Func<IReadOnlyCollection<TopicKey>, CancellationToken, ValueTask>[current.Length - 1];
            if (index > 0)
            {
                Array.Copy(current, 0, next, 0, index);
            }

            if (index < current.Length - 1)
            {
                Array.Copy(current, index + 1, next, index, current.Length - index - 1);
            }

            Volatile.Write(ref _handlers, next);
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
                bool hadLeaseCheck = false;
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
                    hadDue = DrainDueLocked(nowMs, ref dueTopics, ref hadNullTopic, ref hadLeaseCheck);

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
                    RearmAfterFailure(dueTopics, hadNullTopic, hadLeaseCheck);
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
                    if (_pendingFire || (PeekEarliestDeadlineLocked() is { } nextMs && nextMs <= nowMs))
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

    private void RearmAfterFailure(List<TopicKey>? dueTopics, bool hadNullTopic, bool hadLeaseCheck)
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

                if (hadNullTopic)
                {
                    var entry = new DeadlineEntry(retryDeadlineMs, null);
                    if (_entries.Add(entry))
                    {
                        _heap.Enqueue(entry, retryDeadlineMs);
                    }
                }

                if (hadLeaseCheck)
                {
                    if (_earliestLeaseCheckDeadlineMs is not { } existing || retryDeadlineMs < existing)
                    {
                        _earliestLeaseCheckDeadlineMs = retryDeadlineMs;
                    }
                }
            }

            _processing = false;
        }
    }

    private bool DrainDueLocked(long nowMs, ref List<TopicKey>? dueTopics, ref bool hadNullTopic, ref bool hadLeaseCheck)
    {
        bool hadDue = false;
        HashSet<TopicKey>? seenTopics = null;

        if (_earliestLeaseCheckDeadlineMs is { } leaseCheckMs && leaseCheckMs <= nowMs)
        {
            _earliestLeaseCheckDeadlineMs = null;
            hadLeaseCheck = true;
            hadDue = true;
        }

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

    private long? PeekEarliestDeadlineLocked()
    {
        long? heapMin = _heap.TryPeek(out var entry, out _) ? entry.DeadlineMs : null;
        if (_earliestLeaseCheckDeadlineMs is not { } leaseCheckMs)
        {
            return heapMin;
        }

        return heapMin is { } h ? Math.Min(h, leaseCheckMs) : leaseCheckMs;
    }

    private async ValueTask InvokeHandlersAsync(List<TopicKey>? dueTopics, CancellationToken ct)
    {
        var snapshot = Volatile.Read(ref _handlers);
        if (snapshot.Length == 0)
        {
            return;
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
                long? earliestMs = PeekEarliestDeadlineLocked();
                if (earliestMs is { } dueMs && dueMs <= nowMs)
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
                else if (earliestMs is null)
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
                    long nextDeadlineMs = earliestMs.Value;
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
