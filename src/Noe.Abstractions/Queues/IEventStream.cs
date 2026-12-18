using Noe.Contracts.Queues;

namespace Noe.Abstractions.Queues;

public interface IEventStream
{
    long RetentionFloor { get; }
    void Append(IStreamWriteUnit unit, StreamAppend append);
    ValueTask<long> AppendAsync(StreamAppend append, CancellationToken ct);
    IAsyncEnumerable<StreamBatch> SubscribeAsync(StreamSubscription subscription, long afterSeq, CancellationToken ct);
}
