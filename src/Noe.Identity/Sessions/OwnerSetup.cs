using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

public sealed partial class IdentitySessionService
{
    public ValueTask<bool> HasUsersAsync(CancellationToken ct) =>
        _store.ExecuteAsync(tx => tx.ListUsers().Count != 0, ct);

    /// <summary>The empty-store test and all three inserts commit together, even across CLI and UI setup.</summary>
    public async ValueTask<NoeResult<UserAccount>> CreateFirstOwnerAsync(
        string displayName, string handle, string workspace, ReadOnlyMemory<char> passphrase, CancellationToken ct)
    {
        if (ValidateNewUser(displayName, handle, passphrase.Span, out var name, out var normalized) is { } error)
            return NoeResult<UserAccount>.Failure(error);
        if (!IdentityValidation.TryNormalizeLabel(workspace, IdentityValidation.MaxWorkspaceNameLength, out var label))
            return Fail<UserAccount>(NoeErrorCode.ValidationFailed, "Workspace name must be 1-80 printable characters.");

        string verifier;
        using (var slot = await _limiter.EnterHashAsync(ct).ConfigureAwait(false))
        {
            if (slot is null)
                return Fail<UserAccount>(NoeErrorCode.RateLimited, IdentitySessionErrors.Busy);
            verifier = PassphraseVerifier.Create(passphrase.Span, _options.PassphraseIterations);
        }

        return await _store.ExecuteAsync(tx =>
        {
            if (tx.ListUsers().Count != 0)
                return Fail<UserAccount>(NoeErrorCode.Conflict, "This instance already has users.");

            var now = Now;
            var id = UserId.New();
            var account = new UserAccount(id, name, normalized, IdentityValidation.AvatarAccentFor(id), now);
            var workspaceId = WorkspaceId.New();
            tx.PutUser(new IdentityUserRecord(account, verifier, IsInstanceAdmin: true));
            tx.PutWorkspace(new WorkspaceDescriptor(workspaceId, label, id, "#3d9cff", now));
            tx.PutMember(new WorkspaceMember(workspaceId, id, WorkspaceRole.Owner, InvitedBy: null, JoinedAt: now));
            return NoeResult<UserAccount>.Success(account);
        }, ct);
    }

    /// <summary>Local recovery only. Invalidate existing sessions and outstanding desktop codes in the same commit.</summary>
    public async ValueTask<NoeResult<bool>> ResetPassphraseAsync(
        Principal actor, string handle, ReadOnlyMemory<char> passphrase, CancellationToken ct)
    {
        if (actor.Kind != PrincipalKind.System)
            return Fail<bool>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);
        if (!IdentityValidation.IsAcceptablePassphrase(passphrase.Span, _options.MinPassphraseLength))
            return Fail<bool>(NoeErrorCode.ValidationFailed, $"Use at least {_options.MinPassphraseLength} characters.");

        using var slot = await _limiter.EnterHashAsync(ct).ConfigureAwait(false);
        if (slot is null)
            return Fail<bool>(NoeErrorCode.RateLimited, IdentitySessionErrors.Busy);
        var verifier = PassphraseVerifier.Create(passphrase.Span, _options.PassphraseIterations);
        return await _store.ExecuteAsync(tx =>
        {
            if (tx.FindUserByHandle(handle) is not { Account.DisabledAt: null } user)
                return Fail<bool>(NoeErrorCode.NotFound, "User not found.");

            tx.PutUser(user with { PassphraseVerifier = verifier });
            foreach (var session in tx.ListSessionsByUser(user.Account.UserId))
                Revoke(tx, session, Now);
            tx.DeleteBootstrapCodesForUser(user.Account.UserId);
            return NoeResult<bool>.Success(true);
        }, ct);
    }
}
