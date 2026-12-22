using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Service;

namespace Noe.Identity.Sessions;

public sealed partial class IdentitySessionService
{
    // ------------------------------------------------------------------------------------------------------------
    // Device sessions
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>Contract form of <see cref="OpenSessionWithTokenAsync"/>. The cookie token is not returned; use the token form to sign a device in.</summary>
    public async ValueTask<NoeResult<DeviceSession>> OpenSessionAsync(
        UserId user, ReadOnlyMemory<char> passphrase, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, CancellationToken ct) =>
        WithoutToken(await OpenSessionWithTokenAsync(user, passphrase, deviceId, userAgentDigest, meshPeer, ct));

    public ValueTask<NoeResult<IssuedDeviceSession>> OpenSessionWithTokenAsync(
        UserId user, ReadOnlyMemory<char> passphrase, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, CancellationToken ct) =>
        SignInAsync(tx => tx.FindUser(user), PassphraseAttemptLimiter.UserKey(user), passphrase, deviceId, userAgentDigest, meshPeer, ct);

    public ValueTask<NoeResult<IssuedDeviceSession>> OpenSessionByHandleWithTokenAsync(
        string handle, ReadOnlyMemory<char> passphrase, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, CancellationToken ct)
    {
        string? normalized = IdentityValidation.TryNormalizeHandle(handle, out string h) ? h : null;
        return SignInAsync(tx => normalized is null ? null : tx.FindUserByHandle(normalized), PassphraseAttemptLimiter.HandleKey(normalized),
            passphrase, deviceId, userAgentDigest, meshPeer, ct);
    }

    /// <summary>Device-bound check of a session already resolved by trusted code (no mesh-peer input; the edge checked that).</summary>
    public async ValueTask<NoeResult<DeviceSession>> ValidateSessionAsync(
        SessionId session, string deviceId, Sha256Digest userAgentDigest, CancellationToken ct)
    {
        if (!IdentityValidation.IsValidDeviceId(deviceId))
            return Fail<DeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

        return await _store.ExecuteAsync(tx =>
        {
            var record = tx.FindSession(session);
            if (record is null || !string.Equals(record.Session.DeviceId, deviceId, StringComparison.Ordinal))
                return Fail<DeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
            return CheckAndSlide(tx, record, userAgentDigest, observedPeer: null, checkPeer: false, Now);
        }, ct);
    }

    public async ValueTask<NoeResult<DeviceSession>> AuthenticateSessionTokenAsync(
        string token, Sha256Digest userAgentDigest, PeerId? observedMeshPeer, CancellationToken ct)
    {
        if (!IdentityTokens.TryHash(IdentityTokenPurpose.Session, token, out var hash))
            return Fail<DeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

        return await _store.ExecuteAsync(tx =>
        {
            var record = tx.FindSessionByTokenHash(hash);
            if (record is null || !IdentityTokens.DigestsEqual(record.TokenHash, hash))
                return Fail<DeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
            return CheckAndSlide(tx, record, userAgentDigest, observedMeshPeer, checkPeer: true, Now);
        }, ct);
    }

    /// <summary>The session's own user, an owner of a workspace the user belongs to, or System may revoke. Idempotent.</summary>
    public async ValueTask<NoeResult<DeviceSession>> RevokeSessionAsync(Principal actor, SessionId session, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<DeviceSession>.Failure(denied);
            if (tx.FindSession(session) is not { } record || !CanManageSessionsOf(tx, who, record.Session.UserId))
                return Fail<DeviceSession>(NoeErrorCode.NotFound, "Session not found.");

            return NoeResult<DeviceSession>.Success(Revoke(tx, record, now));
        }, ct);
    }

    /// <summary>Revokes every live session on <paramref name="deviceId"/> that the actor may manage; returns how many.</summary>
    public async ValueTask<NoeResult<int>> RevokeDeviceAsync(Principal actor, string deviceId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!IdentityValidation.IsValidDeviceId(deviceId))
            return Fail<int>(NoeErrorCode.ValidationFailed, "Invalid device id.");

        return await RevokeWhereAsync(actor, tx => tx.ListSessionsByDevice(deviceId), ct);
    }

    /// <summary>Revokes every live session of <paramref name="user"/> (sign out everywhere); returns how many.</summary>
    public async ValueTask<NoeResult<int>> RevokeAllForUserAsync(Principal actor, UserId user, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<int>.Failure(denied);
            if (!CanManageSessionsOf(tx, who, user))
                return Fail<int>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);

            int count = 0;
            foreach (var record in tx.ListSessionsByUser(user))
            {
                if (record.Session.RevokedAt is null)
                {
                    Revoke(tx, record, now);
                    count++;
                }
            }

            return NoeResult<int>.Success(count);
        }, ct);
    }

    /// <summary>Revokes every live session bound to mesh peer <paramref name="peer"/> that the actor may manage (e.g. a removed NetBird peer).</summary>
    public ValueTask<NoeResult<int>> RevokeAllForPeerAsync(Principal actor, PeerId peer, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return RevokeWhereAsync(actor, tx => tx.ListSessionsByPeer(peer), ct);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Step-up and principal resolution
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>Re-authenticates the actor's own session with its passphrase and opens the step-up window.</summary>
    public async ValueTask<NoeResult<DeviceSession>> StepUpAsync(Principal actor, ReadOnlyMemory<char> passphrase, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.Kind != PrincipalKind.User || actor.SessionId is null)
            return Fail<DeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotAuthenticated);

        var current = await _store.ExecuteAsync(tx =>
            TryResolveActor(tx, actor, Now, out var who, out var denied)
                ? NoeResult<string?>.Success(who.User!.PassphraseVerifier)
                : NoeResult<string?>.Failure(denied), ct);
        if (!current.IsSuccess)
            return NoeResult<DeviceSession>.Failure(current.Error);

        // Step-up shares the account's sign-in failure budget: a stolen cookie cannot brute-force the passphrase.
        var verification = await VerifyThrottledAsync(PassphraseAttemptLimiter.UserKey(actor.UserId!.Value), passphrase, current.Value, ct)
            .ConfigureAwait(false);
        if (verification is { } refused)
        {
            if (refused.Code == NoeErrorCode.PolicyDenied)
                Log.StepUpFailed(_logger, actor.SessionId.Value);
            return NoeResult<DeviceSession>.Failure(refused);
        }

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<DeviceSession>.Failure(denied);

            var stepped = who.Session! with { Session = who.Session.Session with { StepUpVerifiedAt = now } };
            tx.PutSession(stepped);
            return NoeResult<DeviceSession>.Success(stepped.Session);
        }, ct);
    }

    /// <summary>Succeeds when the actor is System or its live session stepped up within <see cref="IdentitySessionOptions.StepUpWindow"/>.</summary>
    public async ValueTask<NoeResult<bool>> RequireFreshStepUpAsync(Principal actor, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<bool>.Failure(denied);
            return HasFreshStepUp(who, now)
                ? NoeResult<bool>.Success(true)
                : Fail<bool>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
        }, ct);
    }

    /// <summary>Whether <paramref name="session"/> stepped up within <paramref name="window"/> before <paramref name="now"/>.</summary>
    public static bool IsStepUpFresh(DeviceSession session, DateTimeOffset now, TimeSpan window)
    {
        ArgumentNullException.ThrowIfNull(session);
        return session.StepUpVerifiedAt is { } at && at <= now && now - at < window;
    }

    /// <summary>
    /// The principal a live session acts as. Workspace role is resolved per workspace, so it is left empty; such a
    /// principal holds no workspace privileges. Use <see cref="ResolvePrincipalAsync"/> to act inside a workspace.
    /// </summary>
    public static Principal ToPrincipal(DeviceSession session)
    {
        ArgumentNullException.ThrowIfNull(session);
        return new Principal(
            PrincipalKind.User,
            UserId: session.UserId,
            SessionId: session.SessionId,
            StepUpVerifiedAt: session.StepUpVerifiedAt,
            PeerId: session.MeshPeerRef,
            DeviceId: session.DeviceId);
    }

    /// <summary>
    /// The principal a live session acts as inside <paramref name="workspace"/> with a membership role already verified
    /// by trusted code. The role only applies within that workspace.
    /// </summary>
    public static Principal ToPrincipal(DeviceSession session, WorkspaceId workspace, WorkspaceRole role, bool isInstanceAdmin = false)
    {
        ArgumentNullException.ThrowIfNull(session);
        return ToPrincipal(session) with { WorkspaceId = workspace, WorkspaceRole = role, IsInstanceAdmin = isInstanceAdmin };
    }

    /// <summary>
    /// Resolves the principal for a live session, optionally scoped to <paramref name="workspace"/>: the membership role
    /// is read from the store (an inactive membership fails) and the user's instance-administrator flag is stamped.
    /// </summary>
    public async ValueTask<NoeResult<Principal>> ResolvePrincipalAsync(DeviceSession session, WorkspaceId? workspace, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(session);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            var record = tx.FindSession(session.SessionId);
            if (record is null || record.Session.UserId != session.UserId || !IsLive(record, now))
                return Fail<Principal>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
            if (tx.FindUser(session.UserId) is not { Account.DisabledAt: null } user)
                return Fail<Principal>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

            var principal = ToPrincipal(record.Session) with { IsInstanceAdmin = user.IsInstanceAdmin };
            if (workspace is not { } ws)
                return NoeResult<Principal>.Success(principal);
            if (tx.FindWorkspace(ws) is null || ActiveMember(tx, ws, session.UserId) is not { } member)
                return Fail<Principal>(NoeErrorCode.NotFound, "Workspace not found.");
            return NoeResult<Principal>.Success(principal with { WorkspaceId = ws, WorkspaceRole = member.Role });
        }, ct);
    }

    /// <summary>
    /// One throttled passphrase check: refuses a locked-out key before any PBKDF2 work, waits for a bounded hash slot,
    /// then records the outcome. Null means verified.
    /// </summary>
    private async ValueTask<NoeError?> VerifyThrottledAsync(string key, ReadOnlyMemory<char> passphrase, string? verifier, CancellationToken ct)
    {
        if (_limiter.IsLockedOut(key))
        {
            Log.PassphraseLockedOut(_logger);
            return new NoeError(NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
        }

        bool verified;
        using (var slot = await _limiter.EnterHashAsync(ct).ConfigureAwait(false))
        {
            if (slot is null)
                return new NoeError(NoeErrorCode.RateLimited, IdentitySessionErrors.Busy);
            // Attempts queued behind the slot pool must not slip past a lockout set meanwhile.
            if (_limiter.IsLockedOut(key))
            {
                Log.PassphraseLockedOut(_logger);
                return new NoeError(NoeErrorCode.RateLimited, IdentitySessionErrors.TooManyAttempts);
            }

            verified = PassphraseVerifier.Verify(passphrase.Span, verifier ?? _decoyVerifier.Value) && verifier is not null;
        }

        if (!verified)
        {
            _limiter.RecordFailure(key);
            return new NoeError(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);
        }

        _limiter.RecordSuccess(key);
        return null;
    }

    private async ValueTask<NoeResult<IssuedDeviceSession>> SignInAsync(
        Func<IIdentityTransaction, IdentityUserRecord?> lookup,
        string unknownAccountKey,
        ReadOnlyMemory<char> passphrase,
        string deviceId,
        Sha256Digest userAgentDigest,
        PeerId? meshPeer,
        CancellationToken ct)
    {
        if (!IdentityValidation.IsValidDeviceId(deviceId))
            return Fail<IssuedDeviceSession>(NoeErrorCode.ValidationFailed, "Invalid device id.");

        var user = await _store.ExecuteAsync(lookup, ct);
        string? verifier = user is { Account.DisabledAt: null } ? user.PassphraseVerifier : null;
        string key = user is not null ? PassphraseAttemptLimiter.UserKey(user.Account.UserId) : unknownAccountKey;
        if (await VerifyThrottledAsync(key, passphrase, verifier, ct).ConfigureAwait(false) is { } refused)
        {
            if (refused.Code == NoeErrorCode.PolicyDenied)
                Log.SignInFailed(_logger);
            return NoeResult<IssuedDeviceSession>.Failure(refused);
        }

        var userId = user!.Account.UserId;
        return await _store.ExecuteAsync(tx =>
        {
            // Re-read: the account may have been disabled while PBKDF2 ran.
            if (tx.FindUser(userId) is not { Account.DisabledAt: null } current || current.PassphraseVerifier != verifier)
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidCredentials);

            var (record, token) = CreateSession(tx, userId, deviceId, userAgentDigest, meshPeer, Now);
            Log.SessionOpened(_logger, record.Session.SessionId, userId);
            return NoeResult<IssuedDeviceSession>.Success(new IssuedDeviceSession(record.Session, token, record.AbsoluteExpiresAt));
        }, ct);
    }

    private (IdentitySessionRecord Record, string Token) CreateSession(
        IIdentityTransaction tx, UserId user, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, DateTimeOffset now)
    {
        string token = IdentityTokens.Generate();
        var absolute = now + _options.SessionAbsoluteLifetime;
        var sliding = now + _options.SessionIdleTimeout;
        var session = new DeviceSession(
            SessionId.New(), user, deviceId, now, now, sliding < absolute ? sliding : absolute, userAgentDigest, meshPeer);
        var record = new IdentitySessionRecord(session, IdentityTokens.Hash(IdentityTokenPurpose.Session, token), absolute);
        tx.PutSession(record);
        return (record, token);
    }

    private NoeResult<DeviceSession> CheckAndSlide(
        IIdentityTransaction tx, IdentitySessionRecord record, Sha256Digest userAgentDigest, PeerId? observedPeer, bool checkPeer, DateTimeOffset now)
    {
        var session = record.Session;
        bool valid = IsLive(record, now)
            && (!_options.BindUserAgent || IdentityTokens.DigestsEqual(session.UserAgentDigest, userAgentDigest))
            && (!checkPeer || PeerMatches(session.MeshPeerRef, observedPeer))
            && tx.FindUser(session.UserId) is { Account.DisabledAt: null };
        if (!valid)
            return Fail<DeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);

        if (now - session.LastSeenAt >= _options.SlidingRefreshInterval)
        {
            var sliding = now + _options.SessionIdleTimeout;
            session = session with { LastSeenAt = now, ExpiresAt = sliding < record.AbsoluteExpiresAt ? sliding : record.AbsoluteExpiresAt };
            tx.PutSession(record with { Session = session });
        }

        return NoeResult<DeviceSession>.Success(session);
    }

    private bool PeerMatches(PeerId? bound, PeerId? observed) => (bound, observed) switch
    {
        ({ } b, { } o) => b == o,
        ({ }, null) => !_options.EnforceMeshPeerBinding,
        _ => true,
    };

    private DeviceSession Revoke(IIdentityTransaction tx, IdentitySessionRecord record, DateTimeOffset now)
    {
        if (record.Session.RevokedAt is not null)
            return record.Session;

        var revoked = record.Session with { RevokedAt = now };
        tx.PutSession(record with { Session = revoked });
        Log.SessionRevoked(_logger, revoked.SessionId, revoked.UserId);
        return revoked;
    }

    private async ValueTask<NoeResult<int>> RevokeWhereAsync(
        Principal actor, Func<IIdentityTransaction, IReadOnlyList<IdentitySessionRecord>> select, CancellationToken ct) =>
        await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<int>.Failure(denied);

            int count = 0;
            foreach (var record in select(tx))
            {
                if (record.Session.RevokedAt is null && CanManageSessionsOf(tx, who, record.Session.UserId))
                {
                    Revoke(tx, record, now);
                    count++;
                }
            }

            return NoeResult<int>.Success(count);
        }, ct);
}
