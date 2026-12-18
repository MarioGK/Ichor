using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Abstractions.Policy;

/// <summary>Vault rows and keys stay on trusted admins. Workers and sandboxes receive only authorized grants.</summary>
public interface IVaultService
{
    ValueTask<NoeResult<IReadOnlyList<SecretMetadata>>> ListAsync(
        Principal actor, SecretScope scope, string? scopeId, CancellationToken ct);

    ValueTask<NoeResult<SecretMetadata>> WriteAsync(
        Principal actor, SecretScope scope, string? scopeId, string name, ReadOnlyMemory<byte> value, CancellationToken ct);

    /// <summary>Expose plaintext only during the callback, then clear it. UI reveal requires an audited owner step-up.</summary>
    ValueTask<NoeResult<SecretMetadata>> ReadAsync(
        Principal actor, SecretScope scope, string? scopeId, SecretId secret, Action<ReadOnlySpan<byte>> consume, CancellationToken ct);

    /// <summary>Keep the previous generation decrypt-only during overlap and retire it after verified re-encryption.</summary>
    ValueTask<NoeResult<VaultKeyId>> RotateGenerationAsync(Principal actor, TimeSpan overlap, CancellationToken ct);
    ValueTask<NoeResult<long>> RevokePeerGrantsAsync(Principal actor, PeerId peer, CancellationToken ct);

    /// <summary>
    /// Verify the trusted UI session, claimant and request version. Derive scope, operation, consumer and expiry
    /// from the request. Keep the answer on the consuming peer in memory or tmpfs and leave ResponseJson empty.
    /// </summary>
    ValueTask<NoeResult<SecretRequestBinding>> BindSecretRequestAsync(
        Principal actor, RequestId request, long expectedVersion, ReadOnlyMemory<byte> value, CancellationToken ct);

    /// <summary>Check every binding field and the authenticated consumer, then atomically spend the handle before use.</summary>
    ValueTask<NoeResult<bool>> ConsumeSecretRequestAsync(
        Principal consumer, SecretRequestBinding binding, Action<ReadOnlySpan<byte>> consume, CancellationToken ct);
}
