using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Abstractions.Queues;

public interface ICommitNotifier
{
    void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq);
    ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct);
}
