using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Service;

namespace Noe.Identity.Sessions;

public sealed partial class IdentitySessionService
{
    // ------------------------------------------------------------------------------------------------------------
    // Invites
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Owners invite as <see cref="WorkspaceRole.Collaborator"/> or <see cref="WorkspaceRole.Viewer"/>; an
    /// <see cref="WorkspaceRole.Owner"/> invite also needs a fresh step-up. <paramref name="ttl"/> must be in (0, 72 h].
    /// </summary>
    public async ValueTask<NoeResult<IssuedInvite>> CreateInviteAsync(
        Principal actor, WorkspaceId workspace, WorkspaceRole role, TimeSpan ttl, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!Enum.IsDefined(role))
            return Fail<IssuedInvite>(NoeErrorCode.ValidationFailed, "Unknown workspace role.");
        if (ttl <= TimeSpan.Zero || ttl > IdentitySessionOptions.MaxInviteTtl)
            return Fail<IssuedInvite>(NoeErrorCode.ValidationFailed, "Invite lifetime must be positive and at most 72 hours.");

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<IssuedInvite>.Failure(denied);
            if (who.UserId is not { } issuer)
                return Fail<IssuedInvite>(NoeErrorCode.ValidationFailed, "An invite needs an issuing user.");
            if (AuthorizeOwner(tx, who, workspace, now, requireStepUp: role == WorkspaceRole.Owner) is { } refused)
                return NoeResult<IssuedInvite>.Failure(refused);

            string token = IdentityTokens.Generate();
            var invite = new WorkspaceInvite($"inv_{Guid.CreateVersion7():N}", workspace, role, issuer, now + ttl);
            tx.PutInvite(new IdentityInviteRecord(invite, IdentityTokens.Hash(IdentityTokenPurpose.Invite, token)));
            Log.InviteCreated(_logger, invite.InviteId, workspace);
            return NoeResult<IssuedInvite>.Success(new IssuedInvite(invite, token));
        }, ct);
    }

    /// <summary>Owner-only. Revoking an already revoked invite is a no-op; a used invite cannot be revoked.</summary>
    public async ValueTask<NoeResult<WorkspaceInvite>> RevokeInviteAsync(Principal actor, string inviteId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        ArgumentNullException.ThrowIfNull(inviteId);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<WorkspaceInvite>.Failure(denied);
            if (tx.FindInvite(inviteId) is not { } record)
                return Fail<WorkspaceInvite>(NoeErrorCode.NotFound, "Invite not found.");
            if (AuthorizeOwner(tx, who, record.Invite.WorkspaceId, now, requireStepUp: false) is { } refused)
                return NoeResult<WorkspaceInvite>.Failure(refused);
            if (record.Invite.UsedAt is not null)
                return Fail<WorkspaceInvite>(NoeErrorCode.Conflict, "Invite already used.");

            if (record.RevokedAt is null)
            {
                tx.PutInvite(record with { RevokedAt = now });
                Log.InviteRevoked(_logger, inviteId);
            }

            return NoeResult<WorkspaceInvite>.Success(record.Invite);
        }, ct);
    }

    public async ValueTask<NoeResult<UserAccount>> AcceptInviteAsync(
        string token, string displayName, string handle, ReadOnlyMemory<char> passphrase, CancellationToken ct)
    {
        if (ValidateNewUser(displayName, handle, passphrase.Span, out string name, out string normalizedHandle) is { } invalid)
            return NoeResult<UserAccount>.Failure(invalid);
        if (!IdentityTokens.TryHash(IdentityTokenPurpose.Invite, token, out var hash))
            return Fail<UserAccount>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);

        // Cheap pre-check so a guessed token cannot make the server spend 600k PBKDF2 iterations.
        var precheck = await _store.ExecuteAsync(tx =>
            !IsRedeemable(tx.FindInviteByTokenHash(hash), hash, Now) ? Fail<bool>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite)
            : tx.FindUserByHandle(normalizedHandle) is not null ? Fail<bool>(NoeErrorCode.Conflict, "Handle already in use.")
            : NoeResult<bool>.Success(true), ct);
        if (!precheck.IsSuccess)
            return NoeResult<UserAccount>.Failure(precheck.Error);

        string verifier;
        using (var slot = await _limiter.EnterHashAsync(ct).ConfigureAwait(false))
        {
            if (slot is null)
                return Fail<UserAccount>(NoeErrorCode.RateLimited, IdentitySessionErrors.Busy);
            verifier = PassphraseVerifier.Create(passphrase.Span, _options.PassphraseIterations);
        }

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            var record = tx.FindInviteByTokenHash(hash);
            if (!IsRedeemable(record, hash, now) || tx.FindWorkspace(record!.Invite.WorkspaceId) is null)
                return Fail<UserAccount>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidInvite);
            if (tx.FindUserByHandle(normalizedHandle) is not null)
                return Fail<UserAccount>(NoeErrorCode.Conflict, "Handle already in use.");

            var id = UserId.New();
            var account = new UserAccount(id, name, normalizedHandle, IdentityValidation.AvatarAccentFor(id), now);
            tx.PutUser(new IdentityUserRecord(account, verifier));
            tx.PutMember(new WorkspaceMember(record.Invite.WorkspaceId, id, record.Invite.Role, record.Invite.CreatedBy, now));
            tx.PutInvite(record with { Invite = record.Invite with { UsedAt = now } });
            Log.InviteRedeemed(_logger, record.Invite.InviteId, id);
            return NoeResult<UserAccount>.Success(account);
        }, ct);
    }

    private static bool IsRedeemable(IdentityInviteRecord? record, Sha256Digest hash, DateTimeOffset now) =>
        record is { RevokedAt: null, Invite.UsedAt: null }
        && IdentityTokens.DigestsEqual(record.TokenHash, hash)
        && now < record.Invite.ExpiresAt;
}
