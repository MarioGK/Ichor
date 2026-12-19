using BenchmarkDotNet.Attributes;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Stream;

namespace Noe.Benchmarks;

[MemoryDiagnoser]
public class O02StreamNotifierBenchmarks
{
    private const int RingCapacity = 8_192;
    private const int PopulatedEntries = 1_024;
    private const long ReadAfterSeq = PopulatedEntries - 64;

    private static readonly WorkspaceId Workspace = new("ws-bench-o02");
    private static readonly TopicKey HotTopic = new("thread:hot-0");
    private static readonly TopicSet HotTopicSet = TopicSet.From(HotTopic);
    private static readonly TopicKey PrefixMatchTopic = new("thread:bench-prefix");
    private static readonly TopicSet PrefixTopicSet = TopicSet.From(new TopicKey("thread:*"));

    private StreamRingBuffer _ringNoPending = null!;
    private StreamRingBuffer _ringWithPending = null!;
    private CommitNotifier _singleNotifier = null!;
    private CommitNotifier _prefixNotifier = null!;
    private long _singleSeq;
    private long _prefixSeq;

    [GlobalSetup]
    public void Setup()
    {
        var now = new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero);
        var seedEntries = new List<StreamEntry>(PopulatedEntries);
        for (int i = 1; i <= PopulatedEntries; i++)
        {
            var topic = (i & 15) == 0 ? HotTopic : new TopicKey($"thread:other-{i & 15}");
            seedEntries.Add(new StreamEntry(
                Seq: i,
                Topic: topic,
                WorkspaceId: Workspace,
                Kind: "token.delta",
                PayloadJson: "{\"d\":\"x\"}",
                CreatedAt: now));
        }

        _ringNoPending = new StreamRingBuffer(RingCapacity);
        _ringNoPending.InitializeFromSnapshot(seedEntries, PopulatedEntries, retentionFloor: 0, truncated: false);

        _ringWithPending = new StreamRingBuffer(RingCapacity);
        _ringWithPending.InitializeFromSnapshot(seedEntries, PopulatedEntries, retentionFloor: 0, truncated: false);
        _ringWithPending.ReservePending(PopulatedEntries + 1);

        _singleNotifier = new CommitNotifier();
        _singleSeq = _singleNotifier.PublishNext([HotTopic]);

        _prefixNotifier = new CommitNotifier();
        for (int i = 0; i < 2_048; i++)
        {
            _prefixNotifier.PublishNext([new TopicKey($"noise:{i}")]);
        }

        _prefixSeq = _prefixNotifier.PublishNext([PrefixMatchTopic]);
        // Warm prefix index registration once so steady-state prefix wakeups are measured.
        _ = _prefixNotifier.WaitAsync(PrefixTopicSet, 0, CancellationToken.None);
    }

    [Benchmark]
    public int RingBuffer_TryRead_NoPending()
    {
        bool hit = _ringNoPending.TryRead(
            afterSeq: ReadAfterSeq,
            workspaceId: Workspace,
            topics: HotTopicSet,
            maxCount: 64,
            out var matches,
            out _,
            out _);
        return hit ? matches.Count : -1;
    }

    [Benchmark]
    public int RingBuffer_TryRead_WithPendingTail()
    {
        bool hit = _ringWithPending.TryRead(
            afterSeq: ReadAfterSeq,
            workspaceId: Workspace,
            topics: HotTopicSet,
            maxCount: 64,
            out var matches,
            out _,
            out _);
        return hit ? matches.Count : -1;
    }

    [Benchmark]
    public long CommitNotifier_SingleTopic_FastPathWait()
    {
        var task = _singleNotifier.WaitAsync(HotTopicSet, _singleSeq - 1, CancellationToken.None);
        return task.IsCompletedSuccessfully ? task.Result : task.AsTask().GetAwaiter().GetResult();
    }

    [Benchmark]
    public async ValueTask<long> CommitNotifier_SingleTopic_PublishAndWait()
    {
        var wait = _singleNotifier.WaitAsync(HotTopicSet, _singleSeq, CancellationToken.None);
        _singleSeq = _singleNotifier.PublishNext([HotTopic]);
        return await wait.ConfigureAwait(false);
    }

    [Benchmark]
    public long CommitNotifier_Prefix_FastPathWait()
    {
        var task = _prefixNotifier.WaitAsync(PrefixTopicSet, _prefixSeq - 1, CancellationToken.None);
        return task.IsCompletedSuccessfully ? task.Result : task.AsTask().GetAwaiter().GetResult();
    }

    [Benchmark]
    public async ValueTask<long> CommitNotifier_Prefix_PublishAndWait()
    {
        var wait = _prefixNotifier.WaitAsync(PrefixTopicSet, _prefixSeq, CancellationToken.None);
        _prefixSeq = _prefixNotifier.PublishNext([PrefixMatchTopic]);
        return await wait.ConfigureAwait(false);
    }
}
