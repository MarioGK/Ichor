using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Shares;

/// <summary>
/// Manages frozen read-only shared snapshots, HMAC-SHA256 capability tokens, expiry, revocation,
/// public-route opt-in enforcement, and view auditing (plan §8.7, §24.1).
/// </summary>
public sealed class ShareSnapshotService : IShareSnapshotService
{
    public const string UniformInvalidTokenMessage = "Share snapshot link is invalid or unavailable.";
    public const string PublicRoutesDisabledMessage = "Public share routes are disabled.";

    private readonly ShareSnapshotOptions _options;
    private readonly IShareSnapshotStore _store;
    private readonly IShareSnapshotContentStore _contentStore;
    private readonly IShareSnapshotSourceProvider _sourceProvider;
    private readonly IShareSigningKeyProvider _signingKeyProvider;
    private readonly ShareSnapshotFreezer _freezer;
    private readonly IShareSnapshotAuditSink _auditSink;
    private readonly TimeProvider _timeProvider;

    public ShareSnapshotService(
        ShareSnapshotOptions options,
        IShareSnapshotStore store,
        IShareSnapshotContentStore contentStore,
        IShareSnapshotSourceProvider sourceProvider,
        IShareSigningKeyProvider signingKeyProvider,
        ShareSnapshotFreezer freezer,
        IShareSnapshotAuditSink auditSink,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(options);
        options.Validate();

        _options = options;
        _store = store ?? throw new ArgumentNullException(nameof(store));
        _contentStore = contentStore ?? throw new ArgumentNullException(nameof(contentStore));
        _sourceProvider = sourceProvider ?? throw new ArgumentNullException(nameof(sourceProvider));
        _signingKeyProvider = signingKeyProvider ?? throw new ArgumentNullException(nameof(signingKeyProvider));
        _freezer = freezer ?? throw new ArgumentNullException(nameof(freezer));
        _auditSink = auditSink ?? throw new ArgumentNullException(nameof(auditSink));
        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    public async ValueTask<NoeResult<ShareSnapshotRecord>> FreezeAsync(
        Principal actor,
        ShareSnapshotRequest request,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);

        NoeResult<ShareSnapshotRecord>? authFailure = ValidateFreezeAuthorization(actor, request);
        if (authFailure is not null)
        {
            return authFailure;
        }

        ShareSnapshotSourceDocument? source = await _sourceProvider.LoadAsync(actor, request, ct)
            .ConfigureAwait(false);
        if (source is null)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.NotFound,
                "Snapshot source content was not found.");
        }

        return await FreezeCoreAsync(actor, request, source, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Freezes an explicit live source document immediately into an immutable, stripped, secret-redacted snapshot.
    /// </summary>
    public ValueTask<NoeResult<ShareSnapshotRecord>> FreezeAsync(
        Principal actor,
        ShareSnapshotRequest request,
        ShareSnapshotSourceDocument source,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(source);

        NoeResult<ShareSnapshotRecord>? authFailure = ValidateFreezeAuthorization(actor, request);
        if (authFailure is not null)
        {
            return ValueTask.FromResult(authFailure);
        }

        return FreezeCoreAsync(actor, request, source, ct);
    }

    public async ValueTask<NoeResult<string>> CreateTokenAsync(
        Principal actor,
        ShareSnapshotId snapshot,
        DateTimeOffset expiresAt,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);

        if (!IsEditor(actor))
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners and collaborators may issue share tokens.");
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        if (expiresAt <= now)
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.ValidationFailed,
                "Share token expiry must be in the future.");
        }

        TimeSpan maxLifetime = TimeSpan.FromDays(_options.MaxExpiryDays);
        if (expiresAt - now > maxLifetime)
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.ValidationFailed,
                $"Share token expiry cannot exceed {_options.MaxExpiryDays} days.");
        }

        StoredShareSnapshot? stored = await _store.GetSnapshotAsync(snapshot, ct).ConfigureAwait(false);
        if (stored is null || stored.Record.RevokedAt is not null)
        {
            return NoeResult<string>.Failure(NoeErrorCode.NotFound, "Share snapshot not found or revoked.");
        }

        if (!actor.IsInWorkspace(stored.Record.WorkspaceId))
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Share tokens may only be issued by members of the snapshot's workspace.");
        }

        if (stored.Record.PublicRoute && actor.WorkspaceRole != WorkspaceRole.Owner)
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners may issue tokens for public-route snapshots.");
        }

        DateTimeOffset effectiveExpiry = stored.Record.ExpiresAt is { } snapExpiry && snapExpiry < expiresAt
            ? snapExpiry
            : expiresAt;
        if (effectiveExpiry <= now)
        {
            return NoeResult<string>.Failure(
                NoeErrorCode.ValidationFailed,
                "Share snapshot has already expired.");
        }

        ReadOnlyMemory<byte> signingKey = await _signingKeyProvider.GetCurrentKeyAsync(ct).ConfigureAwait(false);
        (string token, Sha256Digest tokenDigest) = ShareSnapshotTokenCodec.Issue(
            signingKey.Span,
            stored.Record.SnapshotId,
            stored.Record.WorkspaceId,
            stored.Record.ContentDigest,
            stored.Version,
            effectiveExpiry);

        var tokenRecord = new ShareSnapshotTokenRecord(
            tokenDigest,
            stored.Record.SnapshotId,
            stored.Record.WorkspaceId,
            stored.Version,
            actor.UserId!.Value,
            now,
            effectiveExpiry);

        await _store.SaveTokenAsync(tokenRecord, ct).ConfigureAwait(false);
        await _auditSink.RecordAsync(
            new ShareSnapshotAuditEvent(
                ShareSnapshotAuditAction.TokenIssued,
                stored.Record.SnapshotId,
                stored.Record.WorkspaceId,
                actor.UserId,
                stored.Record.PublicRoute,
                now),
            ct).ConfigureAwait(false);

        return NoeResult<string>.Success(token);
    }

    public async ValueTask<NoeResult<ShareSnapshotRecord>> ResolveAsync(
        string token,
        bool publicListener,
        CancellationToken ct)
    {
        DateTimeOffset now = _timeProvider.GetUtcNow();

        // Fail closed before store lookup when the public listener is disabled globally.
        if (publicListener && !_options.PublicRouteEnabled)
        {
            await _auditSink.RecordAsync(
                new ShareSnapshotAuditEvent(
                    ShareSnapshotAuditAction.ResolveDenied,
                    null,
                    null,
                    null,
                    publicListener,
                    now,
                    "public_route_disabled"),
                ct).ConfigureAwait(false);

            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                PublicRoutesDisabledMessage);
        }

        if (!ShareSnapshotTokenCodec.TryParse(token, _options.MaxTokenLength, out var parsed))
        {
            return await DenyResolveUniformAsync(null, null, publicListener, now, ct).ConfigureAwait(false);
        }

        StoredShareSnapshot? stored = await _store.GetSnapshotAsync(parsed.SnapshotId, ct).ConfigureAwait(false);
        ShareSnapshotTokenRecord? tokenRecord = await _store.GetTokenByDigestAsync(parsed.TokenDigest, ct)
            .ConfigureAwait(false);

        if (stored is null || tokenRecord is null)
        {
            return await DenyResolveUniformAsync(null, null, publicListener, now, ct).ConfigureAwait(false);
        }

        ReadOnlyMemory<byte> signingKey = await _signingKeyProvider.GetCurrentKeyAsync(ct).ConfigureAwait(false);

        bool macValid = ShareSnapshotTokenCodec.VerifyMac(
            signingKey.Span,
            stored.Record.SnapshotId,
            stored.Record.WorkspaceId,
            stored.Record.ContentDigest,
            parsed.Version,
            parsed.Nonce,
            parsed.ExpiresAtMs,
            parsed.Mac);

        bool digestValid = ShareSnapshotTokenCodec.VerifyDigest(tokenRecord.TokenDigest, parsed.TokenDigest);
        bool metadataValid =
            tokenRecord.SnapshotId == stored.Record.SnapshotId &&
            tokenRecord.WorkspaceId == stored.Record.WorkspaceId &&
            tokenRecord.Version == stored.Version &&
            parsed.Version == stored.Version &&
            tokenRecord.ExpiresAt.ToUnixTimeMilliseconds() == parsed.ExpiresAtMs;

        bool active =
            stored.Record.RevokedAt is null &&
            tokenRecord.RevokedAt is null &&
            tokenRecord.ExpiresAt > now &&
            (stored.Record.ExpiresAt is null || stored.Record.ExpiresAt > now);

        bool listenerAllowed = !publicListener || (_options.PublicRouteEnabled && stored.Record.PublicRoute);

        if (!macValid || !digestValid || !metadataValid || !active || !listenerAllowed)
        {
            return await DenyResolveUniformAsync(
                stored.Record.SnapshotId,
                stored.Record.WorkspaceId,
                publicListener,
                now,
                ct).ConfigureAwait(false);
        }

        ShareSnapshotRecord? incremented = await _store.TryIncrementViewCountAsync(stored.Record.SnapshotId, ct)
            .ConfigureAwait(false);
        if (incremented is null)
        {
            return await DenyResolveUniformAsync(
                stored.Record.SnapshotId,
                stored.Record.WorkspaceId,
                publicListener,
                now,
                ct).ConfigureAwait(false);
        }

        await _auditSink.RecordAsync(
            new ShareSnapshotAuditEvent(
                ShareSnapshotAuditAction.Resolved,
                incremented.SnapshotId,
                incremented.WorkspaceId,
                null,
                publicListener,
                now),
            ct).ConfigureAwait(false);

        return NoeResult<ShareSnapshotRecord>.Success(incremented);
    }

    public async ValueTask<NoeResult<ShareSnapshotRecord>> RevokeAsync(
        Principal actor,
        ShareSnapshotId snapshot,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);

        if (!IsEditor(actor))
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners and collaborators may revoke share snapshots.");
        }

        StoredShareSnapshot? stored = await _store.GetSnapshotAsync(snapshot, ct).ConfigureAwait(false);
        if (stored is null)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(NoeErrorCode.NotFound, "Share snapshot not found.");
        }

        if (!actor.IsInWorkspace(stored.Record.WorkspaceId))
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Share snapshots may only be revoked by members of their workspace.");
        }

        if (actor.WorkspaceRole != WorkspaceRole.Owner && stored.Record.CreatedBy != actor.UserId)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Collaborators may only revoke snapshots they created.");
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        ShareSnapshotRecord? revoked = await _store.RevokeSnapshotAsync(snapshot, now, ct).ConfigureAwait(false);
        if (revoked is null)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(NoeErrorCode.NotFound, "Share snapshot not found.");
        }

        await _auditSink.RecordAsync(
            new ShareSnapshotAuditEvent(
                ShareSnapshotAuditAction.Revoked,
                revoked.SnapshotId,
                revoked.WorkspaceId,
                actor.UserId,
                revoked.PublicRoute,
                now),
            ct).ConfigureAwait(false);

        return NoeResult<ShareSnapshotRecord>.Success(revoked);
    }

    /// <summary>
    /// Retrieves the immutable frozen payload for a snapshot record.
    /// </summary>
    public ValueTask<FrozenShareSnapshotContent?> GetFrozenContentAsync(
        ShareSnapshotRecord record,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(record);
        return _contentStore.GetAsync(record.FrozenHtmlRef, ct);
    }

    private async ValueTask<NoeResult<ShareSnapshotRecord>> FreezeCoreAsync(
        Principal actor,
        ShareSnapshotRequest request,
        ShareSnapshotSourceDocument source,
        CancellationToken ct)
    {
        if (!_freezer.CanFreeze)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.CapabilityNotSupported,
                ShareSnapshotFreezer.RedactorNotConfiguredMessage);
        }

        DateTimeOffset now = _timeProvider.GetUtcNow();
        DateTimeOffset expiresAt = request.ExpiresAt ?? now.AddDays(_options.DefaultExpiryDays);

        if (expiresAt <= now)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.ValidationFailed,
                "Snapshot expiry must be in the future.");
        }

        TimeSpan maxLifetime = TimeSpan.FromDays(_options.MaxExpiryDays);
        if (expiresAt - now > maxLifetime)
        {
            expiresAt = now.Add(maxLifetime);
        }

        var snapshotId = ShareSnapshotId.New();
        FrozenShareSnapshotContent frozen = await _freezer.FreezeAsync(
            snapshotId,
            request.WorkspaceId,
            request.Kind,
            source,
            now,
            ct).ConfigureAwait(false);

        string frozenHtmlRef = $"cas:sha256:{frozen.ContentDigest.Value}";
        string? frozenJsonRef = frozen.FrozenJson is null
            ? null
            : $"cas:sha256:{Sha256Digest.Compute(frozen.FrozenJson).Value}";

        await _contentStore.StoreAsync(frozenHtmlRef, frozen, ct).ConfigureAwait(false);

        var record = new ShareSnapshotRecord(
            snapshotId,
            request.WorkspaceId,
            request.Kind,
            frozen.SourceRef,
            frozenHtmlRef,
            frozenJsonRef,
            frozen.ContentDigest,
            actor.UserId!.Value,
            expiresAt,
            RevokedAt: null,
            request.PublicRoute,
            ViewCount: 0);

        await _store.SaveSnapshotAsync(new StoredShareSnapshot(record, Version: 1), ct).ConfigureAwait(false);
        await _auditSink.RecordAsync(
            new ShareSnapshotAuditEvent(
                ShareSnapshotAuditAction.Frozen,
                record.SnapshotId,
                record.WorkspaceId,
                actor.UserId,
                record.PublicRoute,
                now),
            ct).ConfigureAwait(false);

        return NoeResult<ShareSnapshotRecord>.Success(record);
    }

    private NoeResult<ShareSnapshotRecord>? ValidateFreezeAuthorization(
        Principal actor,
        ShareSnapshotRequest request)
    {
        if (!IsEditor(actor))
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Only workspace owners and collaborators may freeze share snapshots.");
        }

        if (!actor.IsInWorkspace(request.WorkspaceId))
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Share snapshots may only be frozen by members of the target workspace.");
        }

        if (request.PublicRoute && actor.WorkspaceRole != WorkspaceRole.Owner)
        {
            return NoeResult<ShareSnapshotRecord>.Failure(
                NoeErrorCode.PolicyDenied,
                "Public routing requires owner opt-in.");
        }

        return null;
    }

    private static bool IsEditor(Principal actor) =>
        actor.Kind == PrincipalKind.User &&
        actor.UserId is not null &&
        actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator;

    private async ValueTask<NoeResult<ShareSnapshotRecord>> DenyResolveUniformAsync(
        ShareSnapshotId? snapshotId,
        WorkspaceId? workspaceId,
        bool publicListener,
        DateTimeOffset now,
        CancellationToken ct)
    {
        await _auditSink.RecordAsync(
            new ShareSnapshotAuditEvent(
                ShareSnapshotAuditAction.ResolveDenied,
                snapshotId,
                workspaceId,
                null,
                publicListener,
                now),
            ct).ConfigureAwait(false);

        return NoeResult<ShareSnapshotRecord>.Failure(NoeErrorCode.NotFound, UniformInvalidTokenMessage);
    }
}
