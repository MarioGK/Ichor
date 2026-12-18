using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed record RecoveredLease(
    long Id,
    QueueName Queue,
    QueueLane Lane,
    QueueStatus NewStatus);

public sealed record DeadLetterItem(
    long Id,
    long Seq,
    QueueName Queue,
    QueueLane Lane,
    string PayloadJson,
    Sha256Digest PayloadDigest,
    int Attempts,
    int MaxAttempts,
    string? LastError,
    string? OrderingKey,
    string? IdempotencyKey,
    DateTimeOffset CreatedAt,
    DateTimeOffset UpdatedAt);

public sealed record DedupeReceipt(
    string Scope,
    string Key,
    Sha256Digest PayloadDigest,
    string Outcome,
    string? ResultRef,
    DateTimeOffset CreatedAt,
    DateTimeOffset ExpiresAt);

public interface IQueueMaintenance
{
    ValueTask<IReadOnlyList<RecoveredLease>> RecoverExpiredLeasesAsync(CancellationToken ct = default);
    ValueTask<IReadOnlyList<RecoveredLease>> RecoverAndSeedDeadlinesAsync(CancellationToken ct = default);
    ValueTask<int> PurgeCompletedAsync(DateTimeOffset olderThan, int? maxRows = null, CancellationToken ct = default);
    ValueTask<bool> ReplayDeadLetterAsync(long itemId, DateTimeOffset? notBefore = null, CancellationToken ct = default);
    ValueTask<IReadOnlyList<DeadLetterItem>> ListDeadLettersAsync(QueueName queue, int limit = 100, CancellationToken ct = default);
    ValueTask<DeadLetterItem?> TryGetDeadLetterAsync(long itemId, CancellationToken ct = default);
    ValueTask RecordDedupeReceiptAsync(
        string scope,
        string key,
        Sha256Digest payloadDigest,
        string outcome,
        string? resultRef = null,
        TimeSpan? retention = null,
        CancellationToken ct = default);
    ValueTask<DedupeReceipt?> TryGetDedupeReceiptAsync(string scope, string key, CancellationToken ct = default);
    ValueTask<int> PurgeExpiredDedupeReceiptsAsync(CancellationToken ct = default);
    ValueTask<long?> GetEarliestDeadlineMsAsync(CancellationToken ct = default);
    void ScheduleWakeup(long visibleAtMs) { }
}
