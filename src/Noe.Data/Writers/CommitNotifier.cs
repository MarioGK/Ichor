using System.Collections.Concurrent;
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

    public static long AllocateSequence(ICommitNotifier notifier) =>
        notifier is ICommitSequenceSource source
            ? source.NextSequence()
            : Interlocked.Increment(ref FallbackSequences.GetOrCreateValue(notifier).Value);

    private sealed class State(long latestSeq)
    {
        public long LatestSeq { get; } = latestSeq;
        public TaskCompletionSource Next { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private sealed class TopicSignal
    {
        private State _state = new(long.MinValue);
        public State Snapshot => Volatile.Read(ref _state);

        public void Publish(long seq, bool alwaysWake = false)
        {
            while (true)
            {
                var current = Snapshot;
                if (!alwaysWake && current.LatestSeq >= seq)
                    return;

                var next = new State(Math.Max(current.LatestSeq, seq));
                if (Interlocked.CompareExchange(ref _state, next, current) == current)
                {
                    current.Next.SetResult();
                    return;
                }
            }
        }
    }

    private readonly ConcurrentDictionary<TopicKey, TopicSignal> _topics = new();
    private readonly TopicSignal _all = new();
    private long _sequence;

    public long CurrentSequence => Volatile.Read(ref _sequence);

    public long NextSequence() => Interlocked.Increment(ref _sequence);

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
        if (topics.IsEmpty)
            return;

        ObserveSequence(commitSeq);
        foreach (var topic in topics)
            _topics.GetOrAdd(topic, static _ => new TopicSignal()).Publish(commitSeq);

        // Two writers can finish publishing in reverse order. Always pulse after updating
        // the topic index, even when the global high-water mark is already higher.
        _all.Publish(commitSeq, alwaysWake: true);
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

    public async ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(topics);
        if (topics.IsEmpty)
            await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);

        bool prefix = !topics.MatchAll && topics.Any(static key => key.Value.EndsWith('*'));
        while (true)
        {
            ct.ThrowIfCancellationRequested();
            // Capture the pulse BEFORE checking the index, so a racing publish either
            // appears in the scan or completes the task we are about to await.
            var signal = _all.Snapshot;
            long latest = long.MinValue;
            if (topics.MatchAll)
            {
                latest = signal.LatestSeq;
            }
            else if (prefix)
            {
                foreach (var pair in _topics)
                    if (topics.Matches(pair.Key))
                        latest = Math.Max(latest, pair.Value.Snapshot.LatestSeq);
            }
            else
            {
                foreach (var key in topics)
                {
                    if (!_topics.TryGetValue(key, out var topic))
                        continue;

                    var state = topic.Snapshot;
                    latest = Math.Max(latest, state.LatestSeq);
                    if (topics.Count == 1)
                        signal = state;
                }
            }

            if (latest > afterSeq)
                return latest;

            // One cancellable wait, even for a union. Task.WaitAsync detaches on cancellation.
            // Only published topics occupy the registry, never abandoned subscriptions.
            await signal.Next.Task.WaitAsync(ct).ConfigureAwait(false);
        }
    }
}
