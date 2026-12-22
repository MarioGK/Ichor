using System.Collections.Concurrent;
using Noe.Primitives;

namespace Noe.Execution.Events;

/// <summary>
/// Tracks currently executing outbox effects indexed by <see cref="ThreadId"/> so stale-epoch
/// cancellation targets only the affected thread in O(in-flight-on-thread) time.
/// Uses a single-entry fast path per thread and promotes to a locked bucket only when a thread
/// has multiple concurrent in-flight effects across lanes.
/// </summary>
internal sealed class OutboxInFlightRegistry
{
    private readonly ConcurrentDictionary<ThreadId, object> _byThread = new();

    public void Register((long ItemId, long LeaseToken) key, InFlightEffect entry)
    {
        while (true)
        {
            if (_byThread.TryAdd(entry.ThreadId, entry))
                return;

            if (!_byThread.TryGetValue(entry.ThreadId, out var existing))
                continue;

            if (existing is InFlightEffect single)
            {
                var bucket = new ThreadInFlight();
                bucket.Entries[single.Key] = single;
                bucket.Entries[key] = entry;
                if (_byThread.TryUpdate(entry.ThreadId, bucket, single))
                    return;
                continue;
            }

            if (existing is ThreadInFlight existingBucket)
            {
                bool removed;
                lock (existingBucket.Gate)
                {
                    removed = existingBucket.Removed;
                    if (!removed)
                    {
                        existingBucket.Entries[key] = entry;
                        return;
                    }
                }

                if (removed)
                    _byThread.TryRemove(new KeyValuePair<ThreadId, object>(entry.ThreadId, existingBucket));
            }
        }
    }

    public void Unregister((long ItemId, long LeaseToken) key, InFlightEffect entry)
    {
        while (true)
        {
            if (_byThread.TryRemove(new KeyValuePair<ThreadId, object>(entry.ThreadId, entry)))
                return;

            if (!_byThread.TryGetValue(entry.ThreadId, out var existing))
                return;

            if (existing is ThreadInFlight bucket)
            {
                bool removeBucket = false;
                lock (bucket.Gate)
                {
                    if (bucket.Entries.TryGetValue(key, out var stored) && ReferenceEquals(stored, entry))
                        bucket.Entries.Remove(key);

                    if (bucket.Entries.Count == 0 && !bucket.Removed)
                    {
                        bucket.Removed = true;
                        removeBucket = true;
                    }
                }

                if (removeBucket)
                    _byThread.TryRemove(new KeyValuePair<ThreadId, object>(entry.ThreadId, bucket));
                return;
            }

            // Another single InFlightEffect replaced our entry (or we raced with promotion).
            if (!ReferenceEquals(existing, entry))
                return;
        }
    }

    public int RetireOlderThan(ThreadId threadId, OwnerEpoch currentEpoch)
    {
        int inFlightCancelled = 0;
        if (!_byThread.TryGetValue(threadId, out var active))
            return 0;

        if (active is InFlightEffect single)
        {
            if (single.OwnerEpoch < currentEpoch && single.TryRetireByEpoch())
                inFlightCancelled++;
            return inFlightCancelled;
        }

        if (active is ThreadInFlight threadBucket)
        {
            InFlightEffect? singleToRetire = null;
            List<InFlightEffect>? toRetire = null;
            lock (threadBucket.Gate)
            {
                foreach (var entry in threadBucket.Entries.Values)
                {
                    if (entry.OwnerEpoch < currentEpoch)
                    {
                        if (singleToRetire is null)
                        {
                            singleToRetire = entry;
                        }
                        else
                        {
                            toRetire ??= [singleToRetire];
                            toRetire.Add(entry);
                        }
                    }
                }
            }

            if (toRetire is not null)
            {
                for (int i = 0; i < toRetire.Count; i++)
                {
                    if (toRetire[i].TryRetireByEpoch())
                        inFlightCancelled++;
                }
            }
            else if (singleToRetire is not null && singleToRetire.TryRetireByEpoch())
            {
                inFlightCancelled++;
            }
        }

        return inFlightCancelled;
    }

    private sealed class ThreadInFlight
    {
        public readonly Lock Gate = new();
        public readonly Dictionary<(long ItemId, long LeaseToken), InFlightEffect> Entries = new(2);
        public bool Removed;
    }

    internal sealed class InFlightEffect : IDisposable
    {
        private readonly CancellationTokenSource _cts;
        private int _retired;

        public InFlightEffect(
            (long ItemId, long LeaseToken) key,
            ThreadId threadId,
            OwnerEpoch ownerEpoch,
            CancellationToken dispatchToken)
        {
            Key = key;
            ThreadId = threadId;
            OwnerEpoch = ownerEpoch;
            _cts = CancellationTokenSource.CreateLinkedTokenSource(dispatchToken);
        }

        public (long ItemId, long LeaseToken) Key { get; }
        public ThreadId ThreadId { get; }
        public OwnerEpoch OwnerEpoch { get; }
        public CancellationToken Token => _cts.Token;
        public bool RetiredByEpoch => Volatile.Read(ref _retired) != 0;

        public bool TryRetireByEpoch()
        {
            if (Interlocked.Exchange(ref _retired, 1) != 0)
                return false;
            try
            {
                _cts.Cancel();
            }
            catch (ObjectDisposedException)
            {
                // Finished concurrently; the flag still fences completion.
            }
            return true;
        }

        public void Dispose() => _cts.Dispose();
    }
}
