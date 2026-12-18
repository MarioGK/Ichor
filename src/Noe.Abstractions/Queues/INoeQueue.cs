using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Abstractions.Queues;

public interface INoeQueue
{
    ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct);
    ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct);
    void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request);
    ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct);
    IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options, CancellationToken ct);
    ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct);
    ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct);
    ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct);
    ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct);
}
