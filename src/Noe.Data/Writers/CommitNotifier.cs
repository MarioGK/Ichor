using System.Diagnostics.CodeAnalysis;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Data.Writers;

public interface ICommitSequenceSource
{
    long NextSequence();
}

public sealed class CommitNotifier : ICommitNotifier, ICommitSequenceSource
{
    // All producers sharing a notifier must advance the same cursor, including custom
    // notifiers that do not allocate sequences themselves.
    private static readonly ConditionalWeakTable<ICommitNotifier, StrongBox<long>> FallbackSequences = new();

    // TopicSet instances are immutable; cache parsed exact/prefix keys to eliminate
    // per-WaitAsync LINQ/enumerator allocations.
    private static readonly ConditionalWeakTable<TopicSet, CompiledTopicSet> CompiledTopics = new();

    private static readonly Action<object?, CancellationToken> CancellationCallback = static (state, token) =>
    {
        var waiter = (Waiter)state!;
        waiter.Owner.CancelWaiter(waiter, token);
    };

    public static long AllocateSequence(ICommitNotifier notifier)
    {
        long seq = notifier is ICommitSequenceSource source
            ? source.NextSequence()
            : Increment(ref FallbackSequences.GetOrCreateValue(notifier).Value);
        ArgumentOutOfRangeException.ThrowIfNegative(seq);
        return seq;
    }

    private static long Increment(ref long sequence)
    {
        while (true)
        {
            long current = Volatile.Read(ref sequence);
            long next = checked(current + 1);
            if (Interlocked.CompareExchange(ref sequence, next, current) == current)
                return next;
        }
    }

    private sealed class CompiledTopicSet
    {
        public static readonly CompiledTopicSet All = new(matchAll: true, [], []);

        public readonly bool MatchAll;
        public readonly TopicKey[] ExactKeys;
        public readonly string[] Prefixes;

        private CompiledTopicSet(bool matchAll, TopicKey[] exactKeys, string[] prefixes)
        {
            MatchAll = matchAll;
            ExactKeys = exactKeys;
            Prefixes = prefixes;
        }

        public static CompiledTopicSet Compile(TopicSet topics)
        {
            if (topics.MatchAll)
                return All;

            int count = topics.Count;
            if (count == 1)
            {
                foreach (var key in topics)
                {
                    string value = key.Value;
                    if (value.EndsWith('*'))
                    {
                        if (value.Length == 1)
                            return All;

                        return new CompiledTopicSet(false, [], [value[..^1]]);
                    }

                    return new CompiledTopicSet(false, [key], []);
                }
            }

            List<TopicKey>? exact = null;
            List<string>? prefixes = null;

            foreach (var key in topics)
            {
                string value = key.Value;
                if (value.EndsWith('*'))
                {
                    if (value.Length == 1)
                        return All;

                    prefixes ??= [];
                    prefixes.Add(value[..^1]);
                }
                else
                {
                    exact ??= new List<TopicKey>(count);
                    exact.Add(key);
                }
            }

            return new CompiledTopicSet(
                matchAll: false,
                exactKeys: exact is not null ? exact.ToArray() : [],
                prefixes: prefixes is not null ? prefixes.ToArray() : []);
        }
    }

    private sealed class TopicEntry
    {
        public TopicKey Key;
        public long LatestSeq;
        public TopicEntry? Prev; // closer to MRU head
        public TopicEntry? Next; // closer to LRU tail
    }

    private struct WaiterBucket
    {
        public Waiter? Single;
        public HashSet<Waiter>? Many;

        public readonly bool IsEmpty => Single is null && (Many is null || Many.Count == 0);

        public void Add(Waiter waiter)
        {
            if (Many is not null)
            {
                Many.Add(waiter);
                return;
            }

            if (Single is null)
            {
                Single = waiter;
                return;
            }

            Many = [Single, waiter];
            Single = null;
        }

        public bool Remove(Waiter waiter)
        {
            if (Many is not null)
                return Many.Remove(waiter);

            if (ReferenceEquals(Single, waiter))
            {
                Single = null;
                return true;
            }

            return false;
        }
    }

    private sealed class PrefixNode(PrefixNode? parent, char edgeChar)
    {
        public readonly PrefixNode? Parent = parent;
        public readonly char EdgeChar = edgeChar;

        private char _singleChar;
        private PrefixNode? _singleChild;
        private Dictionary<char, PrefixNode>? _children;

        public bool IsRegistered;
        public bool InEvictionQueue;
        public string? Prefix;
        public long LatestSeq = long.MinValue;
        public WaiterBucket Waiters;

        public int ChildCount => _children is not null ? _children.Count : (_singleChild is not null ? 1 : 0);

        [MethodImpl(MethodImplOptions.AggressiveInlining)]
        public bool TryGetChild(char c, [NotNullWhen(true)] out PrefixNode? child)
        {
            if (_children is not null)
                return _children.TryGetValue(c, out child);

            if (_singleChild is not null && _singleChar == c)
            {
                child = _singleChild;
                return true;
            }

            child = null;
            return false;
        }

        public PrefixNode GetOrAddChild(char c)
        {
            if (_children is not null)
            {
                if (!_children.TryGetValue(c, out var existing))
                {
                    existing = new PrefixNode(this, c);
                    _children.Add(c, existing);
                }

                return existing;
            }

            if (_singleChild is null)
            {
                _singleChar = c;
                _singleChild = new PrefixNode(this, c);
                return _singleChild;
            }

            if (_singleChar == c)
                return _singleChild;

            var next = new PrefixNode(this, c);
            _children = new Dictionary<char, PrefixNode>(4)
            {
                [_singleChar] = _singleChild,
                [c] = next
            };
            _singleChild = null;
            _singleChar = '\0';
            return next;
        }

        public void RemoveChild(char c)
        {
            if (_children is not null)
            {
                _children.Remove(c);
                return;
            }

            if (_singleChild is not null && _singleChar == c)
            {
                _singleChild = null;
                _singleChar = '\0';
            }
        }
    }

    private sealed class Waiter(CommitNotifier owner, CompiledTopicSet topics, long afterSeq)
        : TaskCompletionSource<long>(TaskCreationOptions.RunContinuationsAsynchronously)
    {
        // Lock-free 4-state handoff for CancellationTokenRegistration between WaitAsync and completion:
        // 0 = Initial, 1 = Writing, 2 = Stored, 3 = Done, 4 = DoneWhileWriting.
        // Eliminates the second lock(_gate) on every cancelable WaitAsync call.
        private const int RegInitial = 0;
        private const int RegWriting = 1;
        private const int RegStored = 2;
        private const int RegDone = 3;
        private const int RegDoneWhileWriting = 4;

        public readonly CommitNotifier Owner = owner;
        public readonly CompiledTopicSet Topics = topics;
        public readonly long AfterSeq = afterSeq;

        public PrefixNode? SinglePrefix;
        public PrefixNode[]? ExtraPrefixes;
        public Waiter? NextToNotify;
        public bool IsDetached;

        private int _regState;
        private CancellationTokenRegistration _registration;

        public bool IsDone => Volatile.Read(ref _regState) >= RegDone;

        public bool IsCompleted => Task.IsCompleted;

        public void AttachRegistration(CancellationTokenRegistration registration)
        {
            if (Interlocked.CompareExchange(ref _regState, RegWriting, RegInitial) != RegInitial)
            {
                registration.Unregister();
                return;
            }

            _registration = registration;

            if (Interlocked.CompareExchange(ref _regState, RegStored, RegWriting) != RegWriting)
            {
                // Completion arrived while we were storing _registration and handed cleanup back to us.
                _registration = default;
                registration.Unregister();
            }
        }

        public void CompleteSuccess(long commitSeq)
        {
            ReleaseRegistration();
            TrySetResult(commitSeq);
        }

        public void CompleteCanceled(CancellationToken token)
        {
            ReleaseRegistration();
            TrySetCanceled(token);
        }

        private void ReleaseRegistration()
        {
            int state = Volatile.Read(ref _regState);
            while (true)
            {
                if (state == RegInitial)
                {
                    if (Interlocked.CompareExchange(ref _regState, RegDone, RegInitial) == RegInitial)
                        return;
                }
                else if (state == RegWriting)
                {
                    if (Interlocked.CompareExchange(ref _regState, RegDoneWhileWriting, RegWriting) == RegWriting)
                        return;
                }
                else if (state == RegStored)
                {
                    if (Interlocked.CompareExchange(ref _regState, RegDone, RegStored) == RegStored)
                    {
                        var reg = _registration;
                        _registration = default;
                        reg.Unregister();
                        return;
                    }
                }
                else
                {
                    return;
                }

                state = Volatile.Read(ref _regState);
            }
        }
    }

    // Only late subscribers need history. Live waits have independent registrations, so
    // evicting a topic cannot detach a waiter or wake it for an unrelated publication.
    private const int HistoryLimit = 4096;
    private readonly Lock _gate = new();
    private readonly Dictionary<TopicKey, TopicEntry> _topics = [];
    private TopicEntry? _lruHead;
    private TopicEntry? _lruTail;
    private readonly Dictionary<TopicKey, WaiterBucket> _exact = [];
    private readonly Dictionary<string, PrefixNode> _prefixNodes = new(StringComparer.Ordinal);
    private readonly Queue<string> _prefixEvictionQueue = new();
    private readonly PrefixNode _prefixRoot = new(parent: null, edgeChar: '\0');
    private WaiterBucket _allWaiters;
    private long _evictedThrough = long.MinValue;
    private long _latestPublished = long.MinValue;
    private long _sequence;

    public long CurrentSequence => Volatile.Read(ref _sequence);

    public long NextSequence() => Increment(ref _sequence);

    public long PublishNext(ReadOnlySpan<TopicKey> topics)
    {
        if (topics.IsEmpty)
            return 0;

        long seq = NextSequence();
        Publish(topics, seq);
        return seq;
    }

    public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(commitSeq);
        if (topics.IsEmpty)
            return;

        Waiter? notifyHead = null;

        lock (_gate)
        {
            ObserveSequence(commitSeq);
            if (commitSeq > _latestPublished)
                Volatile.Write(ref _latestPublished, commitSeq);

            bool hasPrefixes = _prefixNodes.Count > 0;

            foreach (var topic in topics)
            {
                RecordTopicPublishUnlocked(topic, commitSeq);

                ref var exactBucket = ref CollectionsMarshal.GetValueRefOrNullRef(_exact, topic);
                if (!Unsafe.IsNullRef(ref exactBucket))
                {
                    CollectBucketMatchesUnlocked(exactBucket, commitSeq, ref notifyHead);
                }

                if (hasPrefixes)
                {
                    NotifyMatchingPrefixesUnlocked(topic, commitSeq, ref notifyHead);
                }
            }

            // Writers can publish in reverse sequence order. Match this publication
            // even if another topic already advanced the global high-water mark.
            if (!_allWaiters.IsEmpty)
            {
                CollectBucketMatchesUnlocked(_allWaiters, commitSeq, ref notifyHead);
            }

            if (_prefixNodes.Count > HistoryLimit && _prefixEvictionQueue.Count > 0)
            {
                EvictExcessInactivePrefixesUnlocked();
            }
        }

        while (notifyHead is not null)
        {
            var waiter = notifyHead;
            notifyHead = waiter.NextToNotify;
            waiter.NextToNotify = null;
            waiter.CompleteSuccess(commitSeq);
        }
    }

    private void RecordTopicPublishUnlocked(TopicKey topic, long commitSeq)
    {
        if (_topics.TryGetValue(topic, out var existing))
        {
            if (commitSeq > existing.LatestSeq)
                existing.LatestSeq = commitSeq;
            MoveToHeadUnlocked(existing);
            return;
        }

        if (_topics.Count == HistoryLimit)
        {
            // Evict least-recently-published topic (LRU tail) rather than FIFO, preventing hot topics
            // from jumping _evictedThrough and triggering spurious wakeups for unrelated subscribers.
            var evicted = _lruTail!;
            _topics.Remove(evicted.Key);
            if (evicted.LatestSeq > _evictedThrough)
                _evictedThrough = evicted.LatestSeq;

            evicted.Key = topic;
            evicted.LatestSeq = commitSeq;
            MoveToHeadUnlocked(evicted);
            _topics.Add(topic, evicted);
            return;
        }

        var entry = new TopicEntry { Key = topic, LatestSeq = commitSeq };
        AddAtHeadUnlocked(entry);
        _topics.Add(topic, entry);
    }

    private void AddAtHeadUnlocked(TopicEntry entry)
    {
        entry.Prev = null;
        entry.Next = _lruHead;
        if (_lruHead is not null)
            _lruHead.Prev = entry;
        else
            _lruTail = entry;
        _lruHead = entry;
    }

    private void MoveToHeadUnlocked(TopicEntry entry)
    {
        if (ReferenceEquals(entry, _lruHead))
            return;

        var prev = entry.Prev;
        var next = entry.Next;
        if (prev is not null)
            prev.Next = next;
        if (next is not null)
            next.Prev = prev;
        else
            _lruTail = prev;

        entry.Prev = null;
        entry.Next = _lruHead;
        _lruHead!.Prev = entry;
        _lruHead = entry;
    }

    private void ObserveSequence(long seq)
    {
        while (true)
        {
            long current = Volatile.Read(ref _sequence);
            if (seq <= current)
                return;

            if (Interlocked.CompareExchange(ref _sequence, seq, current) == current)
                return;
        }
    }

    private long LatestUnlocked(CompiledTopicSet compiled, out PrefixNode? singlePrefixNode)
    {
        singlePrefixNode = null;
        if (compiled.MatchAll)
            return _latestPublished;

        // An older cursor may have missed an evicted topic. Conservatively ask the
        // caller to recheck durable state once, using only actually published sequences.
        long latest = _evictedThrough;

        var exactKeys = compiled.ExactKeys;
        for (int i = 0; i < exactKeys.Length; i++)
        {
            if (_topics.TryGetValue(exactKeys[i], out var entry) && entry.LatestSeq > latest)
                latest = entry.LatestSeq;
        }

        var prefixes = compiled.Prefixes;
        if (prefixes.Length == 1)
        {
            var node = GetOrAddPrefixNodeUnlocked(prefixes[0]);
            singlePrefixNode = node;
            if (node.LatestSeq > latest)
                latest = node.LatestSeq;
        }
        else if (prefixes.Length > 1)
        {
            for (int i = 0; i < prefixes.Length; i++)
            {
                var node = GetOrAddPrefixNodeUnlocked(prefixes[i]);
                if (node.LatestSeq > latest)
                    latest = node.LatestSeq;
            }
        }

        return latest;
    }

    private PrefixNode GetOrAddPrefixNodeUnlocked(string prefix)
    {
        if (_prefixNodes.TryGetValue(prefix, out var node))
            return node;

        PrefixNode current = _prefixRoot;
        for (int i = 0; i < prefix.Length; i++)
            current = current.GetOrAddChild(prefix[i]);

        // Seed from retained history once; subsequent Publish calls maintain LatestSeq in O(prefix length).
        // Any matching topic already evicted from _topics is bounded above by _evictedThrough.
        long latest = long.MinValue;
        foreach (var pair in _topics)
        {
            if (pair.Key.Value.StartsWith(prefix, StringComparison.Ordinal) && pair.Value.LatestSeq > latest)
                latest = pair.Value.LatestSeq;
        }

        current.IsRegistered = true;
        current.Prefix = prefix;
        current.LatestSeq = latest;
        _prefixNodes.Add(prefix, current);

        if (!current.InEvictionQueue)
        {
            _prefixEvictionQueue.Enqueue(prefix);
            current.InEvictionQueue = true;
        }

        return current;
    }

    private void NotifyMatchingPrefixesUnlocked(TopicKey topic, long commitSeq, ref Waiter? notifyHead)
    {
        string value = topic.Value;
        PrefixNode? current = _prefixRoot;
        for (int i = 0; i < value.Length; i++)
        {
            if (!current.TryGetChild(value[i], out current))
                break;

            if (current.IsRegistered)
            {
                if (commitSeq > current.LatestSeq)
                    current.LatestSeq = commitSeq;

                if (!current.Waiters.IsEmpty)
                    CollectBucketMatchesUnlocked(current.Waiters, commitSeq, ref notifyHead);
            }
        }
    }

    private void CollectBucketMatchesUnlocked(WaiterBucket bucket, long commitSeq, ref Waiter? notifyHead)
    {
        if (bucket.Single is not null)
        {
            var waiter = bucket.Single;
            if (!waiter.IsDetached && commitSeq > waiter.AfterSeq)
            {
                DetachUnlocked(waiter);
                waiter.NextToNotify = notifyHead;
                notifyHead = waiter;
            }

            return;
        }

        var many = bucket.Many;
        if (many is null || many.Count == 0)
            return;

        Waiter? bucketWoken = null;
        foreach (var waiter in many)
        {
            if (!waiter.IsDetached && commitSeq > waiter.AfterSeq)
            {
                waiter.NextToNotify = bucketWoken;
                bucketWoken = waiter;
            }
        }

        while (bucketWoken is not null)
        {
            var waiter = bucketWoken;
            bucketWoken = waiter.NextToNotify;
            DetachUnlocked(waiter);
            waiter.NextToNotify = notifyHead;
            notifyHead = waiter;
        }
    }

    private void AttachUnlocked(Waiter waiter, PrefixNode? singlePrefixNode)
    {
        var compiled = waiter.Topics;
        if (compiled.MatchAll)
        {
            _allWaiters.Add(waiter);
            return;
        }

        var exactKeys = compiled.ExactKeys;
        for (int i = 0; i < exactKeys.Length; i++)
        {
            ref var bucket = ref CollectionsMarshal.GetValueRefOrAddDefault(_exact, exactKeys[i], out _);
            bucket.Add(waiter);
        }

        var prefixes = compiled.Prefixes;
        if (prefixes.Length == 1)
        {
            var node = singlePrefixNode ?? GetOrAddPrefixNodeUnlocked(prefixes[0]);
            waiter.SinglePrefix = node;
            node.Waiters.Add(waiter);
        }
        else if (prefixes.Length > 1)
        {
            var nodes = new PrefixNode[prefixes.Length];
            for (int i = 0; i < prefixes.Length; i++)
            {
                var node = GetOrAddPrefixNodeUnlocked(prefixes[i]);
                nodes[i] = node;
                node.Waiters.Add(waiter);
            }

            waiter.ExtraPrefixes = nodes;
        }
    }

    private void DetachUnlocked(Waiter waiter)
    {
        if (waiter.IsDetached)
            return;

        waiter.IsDetached = true;
        var compiled = waiter.Topics;
        if (compiled.MatchAll)
        {
            _allWaiters.Remove(waiter);
            return;
        }

        var exactKeys = compiled.ExactKeys;
        for (int i = 0; i < exactKeys.Length; i++)
        {
            ref var bucket = ref CollectionsMarshal.GetValueRefOrNullRef(_exact, exactKeys[i]);
            if (!Unsafe.IsNullRef(ref bucket))
            {
                bucket.Remove(waiter);
                if (bucket.IsEmpty)
                    _exact.Remove(exactKeys[i]);
            }
        }

        if (waiter.SinglePrefix is not null)
        {
            DetachFromPrefixNodeUnlocked(waiter.SinglePrefix, waiter);
            waiter.SinglePrefix = null;
        }
        else if (waiter.ExtraPrefixes is not null)
        {
            var nodes = waiter.ExtraPrefixes;
            for (int i = 0; i < nodes.Length; i++)
                DetachFromPrefixNodeUnlocked(nodes[i], waiter);
            waiter.ExtraPrefixes = null;
        }
    }

    private void DetachFromPrefixNodeUnlocked(PrefixNode node, Waiter waiter)
    {
        node.Waiters.Remove(waiter);
        if (node.Waiters.IsEmpty && node.IsRegistered && !node.InEvictionQueue && node.Prefix is not null)
        {
            _prefixEvictionQueue.Enqueue(node.Prefix);
            node.InEvictionQueue = true;
        }
    }

    private void EvictExcessInactivePrefixesUnlocked()
    {
        while (_prefixNodes.Count > HistoryLimit && _prefixEvictionQueue.Count > 0)
        {
            string candidate = _prefixEvictionQueue.Dequeue();
            if (!_prefixNodes.TryGetValue(candidate, out var node))
                continue;

            node.InEvictionQueue = false;
            if (!node.Waiters.IsEmpty)
                continue;

            _prefixNodes.Remove(candidate);
            node.IsRegistered = false;
            node.Prefix = null;
            node.LatestSeq = long.MinValue;

            PrefixNode? cur = node;
            while (cur is not null && cur != _prefixRoot && !cur.IsRegistered && cur.ChildCount == 0)
            {
                PrefixNode? parent = cur.Parent;
                parent?.RemoveChild(cur.EdgeChar);
                cur = parent;
            }
        }
    }

    private void CancelWaiter(Waiter waiter, CancellationToken token)
    {
        if (waiter.IsCompleted)
            return;

        bool shouldCancel = false;
        lock (_gate)
        {
            if (!waiter.IsDetached)
            {
                DetachUnlocked(waiter);
                if (_prefixNodes.Count > HistoryLimit && _prefixEvictionQueue.Count > 0)
                    EvictExcessInactivePrefixesUnlocked();
                shouldCancel = true;
            }
        }

        if (shouldCancel)
            waiter.CompleteCanceled(token);
    }

    private static CompiledTopicSet GetCompiledTopicSet(TopicSet topics) =>
        topics.MatchAll
            ? CompiledTopicSet.All
            : CompiledTopics.GetValue(topics, static set => CompiledTopicSet.Compile(set));

    private static async ValueTask<long> WaitEmptyAsync(CancellationToken ct)
    {
        await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
        return 0;
    }

    public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(topics);
        if (topics.IsEmpty)
            return WaitEmptyAsync(ct);

        if (ct.IsCancellationRequested)
            return ValueTask.FromCanceled<long>(ct);

        CompiledTopicSet compiled = GetCompiledTopicSet(topics);

        // Lock-free fast path for TopicSet.All / "*" when a newer sequence has already been published.
        if (compiled.MatchAll)
        {
            long published = Volatile.Read(ref _latestPublished);
            if (published > afterSeq)
                return ValueTask.FromResult(published);
        }

        Waiter waiter;

        // Check history and register atomically with respect to publication and eviction.
        lock (_gate)
        {
            if (ct.IsCancellationRequested)
                return ValueTask.FromCanceled<long>(ct);

            long latest = LatestUnlocked(compiled, out var singlePrefixNode);
            if (latest > afterSeq)
            {
                if (_prefixNodes.Count > HistoryLimit && _prefixEvictionQueue.Count > 0)
                    EvictExcessInactivePrefixesUnlocked();
                return ValueTask.FromResult(latest);
            }

            waiter = new(this, compiled, afterSeq);
            AttachUnlocked(waiter, singlePrefixNode);
            if (_prefixNodes.Count > HistoryLimit && _prefixEvictionQueue.Count > 0)
                EvictExcessInactivePrefixesUnlocked();
        }

        if (ct.CanBeCanceled && !waiter.IsDone)
        {
            var registration = ct.UnsafeRegister(CancellationCallback, waiter);
            waiter.AttachRegistration(registration);
        }

        return new ValueTask<long>(waiter.Task);
    }
}
