using Noe.Primitives;

namespace Noe.Mesh.Replication;

/// <summary>
/// One historical pin per thread. Under the thread gate a request takes the pin out of the
/// idle list, retaining its reservation until verification and publication have finished.
/// The shared lock protects only expiry and accounting, never hashing or journal I/O.
/// </summary>
internal sealed class HistoricalStaging(JournalReplicationOptions options, TimeProvider clock)
{
    internal sealed class Pin(ThreadId thread, JournalGeneration generation, CommittedHistoricalBoundary boundary)
    {
        public ThreadId Thread { get; } = thread;
        public JournalGeneration Generation { get; } = generation;
        public CommittedHistoricalBoundary Boundary { get; } = boundary;
        public long LastUsed;
        public byte[]? Buffer;
        public int Written;
    }

    private readonly Lock _gate = new();
    private readonly Dictionary<ThreadId, LinkedListNode<Pin>> _idle = [];
    private readonly LinkedList<Pin> _expiry = [];
    private long _reserved;
    private int _transfers;

    public void Sweep()
    {
        lock (_gate)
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
    }

    public Pin? Take(ThreadId thread)
    {
        Sweep();
        lock (_gate)
        {
            if (!_idle.Remove(thread, out var node))
                return null;
            _expiry.Remove(node);
            return node.Value;
        }
    }

    public void Release(Pin pin, bool keepPrefix, bool keepPin = true)
    {
        lock (_gate)
        {
            if (!keepPrefix)
                Free(pin);
            if (keepPin)
            {
                pin.LastUsed = clock.GetTimestamp();
                _idle.Add(pin.Thread, _expiry.AddLast(pin));
            }
        }
    }

    public void DiscardIdlePrefix(ThreadId thread)
    {
        lock (_gate)
        {
            if (_idle.TryGetValue(thread, out var node))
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
        pin.Written = 0;
    }
}
