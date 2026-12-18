using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Abstractions.Policy;

public interface IShareSnapshotService
{
    /// <summary>Freeze self-contained, read-only content. Public routing requires owner opt-in.</summary>
    ValueTask<NoeResult<ShareSnapshotRecord>> FreezeAsync(Principal actor, ShareSnapshotRequest request, CancellationToken ct);

    /// <summary>Sign snapshot ID, frozen content digest and expiry with the current vault-held HMAC-SHA256 key.</summary>
    ValueTask<NoeResult<string>> CreateTokenAsync(Principal actor, ShareSnapshotId snapshot, DateTimeOffset expiresAt, CancellationToken ct);

    /// <summary>Verify signature, listener, expiry and revocation, then count and audit the view. Never issue a session.</summary>
    ValueTask<NoeResult<ShareSnapshotRecord>> ResolveAsync(string token, bool publicListener, CancellationToken ct);
    ValueTask<NoeResult<ShareSnapshotRecord>> RevokeAsync(Principal actor, ShareSnapshotId snapshot, CancellationToken ct);
}
