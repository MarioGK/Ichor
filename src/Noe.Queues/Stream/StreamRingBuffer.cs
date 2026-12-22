using System.Numerics;
using System.Runtime.CompilerServices;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Queues.Stream;

/// <summary>
/// Bounded, thread-safe in-memory ring buffer of committed <see cref="StreamEntry"/> items.
/// Maintains an exact coverage invariant: every committed row in <c>stream_events</c> with
/// <c>CoverageFloor &lt; seq &lt;= PublishedMaxSeq</c> is stored in ascending sequence order.
/// </summary>
internal sealed class StreamRingBuffer
{
    private readonly Lock _gate = new();
    private readonly StreamEntry[] _entries;
    private readonly int _mask;
    private readonly SortedSet<long> _pendingSeqs = [];
    private readonly Dictionary<long, StreamEntry> _stagedEntries = [];
    private readonly PriorityQueue<long, long> _stagedHeap = new();

    private int _head;
    private int _count;
    private long _coverageFloor = long.MaxValue;
    private long _pendingBypassFloor;
    private long _publishedMaxSeq;
    private long _headSeq;

    public StreamRingBuffer(int capacity)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(capacity);
        _entries = capacity == 0 ? [] : new StreamEntry[capacity];
        _mask = BitOperations.IsPow2(capacity) ? capacity - 1 : -1;
    }

    public int Capacity => _entries.Length;

    public int Count
    {
        get
        {
            lock (_gate)
            {
                return _count;
            }
        }
    }

    public long CoverageFloor
    {
        get
        {
            lock (_gate)
            {
                return _coverageFloor;
            }
        }
    }

    public long PublishedMaxSeq
    {
        get
        {
            lock (_gate)
            {
                return _publishedMaxSeq;
            }
        }
    }

    public long HeadSeq => Volatile.Read(ref _headSeq);

    public void InitializeFromSnapshot(IReadOnlyList<StreamEntry> tailEntries, long dbMaxSeq, long retentionFloor, bool truncated)
    {
        lock (_gate)
        {
            if (_count > 0 || _pendingSeqs.Count > 0 || _coverageFloor != long.MaxValue)
            {
                return;
            }

            if (_entries.Length == 0)
            {
                _coverageFloor = Math.Max(dbMaxSeq, retentionFloor);
                _publishedMaxSeq = dbMaxSeq;
                UpdateHeadSeqUnlocked(_publishedMaxSeq);
                ApplyPendingBypassFloorUnlocked();
                return;
            }

            int start = Math.Max(0, tailEntries.Count - _entries.Length);
            bool droppedOldest = truncated || start > 0;

            for (int i = start; i < tailEntries.Count; i++)
            {
                _entries[_count++] = tailEntries[i];
            }

            if (_count > 0)
            {
                _coverageFloor = droppedOldest
                    ? _entries[0].Seq - 1
                    : Math.Max(0L, retentionFloor > 0 ? retentionFloor - 1 : 0L);
                _publishedMaxSeq = Math.Max(dbMaxSeq, _entries[_count - 1].Seq);
            }
            else
            {
                _coverageFloor = Math.Max(dbMaxSeq, retentionFloor);
                _publishedMaxSeq = dbMaxSeq;
            }

            UpdateHeadSeqUnlocked(_publishedMaxSeq);
            ApplyPendingBypassFloorUnlocked();
        }
    }

    public void ReservePending(long seq)
    {
        lock (_gate)
        {
            _pendingSeqs.Add(seq);
        }
    }

    public void ReservePendingBatch(IReadOnlyList<long> seqs)
    {
        if (seqs.Count == 0)
            return;

        lock (_gate)
        {
            for (int i = 0; i < seqs.Count; i++)
            {
                _pendingSeqs.Add(seqs[i]);
            }
        }
    }

    public void CommitPending(StreamEntry entry)
    {
        lock (_gate)
        {
            UpdateHeadSeqUnlocked(entry.Seq);

            _pendingSeqs.Remove(entry.Seq);
            if (_pendingSeqs.Count == 0 || entry.Seq < _pendingSeqs.Min)
            {
                AppendUnlocked(entry);
                if (_stagedEntries.Count > 0)
                {
                    DrainStagedUnlocked();
                }
            }
            else
            {
                StageUnlocked(entry);
            }
        }
    }

    public void CommitPendingBatch(IReadOnlyList<StreamEntry> entries)
    {
        if (entries.Count == 0)
            return;

        lock (_gate)
        {
            bool strictlyAscending = true;
            long prevSeq = long.MinValue;

            for (int i = 0; i < entries.Count; i++)
            {
                var entry = entries[i];
                long seq = entry.Seq;
                UpdateHeadSeqUnlocked(seq);
                _pendingSeqs.Remove(seq);

                if (seq <= prevSeq)
                {
                    strictlyAscending = false;
                }

                prevSeq = seq;
            }

            if (strictlyAscending && _stagedEntries.Count == 0)
            {
                long minPending = _pendingSeqs.Count > 0 ? _pendingSeqs.Min : long.MaxValue;
                for (int i = 0; i < entries.Count; i++)
                {
                    var entry = entries[i];
                    if (entry.Seq < minPending)
                    {
                        AppendUnlocked(entry);
                    }
                    else
                    {
                        StageUnlocked(entry);
                    }
                }

                return;
            }

            for (int i = 0; i < entries.Count; i++)
            {
                StageUnlocked(entries[i]);
            }

            DrainStagedUnlocked();
        }
    }

    public void CancelPending(long seq)
    {
        lock (_gate)
        {
            _pendingSeqs.Remove(seq);
            _stagedEntries.Remove(seq);
            DrainStagedUnlocked();
        }
    }

    public void CancelPendingBatch(IReadOnlyList<long> seqs)
    {
        if (seqs.Count == 0)
            return;

        lock (_gate)
        {
            for (int i = 0; i < seqs.Count; i++)
            {
                long seq = seqs[i];
                _pendingSeqs.Remove(seq);
                _stagedEntries.Remove(seq);
            }

            DrainStagedUnlocked();
        }
    }

    /// <summary>
    /// Records an insert executed directly via <see cref="IEventStream.Append"/> outside <c>AppendAsync</c>.
    /// Readers with <c>afterSeq &lt; seq</c> will fall back to SQLite so no committed row is ever skipped.
    /// </summary>
    public void RecordBypass(long seq)
    {
        lock (_gate)
        {
            UpdateHeadSeqUnlocked(seq);

            if (_coverageFloor == long.MaxValue)
            {
                if (seq > _pendingBypassFloor)
                {
                    _pendingBypassFloor = seq;
                }
            }
            else if (seq > _coverageFloor)
            {
                _coverageFloor = seq;
            }
        }
    }

    public void AdvanceFloor(long newRetentionFloor)
    {
        if (newRetentionFloor <= 0)
            return;

        lock (_gate)
        {
            while (_count > 0 && _entries[_head].Seq < newRetentionFloor)
            {
                _entries[_head] = null!;
                _head = NextIndex(_head);
                _count--;
            }

            if (_coverageFloor != long.MaxValue)
            {
                _coverageFloor = Math.Max(_coverageFloor, newRetentionFloor - 1);
            }
        }
    }

    public bool TryRead(
        long afterSeq,
        WorkspaceId workspaceId,
        TopicSet topics,
        int maxCount,
        out List<StreamEntry> matches,
        out long scannedToSeq,
        out bool hasMore)
    {
        lock (_gate)
        {
            if (_entries.Length == 0 || afterSeq < _coverageFloor)
            {
                matches = [];
                scannedToSeq = afterSeq;
                hasMore = false;
                return false;
            }

            bool hasPending = _pendingSeqs.Count > 0;
            long safeUpperSeq = long.MaxValue;
            if (hasPending)
            {
                // Serve contiguous committed entries strictly before the earliest pending seq
                // without exposing uncommitted or gapped entries. If the caller is already at
                // or past the committed prefix before minPendingSeq, fall back to SQLite.
                long minPendingSeq = _pendingSeqs.Min;
                safeUpperSeq = Math.Min(_publishedMaxSeq, minPendingSeq - 1);
                if (afterSeq >= safeUpperSeq)
                {
                    matches = [];
                    scannedToSeq = afterSeq;
                    hasMore = false;
                    return false;
                }
            }

            int startIndex = LowerBoundExclusiveUnlocked(afterSeq);
            List<StreamEntry>? found = null;
            int slot = startIndex < _count ? SlotIndex(startIndex) : 0;

            for (int i = startIndex; i < _count; i++)
            {
                var entry = _entries[slot];
                if (entry.Seq > safeUpperSeq)
                {
                    break;
                }

                if (entry.WorkspaceId == workspaceId && topics.Matches(entry.Topic))
                {
                    found ??= new List<StreamEntry>(Math.Min(maxCount, Math.Min(16, _count - i)));
                    found.Add(entry);
                    if (found.Count == maxCount)
                    {
                        matches = found;
                        scannedToSeq = entry.Seq;
                        hasMore = hasPending || i + 1 < _count;
                        return true;
                    }
                }

                slot = NextIndex(slot);
            }

            matches = found ?? [];
            if (hasPending)
            {
                scannedToSeq = safeUpperSeq;
                hasMore = true;
            }
            else
            {
                scannedToSeq = Math.Max(afterSeq, _publishedMaxSeq);
                hasMore = false;
            }

            return true;
        }
    }

    private int LowerBoundExclusiveUnlocked(long afterSeq)
    {
        int lo = 0;
        int hi = _count;
        while (lo < hi)
        {
            int mid = lo + ((hi - lo) >> 1);
            if (_entries[SlotIndex(mid)].Seq <= afterSeq)
            {
                lo = mid + 1;
            }
            else
            {
                hi = mid;
            }
        }

        return lo;
    }

    private void StageUnlocked(StreamEntry entry)
    {
        if (!_stagedEntries.ContainsKey(entry.Seq))
        {
            _stagedHeap.Enqueue(entry.Seq, entry.Seq);
        }

        _stagedEntries[entry.Seq] = entry;
    }

    private void DrainStagedUnlocked()
    {
        if (_stagedEntries.Count == 0)
        {
            _stagedHeap.Clear();
            return;
        }

        long minPending = _pendingSeqs.Count > 0 ? _pendingSeqs.Min : long.MaxValue;
        while (_stagedHeap.TryPeek(out long seq, out _) && seq < minPending)
        {
            _stagedHeap.Dequeue();
            if (_stagedEntries.Remove(seq, out var entry))
            {
                AppendUnlocked(entry);
            }
        }

        if (_stagedEntries.Count == 0)
        {
            _stagedHeap.Clear();
        }
    }

    private void AppendUnlocked(StreamEntry entry)
    {
        if (_coverageFloor == long.MaxValue)
        {
            _coverageFloor = Math.Max(entry.Seq - 1, _pendingBypassFloor);
            _pendingBypassFloor = 0;
        }

        if (_entries.Length == 0)
        {
            _coverageFloor = Math.Max(_coverageFloor, entry.Seq);
            if (entry.Seq > _publishedMaxSeq)
            {
                _publishedMaxSeq = entry.Seq;
            }
            UpdateHeadSeqUnlocked(entry.Seq);
            return;
        }

        if (_count == _entries.Length)
        {
            var evicted = _entries[_head];
            _coverageFloor = Math.Max(_coverageFloor, evicted.Seq);
            _entries[_head] = entry;
            _head = NextIndex(_head);
        }
        else
        {
            int tail = SlotIndex(_count);
            _entries[tail] = entry;
            _count++;
        }

        if (entry.Seq > _publishedMaxSeq)
        {
            _publishedMaxSeq = entry.Seq;
        }

        UpdateHeadSeqUnlocked(entry.Seq);
    }

    private void ApplyPendingBypassFloorUnlocked()
    {
        if (_pendingBypassFloor > 0)
        {
            _coverageFloor = Math.Max(_coverageFloor, _pendingBypassFloor);
            _pendingBypassFloor = 0;
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private void UpdateHeadSeqUnlocked(long seq)
    {
        if (seq > _headSeq)
        {
            Volatile.Write(ref _headSeq, seq);
        }
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private int SlotIndex(int offset)
    {
        int idx = _head + offset;
        if (_mask >= 0)
        {
            return idx & _mask;
        }

        int len = _entries.Length;
        return idx >= len ? idx - len : idx;
    }

    [MethodImpl(MethodImplOptions.AggressiveInlining)]
    private int NextIndex(int index)
    {
        int next = index + 1;
        if (_mask >= 0)
        {
            return next & _mask;
        }

        return next == _entries.Length ? 0 : next;
    }
}
