using System.Runtime.CompilerServices;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Web.Streaming;

/// <summary>
/// Bounded in-process <see cref="IEventStream"/> for demo mode, local development and tests (production uses the
/// SQLite <c>stream_events</c> table). Keeps the newest <c>capacity</c> entries in a circular ring buffer; older ones
/// fall below <see cref="RetentionFloor"/>, which makes a lagging tab take the resync path exactly like production.
/// <see cref="SubscribeAsync"/> yields retained backlog first, then waits on a per-workspace commit signal.
/// </summary>
public sealed class InMemoryNoeEventStream(int capacity = InMemoryNoeEventStream.DefaultCapacity, TimeProvider? timeProvider = null)
    : IEventStream, INoeStreamPosition
{
    public const int DefaultCapacity = 50_000;

    private readonly Lock _gate = new();
    private readonly int _capacity = capacity > 0 ? capacity : throw new ArgumentOutOfRangeException(nameof(capacity));
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private readonly Dictionary<WorkspaceId, WorkspaceWaiter> _waiters = [];
    private StreamEntry[] _buffer = [];
    private int _start;
    private int _count;
    private long _head;
    private long _floor;

    public InMemoryNoeEventStream() : this(DefaultCapacity)
    {
    }

    /// <summary>The oldest retained sequence number (0 until anything has been trimmed).</summary>
    public long RetentionFloor
    {
        get
        {
            lock (_gate)
                return _floor;
        }
    }

    public long HeadSeq
    {
        get
        {
            lock (_gate)
                return _head;
        }
    }

    /// <summary>A copy of the retained entries (diagnostics and tests).</summary>
    public IReadOnlyList<StreamEntry> Snapshot()
    {
        lock (_gate)
        {
            if (_count == 0)
                return [];

            var copy = new StreamEntry[_count];
            int firstPart = Math.Min(_count, _buffer.Length - _start);
            Array.Copy(_buffer, _start, copy, 0, firstPart);
            if (firstPart < _count)
                Array.Copy(_buffer, 0, copy, firstPart, _count - firstPart);
            return copy;
        }
    }

    public void Append(IStreamWriteUnit unit, StreamAppend append) => AppendCore(append);

    public ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(AppendCore(append));
    }

    public async IAsyncEnumerable<StreamBatch> SubscribeAsync(
        StreamSubscription subscription,
        long afterSeq,
        [EnumeratorCancellation] CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(subscription);
        long cursor = afterSeq;
        int max = Math.Max(1, subscription.MaxBatchSize);
        long lastReportedFloor = subscription.IncludeRetentionFloorReset ? 0 : long.MaxValue;

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            WorkspaceWaiter? waiter = null;
            List<StreamEntry>? batch = null;
            long floor;
            long scannedTo;
            bool behind;

            lock (_gate)
            {
                floor = _floor;
                scannedTo = cursor;
                long first = _count > 0 ? _buffer[_start].Seq : _head + 1;
                int startOffset = (int)Math.Clamp(cursor + 1 - first, 0, _count);
                int len = _buffer.Length;
                for (int i = startOffset; i < _count; i++)
                {
                    int idx = _start + i;
                    if (idx >= len)
                        idx -= len;
                    StreamEntry entry = _buffer[idx];
                    scannedTo = entry.Seq;
                    if (entry.WorkspaceId == subscription.WorkspaceId && subscription.Topics.Matches(entry.Topic))
                    {
                        batch ??= new List<StreamEntry>(Math.Min(max, _count - i));
                        batch.Add(entry);
                        if (batch.Count == max)
                            break;
                    }
                }

                behind = floor > 0 && cursor < floor - 1 && floor > lastReportedFloor;
                if (!behind && batch is null)
                {
                    if (!_waiters.TryGetValue(subscription.WorkspaceId, out waiter))
                    {
                        waiter = new WorkspaceWaiter();
                        _waiters.Add(subscription.WorkspaceId, waiter);
                    }

                    waiter.Waiters++;
                }
            }

            if (behind)
            {
                lastReportedFloor = floor;
                yield return new StreamBatch(batch ?? (IReadOnlyList<StreamEntry>)[], scannedTo + 1, BehindRetentionFloor: true, floor);
                cursor = scannedTo;
                continue;
            }

            if (scannedTo > cursor)
                cursor = scannedTo;

            if (batch is { Count: > 0 })
            {
                yield return new StreamBatch(batch, cursor + 1, BehindRetentionFloor: false, floor);
                continue;
            }

            try
            {
                await waiter!.Tcs.Task.WaitAsync(ct).ConfigureAwait(false);
            }
            finally
            {
                ReleaseWaiter(subscription.WorkspaceId, waiter!);
            }
        }
    }

    private void ReleaseWaiter(WorkspaceId workspaceId, WorkspaceWaiter waiter)
    {
        lock (_gate)
        {
            waiter.Waiters--;
            if (waiter.Waiters == 0
                && _waiters.TryGetValue(workspaceId, out WorkspaceWaiter? current)
                && ReferenceEquals(current, waiter))
            {
                _waiters.Remove(workspaceId);
            }
        }
    }

    private long AppendCore(StreamAppend append)
    {
        ArgumentNullException.ThrowIfNull(append);
        WorkspaceWaiter? waiter;
        long seq;
        lock (_gate)
        {
            seq = ++_head;
            var entry = new StreamEntry(
                seq,
                append.Topic,
                append.WorkspaceId,
                append.Kind,
                append.PayloadJson,
                append.CreatedAt == default ? _time.GetUtcNow() : append.CreatedAt,
                append.ProjectId,
                append.ThreadId,
                append.Revision);

            if (_count == _capacity)
            {
                _buffer[_start] = entry;
                _start++;
                if (_start == _buffer.Length)
                    _start = 0;
                _floor = _buffer[_start].Seq;
            }
            else
            {
                if (_count == _buffer.Length)
                {
                    int nextSize = _buffer.Length == 0
                        ? Math.Min(_capacity, 256)
                        : Math.Min(_capacity, _buffer.Length * 2);
                    var next = new StreamEntry[nextSize];
                    if (_count > 0)
                    {
                        int firstPart = Math.Min(_count, _buffer.Length - _start);
                        Array.Copy(_buffer, _start, next, 0, firstPart);
                        if (firstPart < _count)
                            Array.Copy(_buffer, 0, next, firstPart, _count - firstPart);
                    }

                    _buffer = next;
                    _start = 0;
                }

                int writeIndex = _start + _count;
                if (writeIndex >= _buffer.Length)
                    writeIndex -= _buffer.Length;
                _buffer[writeIndex] = entry;
                _count++;
            }

            _waiters.Remove(append.WorkspaceId, out waiter);
        }

        waiter?.Tcs.TrySetResult();
        return seq;
    }

    private sealed class WorkspaceWaiter
    {
        public readonly TaskCompletionSource Tcs = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Waiters;
    }
}
