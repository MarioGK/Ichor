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
    private readonly SortedSet<long> _pendingSeqs = [];
    private readonly SortedDictionary<long, StreamEntry> _stagedEntries = [];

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

    public long HeadSeq
    {
        get
        {
            lock (_gate)
            {
                return _headSeq;
            }
        }
    }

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
                if (_publishedMaxSeq > _headSeq)
                {
                    _headSeq = _publishedMaxSeq;
                }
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

            if (_publishedMaxSeq > _headSeq)
            {
                _headSeq = _publishedMaxSeq;
            }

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
            if (entry.Seq > _headSeq)
            {
                _headSeq = entry.Seq;
            }

            _pendingSeqs.Remove(entry.Seq);
            if (_pendingSeqs.Count == 0 || entry.Seq < _pendingSeqs.Min)
            {
                AppendUnlocked(entry);
                DrainStagedUnlocked();
            }
            else
            {
                _stagedEntries[entry.Seq] = entry;
            }
        }
    }

    public void CommitPendingBatch(IReadOnlyList<StreamEntry> entries)
    {
        if (entries.Count == 0)
            return;

        lock (_gate)
        {
            for (int i = 0; i < entries.Count; i++)
            {
                var entry = entries[i];
                if (entry.Seq > _headSeq)
                {
                    _headSeq = entry.Seq;
                }

                _pendingSeqs.Remove(entry.Seq);
                _stagedEntries[entry.Seq] = entry;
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
            if (seq > _headSeq)
            {
                _headSeq = seq;
            }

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
                _head = (_head + 1) % _entries.Length;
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

            if (_pendingSeqs.Count > 0)
            {
                matches = [];
                scannedToSeq = afterSeq;
                hasMore = false;
                return false;
            }

            int startIndex = LowerBoundExclusiveUnlocked(afterSeq);
            matches = new List<StreamEntry>(Math.Min(maxCount, Math.Max(0, _count - startIndex)));

            for (int i = startIndex; i < _count; i++)
            {
                var entry = _entries[(_head + i) % _entries.Length];
                if (entry.WorkspaceId == workspaceId && topics.Matches(entry.Topic))
                {
                    matches.Add(entry);
                    if (matches.Count == maxCount)
                    {
                        scannedToSeq = entry.Seq;
                        hasMore = i + 1 < _count;
                        return true;
                    }
                }
            }

            scannedToSeq = Math.Max(afterSeq, _publishedMaxSeq);
            hasMore = false;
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
            if (_entries[(_head + mid) % _entries.Length].Seq <= afterSeq)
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

    private void DrainStagedUnlocked()
    {
        while (_stagedEntries.Count > 0)
        {
            using var enumerator = _stagedEntries.GetEnumerator();
            enumerator.MoveNext();
            var next = enumerator.Current;
            if (_pendingSeqs.Count > 0 && next.Key >= _pendingSeqs.Min)
            {
                break;
            }

            _stagedEntries.Remove(next.Key);
            AppendUnlocked(next.Value);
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
            if (entry.Seq > _headSeq)
            {
                _headSeq = entry.Seq;
            }
            return;
        }

        if (_count == _entries.Length)
        {
            var evicted = _entries[_head];
            _coverageFloor = Math.Max(_coverageFloor, evicted.Seq);
            _entries[_head] = entry;
            _head = (_head + 1) % _entries.Length;
        }
        else
        {
            int tail = (_head + _count) % _entries.Length;
            _entries[tail] = entry;
            _count++;
        }

        if (entry.Seq > _publishedMaxSeq)
        {
            _publishedMaxSeq = entry.Seq;
        }

        if (entry.Seq > _headSeq)
        {
            _headSeq = entry.Seq;
        }
    }

    private void ApplyPendingBypassFloorUnlocked()
    {
        if (_pendingBypassFloor > 0)
        {
            _coverageFloor = Math.Max(_coverageFloor, _pendingBypassFloor);
            _pendingBypassFloor = 0;
        }
    }
}
