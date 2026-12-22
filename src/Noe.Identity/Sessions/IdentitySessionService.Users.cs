using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Service;

namespace Noe.Identity.Sessions;

public sealed partial class IdentitySessionService
{
    // ------------------------------------------------------------------------------------------------------------
    // Users
    // ------------------------------------------------------------------------------------------------------------

    /// <summary>
    /// Creates a local user with a passphrase. Only trusted host code (<see cref="PrincipalKind.System"/>) may call this,
    /// e.g. first-run setup. The first user of an empty store is the bootstrap instance administrator; nobody else is.
    /// </summary>
    public ValueTask<NoeResult<UserAccount>> CreateUserAsync(
        Principal actor, string displayName, string handle, ReadOnlyMemory<char> passphrase, CancellationToken ct) =>
        CreateUserAsync(actor, displayName, handle, passphrase, instanceAdmin: false, ct);

    /// <summary>As <see cref="CreateUserAsync(Principal, string, string, ReadOnlyMemory{char}, CancellationToken)"/>, explicitly granting instance administration.</summary>
    public async ValueTask<NoeResult<UserAccount>> CreateUserAsync(
        Principal actor, string displayName, string handle, ReadOnlyMemory<char> passphrase, bool instanceAdmin, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (actor.Kind != PrincipalKind.System)
            return Fail<UserAccount>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);
        if (ValidateNewUser(displayName, handle, passphrase.Span, out string name, out string normalizedHandle) is { } invalid)
            return NoeResult<UserAccount>.Failure(invalid);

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
            if (!TryResolveActor(tx, actor, now, out _, out var denied))
                return NoeResult<UserAccount>.Failure(denied);
            if (tx.FindUserByHandle(normalizedHandle) is not null)
                return Fail<UserAccount>(NoeErrorCode.Conflict, "Handle already in use.");

            var id = UserId.New();
            var account = new UserAccount(id, name, normalizedHandle, IdentityValidation.AvatarAccentFor(id), now);
            bool bootstrap = tx.ListUsers().Count == 0;
            tx.PutUser(new IdentityUserRecord(account, verifier, IsInstanceAdmin: instanceAdmin || bootstrap));
            return NoeResult<UserAccount>.Success(account);
        }, ct);
    }

    /// <summary>
    /// Grants or withdraws instance administration. Trusted host code, or an instance administrator with a fresh step-up,
    /// may call it. The last enabled instance administrator cannot be demoted.
    /// </summary>
    public async ValueTask<NoeResult<bool>> SetInstanceAdminAsync(Principal actor, UserId user, bool isInstanceAdmin, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<bool>.Failure(denied);
            if (!who.IsSystem && who.User is not { IsInstanceAdmin: true })
                return Fail<bool>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);
            if (!HasFreshStepUp(who, now))
                return Fail<bool>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
            if (tx.FindUser(user) is not { } target)
                return Fail<bool>(NoeErrorCode.NotFound, "User not found.");
            if (target.IsInstanceAdmin == isInstanceAdmin)
                return NoeResult<bool>.Success(isInstanceAdmin);
            if (!isInstanceAdmin && tx.ListUsers().Count(u => u is { IsInstanceAdmin: true, Account.DisabledAt: null }) <= 1)
                return Fail<bool>(NoeErrorCode.Conflict, "An instance must keep at least one administrator.");

            tx.PutUser(target with { IsInstanceAdmin = isInstanceAdmin });
            return NoeResult<bool>.Success(isInstanceAdmin);
        }, ct);
    }

    public async ValueTask<NoeResult<UserAccount>> GetUserAsync(Principal actor, UserId user, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            if (!TryResolveActor(tx, actor, Now, out var who, out var denied))
                return NoeResult<UserAccount>.Failure(denied);

            var target = tx.FindUser(user);
            bool visible = target is not null
                && (who.IsSystem || who.UserId == user || SharesWorkspace(tx, who.UserId, user));
            return visible
                ? NoeResult<UserAccount>.Success(target!.Account)
                : Fail<UserAccount>(NoeErrorCode.NotFound, "User not found.");
        }, ct);
    }

    private NoeError? ValidateNewUser(
        string displayName, string handle, ReadOnlySpan<char> passphrase, out string name, out string normalizedHandle)
    {
        normalizedHandle = string.Empty;
        if (!IdentityValidation.TryNormalizeLabel(displayName, IdentityValidation.MaxDisplayNameLength, out name))
            return new NoeError(NoeErrorCode.ValidationFailed, "Display name must be 1-64 printable characters.");
        if (!IdentityValidation.TryNormalizeHandle(handle, out normalizedHandle))
            return new NoeError(NoeErrorCode.ValidationFailed, "Handle must be 2-32 characters of a-z, 0-9, '_' or '-'.");
        if (!IdentityValidation.IsAcceptablePassphrase(passphrase, _options.MinPassphraseLength))
            return new NoeError(NoeErrorCode.ValidationFailed, $"Passphrase must be at least {_options.MinPassphraseLength} characters.");
        return null;
    }
}
