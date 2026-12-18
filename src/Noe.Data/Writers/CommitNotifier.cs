using System.Runtime.CompilerServices;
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

    private sealed class Waiter(TopicSet topics, long afterSeq)
    {
        public TopicSet Topics { get; } = topics;
        public TaskCompletionSource<long> Signal { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

        public void Notify(long seq)
        {
            if (seq > afterSeq)
                Signal.TrySetResult(seq);
        }
    }

    // Only late subscribers need history. Live waits have independent registrations, so
    // evicting a topic cannot detach a waiter or wake it for an unrelated publication.
    private const int HistoryLimit = 4096;
    private readonly Lock _gate = new();
    private readonly Dictionary<TopicKey, long> _topics = [];
    private readonly Queue<TopicKey> _order = new();
    private readonly Dictionary<TopicKey, HashSet<Waiter>> _exact = [];
    private readonly HashSet<Waiter> _patterns = [];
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

        lock (_gate)
        {
            ObserveSequence(commitSeq);
            _latestPublished = Math.Max(_latestPublished, commitSeq);
            foreach (var topic in topics)
            {
                if (_topics.TryGetValue(topic, out var previous))
                    _topics[topic] = Math.Max(previous, commitSeq);
                else
                {
                    if (_order.Count == HistoryLimit)
                    {
                        _topics.Remove(_order.Dequeue(), out long evicted);
                        _evictedThrough = Math.Max(_evictedThrough, evicted);
                    }
                    _topics.Add(topic, commitSeq);
                    _order.Enqueue(topic);
                }

                if (_exact.TryGetValue(topic, out var waiters))
                    foreach (var waiter in waiters)
                        waiter.Notify(commitSeq);
            }

            // Writers can publish in reverse sequence order. Match this publication
            // even if another topic already advanced the global high-water mark.
            foreach (var waiter in _patterns)
                if (waiter.Topics.MatchesAny(topics))
                    waiter.Notify(commitSeq);
        }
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

    private long Latest(TopicSet topics, bool pattern)
    {
        if (topics.MatchAll)
            return _latestPublished;

        // An older cursor may have missed an evicted topic. Conservatively ask the
        // caller to recheck durable state once, using only actually published sequences.
        long latest = _evictedThrough;
        if (pattern)
        {
            foreach (var pair in _topics)
                if (topics.Matches(pair.Key))
                    latest = Math.Max(latest, pair.Value);
        }
        else
        {
            foreach (var key in topics)
                if (_topics.TryGetValue(key, out long seq))
                    latest = Math.Max(latest, seq);
        }
        return latest;
    }

    public async ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(topics);
        if (topics.IsEmpty)
            await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);

        bool pattern = topics.MatchAll || topics.Any(static key => key.Value.EndsWith('*'));
        Waiter waiter;
        // Check history and register atomically with respect to publication and eviction.
        lock (_gate)
        {
            ct.ThrowIfCancellationRequested();
            long latest = Latest(topics, pattern);
            if (latest > afterSeq)
                return latest;

            waiter = new(topics, afterSeq);
            if (pattern)
                _patterns.Add(waiter);
            else
                foreach (var key in topics)
                {
                    if (!_exact.TryGetValue(key, out var waiters))
                        _exact.Add(key, waiters = []);
                    waiters.Add(waiter);
                }
        }

        try
        {
            return await waiter.Signal.Task.WaitAsync(ct).ConfigureAwait(false);
        }
        finally
        {
            lock (_gate)
            {
                if (pattern)
                    _patterns.Remove(waiter);
                else
                    foreach (var key in topics)
                    {
                        var waiters = _exact[key];
                        waiters.Remove(waiter);
                        if (waiters.Count == 0)
                            _exact.Remove(key);
                    }
            }
        }
    }
}
