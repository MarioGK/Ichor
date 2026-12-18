using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>
/// One historical pin per thread. Under the thread gate a request takes the pin out of the
/// idle list, retaining its reservation until verification and publication have finished.
/// The shared lock protects only expiry and accounting, never hashing or journal I/O.
/// </summary>
internal sealed class HistoricalStaging(JournalReplicationOptions options, TimeProvider clock) : IDisposable
{
    internal sealed class Pin(ThreadId thread, JournalGeneration generation, CommittedHistoricalBoundary boundary)
    {
        public ThreadId Thread { get; } = thread;
        public JournalGeneration Generation { get; } = generation;
        public CommittedHistoricalBoundary Boundary { get; } = boundary;
        public long LastUsed;
        public byte[]? Buffer;
        public int Written;
        public object? Attempt;
    }

    private readonly Lock _gate = new();
    private readonly Dictionary<ThreadId, LinkedListNode<Pin>> _idle = [];
    private readonly LinkedList<Pin> _expiry = [];
    private long _reserved;
    private int _transfers;
    private ITimer? _timer;
    private bool _disposed;

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _timer?.Dispose();
            _timer = null;
            foreach (var pin in _expiry)
                Free(pin);
            _expiry.Clear();
            _idle.Clear();
        }
    }

    // A single one-shot timer follows the oldest idle pin. Checked-out pins remain
    // reserved and are never swept while a chunk is being verified or committed.
    private void ScheduleExpiry()
    {
        if (_expiry.First is not { } first)
        {
            _timer?.Dispose();
            _timer = null;
            return;
        }

        TimeSpan remaining = options.HistoricalStagingTtl - clock.GetElapsedTime(first.Value.LastUsed);
        var due = TimeSpan.FromMilliseconds(Math.Clamp(Math.Ceiling(remaining.TotalMilliseconds), 1, uint.MaxValue - 1));
        _timer ??= clock.CreateTimer(static state => ((HistoricalStaging)state!).Sweep(),
            this, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        _timer.Change(due, Timeout.InfiniteTimeSpan);
    }

    private void Sweep()
    {
        lock (_gate)
        {
            ExpireIdlePins();
            ScheduleExpiry();
        }
    }

    private void ExpireIdlePins()
    {
        long now = clock.GetTimestamp();
        while (_expiry.First is { } node &&
               clock.GetElapsedTime(node.Value.LastUsed, now) >= options.HistoricalStagingTtl)
        {
            _expiry.RemoveFirst();
            _idle.Remove(node.Value.Thread);
            Free(node.Value);
        }
    }

    public Pin? Take(ThreadId thread)
    {
        lock (_gate)
        {
            var oldest = _expiry.First;
            ExpireIdlePins();
            if (_idle.Remove(thread, out var node))
                _expiry.Remove(node);
            if (_expiry.First != oldest)
                ScheduleExpiry();
            return node?.Value;
        }
    }

    public void Release(Pin pin, bool keepPrefix, bool keepPin = true)
    {
        lock (_gate)
        {
            if (!keepPrefix || _disposed)
                Free(pin);
            if (keepPin && !_disposed)
            {
                pin.LastUsed = clock.GetTimestamp();
                _idle.Add(pin.Thread, _expiry.AddLast(pin));
                if (_expiry.Count == 1)
                    ScheduleExpiry();
            }
        }
    }

    public void DiscardIdlePrefix(ThreadId thread, object? attempt = null)
    {
        lock (_gate)
        {
            if (_idle.TryGetValue(thread, out var node) &&
                (attempt is null || ReferenceEquals(node.Value.Attempt, attempt)))
                Free(node.Value);
        }
    }

    public NoeResult<ReadOnlyMemory<byte>> Append(Pin pin, long committedEnd, long offset, ReadOnlyMemory<byte> bytes)
    {
        long length = pin.Boundary.ByteEnd - committedEnd;
        if (length > options.MaxHistoricalTransferBytes || length > Array.MaxLength)
            return NoeResult<ReadOnlyMemory<byte>>.Failure(NoeErrorCode.BudgetExceeded, "Historical transfer exceeds the byte limit.");

        if (offset == committedEnd)
        {
            // Reserve the exact remaining range once. Array growth and concurrent terminal
            // verification must never take retained capacity over the aggregate budget.
            lock (_gate)
            {
                Free(pin);
                if (_transfers >= options.MaxConcurrentHistoricalTransfers || length > options.MaxHistoricalStagedBytes - _reserved)
                    return NoeResult<ReadOnlyMemory<byte>>.Failure(NoeErrorCode.BudgetExceeded, "Historical staging is full.");
                pin.Buffer = GC.AllocateUninitializedArray<byte>((int)length);
                _reserved += length;
                _transfers++;
            }
        }

        if (pin.Buffer is null || pin.Buffer.Length != length || offset != committedEnd + pin.Written)
            return NoeResult<ReadOnlyMemory<byte>>.Failure(NoeErrorCode.ValidationFailed, "Invalid historical staging range.");

        bytes.CopyTo(pin.Buffer.AsMemory(pin.Written));
        pin.Written += bytes.Length;
        return NoeResult<ReadOnlyMemory<byte>>.Success(pin.Buffer.AsMemory(0, pin.Written));
    }

    private void Free(Pin pin)
    {
        if (pin.Buffer is null)
            return;
        _reserved -= pin.Buffer.Length;
        _transfers--;
        pin.Buffer = null;
        pin.Attempt = null;
        pin.Written = 0;
    }
}
