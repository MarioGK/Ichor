using Noe.Primitives;

namespace Noe.Abstractions.Queues;

public readonly record struct DeadLetterQueueItem(
    long Id,
    string? IdempotencyKey,
    string PayloadJson,
    long UpdatedAtMs,
    int Attempts);

public interface IQueueDeadLetterMaintenance
{
    ValueTask<int> RecoverExpiredLeasesAsync(CancellationToken ct = default);
    ValueTask<IReadOnlyList<DeadLetterQueueItem>> ListDeadLettersAsync(QueueName queue, int limit = 1000, CancellationToken ct = default);
    ValueTask<DeadLetterQueueItem?> TryGetDeadLetterAsync(long itemId, CancellationToken ct = default);
}
