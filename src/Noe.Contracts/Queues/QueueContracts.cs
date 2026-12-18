using Noe.Primitives;

namespace Noe.Contracts.Queues;

public enum EnqueueStatus { Enqueued, Deduplicated, IdempotencyConflict }

public enum NackOutcome { Requeued, DeadLettered, LeaseLost }

public sealed record EnqueueRequest
{
    public required string PayloadJson { get; init; }
    public string? IdempotencyKey { get; init; }
    public string? OrderingKey { get; init; }
    public QueueLane Lane { get; init; } = QueueLane.Default;
    public int Priority { get; init; }
    public DateTimeOffset? NotBefore { get; init; }
    public int MaxAttempts { get; init; } = 8;
    public AuthorityTerm AuthorityTerm { get; init; }
    public UserId? ActorUserId { get; init; }
    public string? RunAs { get; init; }
    public string? CorrelationId { get; init; }
    public TopicKey? NotifyTopic { get; init; }
}

public sealed record EnqueueResult(
    long ItemId,
    long Seq,
    QueueName Queue,
    QueueLane Lane,
    Sha256Digest PayloadDigest,
    EnqueueStatus Status,
    string? ErrorMessage = null);

public sealed record QueueLease(
    long Id,
    long Seq,
    QueueName Queue,
    QueueLane Lane,
    string PayloadJson,
    Sha256Digest PayloadDigest,
    int Attempt,
    int MaxAttempts,
    long LeaseToken,
    string LeaseOwner,
    DateTimeOffset LeaseExpiresAt,
    string? OrderingKey = null,
    string? IdempotencyKey = null,
    AuthorityTerm AuthorityTerm = default,
    UserId? ActorUserId = null,
    string? RunAs = null,
    string? CorrelationId = null);

public sealed record ConsumeOptions
{
    public int MaxBatch { get; init; } = 16;
    public TimeSpan VisibilityTimeout { get; init; } = TimeSpan.FromSeconds(30);
    public string? OwnerId { get; init; }
    public TimeSpan? MinBackoff { get; init; }
    public TimeSpan? MaxBackoff { get; init; }
}

public sealed record QueueFailure(
    string Reason,
    string? Code = null,
    string? Detail = null,
    TimeSpan? RetryAfter = null,
    bool Permanent = false);
