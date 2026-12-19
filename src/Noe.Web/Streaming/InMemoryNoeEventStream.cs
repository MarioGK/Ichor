using System.Runtime.CompilerServices;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;

namespace Noe.Web.Streaming;

/// <summary>
/// Bounded in-process <see cref="IEventStream"/> for demo mode, local development and tests (production uses the
/// SQLite <c>stream_events</c> table). Keeps the newest <c>capacity</c> entries; older ones fall below
/// <see cref="RetentionFloor"/>, which makes a lagging tab take the fat-morph path exactly like production.
/// <see cref="SubscribeAsync"/> yields retained backlog first, then waits for new appends.
/// </summary>
public sealed class InMemoryNoeEventStream(int capacity = InMemoryNoeEventStream.DefaultCapacity, TimeProvider? timeProvider = null)
    : IEventStream, INoeStreamPosition
{
    public const int DefaultCapacity = 50_000;

    private readonly Lock _gate = new();
    private readonly List<StreamEntry> _entries = [];
    private readonly int _capacity = capacity > 0 ? capacity : throw new ArgumentOutOfRangeException(nameof(capacity));
    private readonly TimeProvider _time = timeProvider ?? TimeProvider.System;
    private TaskCompletionSource _appended = new(TaskCreationOptions.RunContinuationsAsynchronously);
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
            return [.. _entries];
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
            Task signal;
            List<StreamEntry>? batch = null;
            long floor;
            long scannedTo;
            lock (_gate)
            {
                signal = _appended.Task;
                floor = _floor;
                scannedTo = cursor;
                long first = _entries.Count > 0 ? _entries[0].Seq : _head + 1;
                int start = (int)Math.Clamp(cursor + 1 - first, 0, _entries.Count);
                for (int i = start; i < _entries.Count; i++)
                {
                    StreamEntry entry = _entries[i];
                    scannedTo = entry.Seq;
                    if (entry.WorkspaceId == subscription.WorkspaceId && subscription.Topics.Matches(entry.Topic))
                    {
                        batch ??= new List<StreamEntry>(Math.Min(max, _entries.Count - i));
                        batch.Add(entry);
                        if (batch.Count == max)
                            break;
                    }
                }
            }

            bool behind = floor > 0 && cursor < floor - 1;
            if (behind && floor > lastReportedFloor)
            {
                lastReportedFloor = floor;
                yield return new StreamBatch(batch ?? (IReadOnlyList<StreamEntry>)[], scannedTo + 1, BehindRetentionFloor: true, floor);
                cursor = scannedTo;
                continue;
            }

            if (batch is { Count: > 0 } || scannedTo > cursor)
            {
                cursor = scannedTo;
                if (batch is { Count: > 0 })
                {
                    yield return new StreamBatch(batch, cursor + 1, BehindRetentionFloor: false, floor);
                    continue;
                }
            }

            await signal.WaitAsync(ct).ConfigureAwait(false);
        }
    }

    private long AppendCore(StreamAppend append)
    {
        ArgumentNullException.ThrowIfNull(append);
        TaskCompletionSource signal;
        long seq;
        lock (_gate)
        {
            seq = ++_head;
            _entries.Add(new StreamEntry(
                seq,
                append.Topic,
                append.WorkspaceId,
                append.Kind,
                append.PayloadJson,
                append.CreatedAt == default ? _time.GetUtcNow() : append.CreatedAt,
                append.ProjectId,
                append.ThreadId,
                append.Revision));

            if (_entries.Count > _capacity)
            {
                // Trim in chunks so appends stay amortized O(1).
                int drop = Math.Max(1, _capacity / 10);
                _entries.RemoveRange(0, Math.Min(drop, _entries.Count - 1));
                _floor = _entries[0].Seq;
            }

            signal = _appended;
            _appended = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        signal.TrySetResult();
        return seq;
    }
}
