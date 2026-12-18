using Noe.Primitives;

namespace Noe.Queues.Engine;

public sealed class QueueIdempotencyConflictException : InvalidOperationException
{
    public QueueIdempotencyConflictException(
        QueueName queue,
        string idempotencyKey,
        Sha256Digest existingDigest,
        Sha256Digest requestedDigest)
        : base($"Idempotency conflict on queue '{queue.Value}' for key '{idempotencyKey}': existing digest '{existingDigest.Value}' does not match requested digest '{requestedDigest.Value}'.")
    {
        Queue = queue;
        IdempotencyKey = idempotencyKey;
        ExistingDigest = existingDigest;
        RequestedDigest = requestedDigest;
    }

    public QueueName Queue { get; }
    public string IdempotencyKey { get; }
    public Sha256Digest ExistingDigest { get; }
    public Sha256Digest RequestedDigest { get; }
}
