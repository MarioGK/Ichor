using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Shares;

/// <summary>
/// Persistence boundary for shared snapshot metadata and token digests (never raw tokens).
/// Implementations must be thread-safe and perform state transitions atomically.
/// </summary>
public interface IShareSnapshotStore
{
    ValueTask SaveSnapshotAsync(StoredShareSnapshot snapshot, CancellationToken ct);

    ValueTask<StoredShareSnapshot?> GetSnapshotAsync(ShareSnapshotId snapshotId, CancellationToken ct);

    ValueTask SaveTokenAsync(ShareSnapshotTokenRecord token, CancellationToken ct);

    ValueTask<ShareSnapshotTokenRecord?> GetTokenByDigestAsync(Sha256Digest tokenDigest, CancellationToken ct);

    /// <summary>
    /// Atomically increments the snapshot view count if it has not been revoked.
    /// Returns the updated record, or <c>null</c> if missing or revoked.
    /// </summary>
    ValueTask<ShareSnapshotRecord?> TryIncrementViewCountAsync(ShareSnapshotId snapshotId, CancellationToken ct);

    /// <summary>
    /// Atomically marks the snapshot and all of its issued tokens as revoked.
    /// </summary>
    ValueTask<ShareSnapshotRecord?> RevokeSnapshotAsync(
        ShareSnapshotId snapshotId,
        DateTimeOffset revokedAt,
        CancellationToken ct);
}

/// <summary>
/// Immutable content-addressed storage for frozen snapshot payloads.
/// </summary>
public interface IShareSnapshotContentStore
{
    ValueTask StoreAsync(string contentRef, FrozenShareSnapshotContent content, CancellationToken ct);

    ValueTask<FrozenShareSnapshotContent?> GetAsync(string contentRef, CancellationToken ct);
}

/// <summary>
/// Resolves live source documents when <see cref="Noe.Abstractions.Policy.IShareSnapshotService.FreezeAsync"/>
/// is called with only a <see cref="ShareSnapshotRequest"/>.
/// </summary>
public interface IShareSnapshotSourceProvider
{
    ValueTask<ShareSnapshotSourceDocument?> LoadAsync(
        Principal actor,
        ShareSnapshotRequest request,
        CancellationToken ct);
}

/// <summary>
/// Provides the current vault-held HMAC-SHA256 signing key for share capability tokens.
/// Rotating this key immediately invalidates previously issued tokens.
/// </summary>
public interface IShareSigningKeyProvider
{
    ValueTask<ReadOnlyMemory<byte>> GetCurrentKeyAsync(CancellationToken ct);
}

/// <summary>
/// Secret-redaction hook executed during the freeze pipeline before computing <c>ContentDigest</c>.
/// <see cref="ShareSnapshotFreezer"/> refuses to freeze with a redactor that is not <see cref="IsConfigured"/>.
/// </summary>
public interface ISecretRedactor
{
    ValueTask<string> RedactAsync(string input, CancellationToken ct);

    /// <summary>False for placeholders that redact nothing (for example <see cref="NoOpSecretRedactor"/>).</summary>
    bool IsConfigured => true;
}

/// <summary>
/// Audit sink for snapshot lifecycle and view events.
/// </summary>
public interface IShareSnapshotAuditSink
{
    ValueTask RecordAsync(ShareSnapshotAuditEvent auditEvent, CancellationToken ct);
}
