using Noe.Primitives;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Optional verifier consulted by <see cref="Agent37SandboxProvider.DeleteAsync"/> before issuing
/// a destructive <c>DELETE /v1/instances/{id}</c> call (§10.6).
/// </summary>
public interface IDeletionReceiptVerifier
{
    /// <summary>
    /// Returns true if <paramref name="receiptId"/> is a verified, durable evacuation deletion receipt
    /// authorizing deletion of <paramref name="id"/>.
    /// </summary>
    Task<bool> IsVerifiedAsync(SandboxExternalId id, DeletionReceiptId receiptId, CancellationToken ct);
}

/// <summary>
/// Exception thrown when <see cref="Agent37SandboxProvider.DeleteAsync"/> refuses to execute deletion
/// because the <see cref="DeletionReceiptId"/> is missing or failed verification (§10.6).
/// </summary>
public sealed class Agent37DeletionRefusedException : InvalidOperationException
{
    public Agent37DeletionRefusedException(SandboxExternalId externalId, DeletionReceiptId receiptId, string message)
        : base(message)
    {
        ExternalId = externalId;
        ReceiptId = receiptId;
    }

    public SandboxExternalId ExternalId { get; }
    public DeletionReceiptId ReceiptId { get; }
}
