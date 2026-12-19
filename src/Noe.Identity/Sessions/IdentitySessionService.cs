using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Service;

namespace Noe.Identity.Sessions;

/// <summary>
/// Users, workspaces, memberships, invites, device sessions, revocation, step-up and the desktop bootstrap exchange
/// (§7.7, §8.1–§8.2, §18.8). Every bearer secret is 256 bits from the CSPRNG and is stored only as a purpose-labelled
/// SHA-256 hash; each check-and-consume runs inside one <see cref="IIdentityStore"/> unit of work, so invites and
/// bootstrap codes are single-use under concurrency. PBKDF2 always runs outside the unit.
/// </summary>
/// <remarks>
/// Authorization: <see cref="PrincipalKind.System"/> is trusted host code. <see cref="PrincipalKind.User"/> must carry the
/// <see cref="Principal.SessionId"/> of a live session of that user, re-checked against the store on every call, so a
/// revocation takes effect immediately. Owner-only changes to membership additionally need a fresh step-up.
/// Passphrase checks are throttled per account (exponential lockout) and PBKDF2 concurrency is capped.
/// </remarks>
public sealed partial class IdentitySessionService : IIdentitySessionService, IDeviceSessionTokenService, IWorkspaceMembershipChecker
{
    private readonly IIdentityStore _store;
    private readonly IdentitySessionOptions _options;
    private readonly TimeProvider _time;
    private readonly ILogger _logger;
    private readonly Lazy<string> _decoyVerifier;
    private readonly PassphraseAttemptLimiter _limiter;

    public IdentitySessionService(
        IIdentityStore store,
        IOptions<IdentitySessionOptions> options,
        TimeProvider timeProvider,
        ILogger<IdentitySessionService>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(store);
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(timeProvider);
        _store = store;
        _options = options.Value;
        _options.Validate();
        _time = timeProvider;
        _logger = logger ?? NullLogger<IdentitySessionService>.Instance;
        _limiter = new PassphraseAttemptLimiter(_options, timeProvider);

        // Unknown users verify against a decoy with the same work factor, so timing does not reveal which handles exist.
        _decoyVerifier = new Lazy<string>(
            () => PassphraseVerifier.Create(IdentityTokens.Generate(), _options.PassphraseIterations),
            LazyThreadSafetyMode.ExecutionAndPublication);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Users and workspaces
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

    public async ValueTask<NoeResult<WorkspaceDescriptor>> CreateWorkspaceAsync(
        Principal actor, string name, string defaultAccent, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!IdentityValidation.TryNormalizeLabel(name, IdentityValidation.MaxWorkspaceNameLength, out string workspaceName))
            return Fail<WorkspaceDescriptor>(NoeErrorCode.ValidationFailed, "Workspace name must be 1-80 printable characters.");
        if (!IdentityValidation.TryNormalizeAccent(defaultAccent, out string accent))
            return Fail<WorkspaceDescriptor>(NoeErrorCode.ValidationFailed, "Accent must be a #rrggbb color.");

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<WorkspaceDescriptor>.Failure(denied);
            if (who.UserId is not { } owner)
                return Fail<WorkspaceDescriptor>(NoeErrorCode.ValidationFailed, "A workspace needs an owning user.");

            var workspace = new WorkspaceDescriptor(WorkspaceId.New(), workspaceName, owner, accent, now);
            tx.PutWorkspace(workspace);
            tx.PutMember(new WorkspaceMember(workspace.WorkspaceId, owner, WorkspaceRole.Owner, InvitedBy: null, JoinedAt: now));
            return NoeResult<WorkspaceDescriptor>.Success(workspace);
        }, ct);
    }

    public async ValueTask<NoeResult<WorkspaceDescriptor>> GetWorkspaceAsync(Principal actor, WorkspaceId workspace, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            if (!TryResolveActor(tx, actor, Now, out var who, out var denied))
                return NoeResult<WorkspaceDescriptor>.Failure(denied);

            return tx.FindWorkspace(workspace) is { } found && CanView(tx, who, workspace)
                ? NoeResult<WorkspaceDescriptor>.Success(found)
                : Fail<WorkspaceDescriptor>(NoeErrorCode.NotFound, "Workspace not found.");
        }, ct);
    }

    public async ValueTask<NoeResult<IReadOnlyList<WorkspaceMember>>> ListMembersAsync(Principal actor, WorkspaceId workspace, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            if (!TryResolveActor(tx, actor, Now, out var who, out var denied))
                return NoeResult<IReadOnlyList<WorkspaceMember>>.Failure(denied);
            if (tx.FindWorkspace(workspace) is null || !CanView(tx, who, workspace))
                return Fail<IReadOnlyList<WorkspaceMember>>(NoeErrorCode.NotFound, "Workspace not found.");

            IReadOnlyList<WorkspaceMember> active = [.. tx.ListMembers(workspace).Where(m => m.RemovedAt is null)];
            return NoeResult<IReadOnlyList<WorkspaceMember>>.Success(active);
        }, ct);
    }

    /// <summary>Owner-only, with a fresh step-up. Demoting the last owner fails with <see cref="NoeErrorCode.Conflict"/>.</summary>
    public async ValueTask<NoeResult<WorkspaceMember>> SetRoleAsync(
        Principal actor, WorkspaceId workspace, UserId member, WorkspaceRole role, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        if (!Enum.IsDefined(role))
            return Fail<WorkspaceMember>(NoeErrorCode.ValidationFailed, "Unknown workspace role.");

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<WorkspaceMember>.Failure(denied);
            if (AuthorizeOwner(tx, who, workspace, now, requireStepUp: true) is { } refused)
                return NoeResult<WorkspaceMember>.Failure(refused);
            if (ActiveMember(tx, workspace, member) is not { } target)
                return Fail<WorkspaceMember>(NoeErrorCode.NotFound, "Member not found.");
            if (target.Role == role)
                return NoeResult<WorkspaceMember>.Success(target);
            if (target.Role == WorkspaceRole.Owner && CountOwners(tx, workspace) <= 1)
                return Fail<WorkspaceMember>(NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);

            var updated = target with { Role = role };
            tx.PutMember(updated);
            KeepPrimaryOwnerCurrent(tx, workspace);
            return NoeResult<WorkspaceMember>.Success(updated);
        }, ct);
    }

    /// <summary>Owners (with a fresh step-up) remove anyone; any member may leave. The last owner can never be removed.</summary>
    public async ValueTask<NoeResult<WorkspaceMember>> RemoveMemberAsync(Principal actor, WorkspaceId workspace, UserId member, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(actor);
        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (!TryResolveActor(tx, actor, now, out var who, out var denied))
                return NoeResult<WorkspaceMember>.Failure(denied);

            bool leaving = !who.IsSystem && who.UserId == member;
            if (!leaving && AuthorizeOwner(tx, who, workspace, now, requireStepUp: true) is { } refused)
                return NoeResult<WorkspaceMember>.Failure(refused);
            if (ActiveMember(tx, workspace, member) is not { } target)
                return Fail<WorkspaceMember>(NoeErrorCode.NotFound, "Member not found.");
            if (target.Role == WorkspaceRole.Owner && CountOwners(tx, workspace) <= 1)
                return Fail<WorkspaceMember>(NoeErrorCode.Conflict, IdentitySessionErrors.LastOwner);

            var removed = target with { RemovedAt = now };
            tx.PutMember(removed);
            KeepPrimaryOwnerCurrent(tx, workspace);
            return NoeResult<WorkspaceMember>.Success(removed);
        }, ct);
    }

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
    // Step-up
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

    /// <summary>Whether <paramref name="user"/> is an enabled, active member of <paramref name="workspace"/> holding exactly <paramref name="role"/>.</summary>
    public async ValueTask<bool> IsActiveMemberAsync(UserId user, WorkspaceId workspace, WorkspaceRole role, CancellationToken ct) =>
        await _store.ExecuteAsync(tx =>
            tx.FindUser(user) is { Account.DisabledAt: null }
            && tx.FindWorkspace(workspace) is not null
            && ActiveMember(tx, workspace, user) is { } member
            && member.Role == role, ct);

    // ------------------------------------------------------------------------------------------------------------
    // Desktop bootstrap exchange (§18.8, Astra M21)
    // ------------------------------------------------------------------------------------------------------------

    public async ValueTask<NoeResult<IssuedBootstrapCode>> MintBootstrapCodeAsync(
        UserId user, WorkspaceId? workspace = null, TimeSpan? ttl = null, CancellationToken ct = default)
    {
        var lifetime = ttl ?? _options.BootstrapCodeTtl;
        if (lifetime <= TimeSpan.Zero || lifetime > IdentitySessionOptions.MaxBootstrapCodeTtl)
            return Fail<IssuedBootstrapCode>(NoeErrorCode.ValidationFailed, "Bootstrap codes live more than 0 and at most 60 seconds.");

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (tx.FindUser(user) is not { Account.DisabledAt: null })
                return Fail<IssuedBootstrapCode>(NoeErrorCode.NotFound, "User not found.");
            if (workspace is { } ws && (tx.FindWorkspace(ws) is null || ActiveMember(tx, ws, user) is null))
                return Fail<IssuedBootstrapCode>(NoeErrorCode.NotFound, "Workspace not found.");

            tx.DeleteBootstrapCodesExpiredBefore(now);
            string code = IdentityTokens.Generate();
            var record = new IdentityBootstrapCodeRecord(
                IdentityTokens.Hash(IdentityTokenPurpose.BootstrapCode, code), user, workspace, now, now + lifetime);
            tx.PutBootstrapCode(record);
            return NoeResult<IssuedBootstrapCode>.Success(new IssuedBootstrapCode(code, user, workspace, record.ExpiresAt));
        }, ct);
    }

    /// <summary>Contract form of <see cref="ExchangeBootstrapCodeWithTokenAsync"/>. It consumes the code but cannot return the cookie token.</summary>
    public async ValueTask<NoeResult<DeviceSession>> ExchangeBootstrapCodeAsync(BootstrapCodeExchange exchange, CancellationToken ct) =>
        WithoutToken(await ExchangeBootstrapCodeWithTokenAsync(exchange, ct));

    public async ValueTask<NoeResult<IssuedDeviceSession>> ExchangeBootstrapCodeWithTokenAsync(BootstrapCodeExchange exchange, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(exchange);
        if (!IdentityValidation.IsValidDeviceId(exchange.DeviceId))
            return Fail<IssuedDeviceSession>(NoeErrorCode.ValidationFailed, "Invalid device id.");
        if (!IdentityTokens.TryHash(IdentityTokenPurpose.BootstrapCode, exchange.Code, out var hash))
            return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            var record = tx.FindBootstrapCodeByHash(hash);
            if (record is null || !IdentityTokens.DigestsEqual(record.CodeHash, hash))
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
            if (record.ConsumedAt is not null)
            {
                Log.BootstrapReplay(_logger, record.UserId);
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
            }

            // Burn the code before any other check so an expired or stale code can never be retried.
            var consumed = record with { ConsumedAt = now };
            bool usable = now < record.ExpiresAt
                && tx.FindUser(record.UserId) is { Account.DisabledAt: null }
                && (record.WorkspaceId is not { } ws || ActiveMember(tx, ws, record.UserId) is not null);
            if (!usable)
            {
                tx.PutBootstrapCode(consumed);
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
            }

            var (session, token) = CreateSession(tx, record.UserId, exchange.DeviceId, exchange.UserAgentDigest, meshPeer: null, now);
            tx.PutBootstrapCode(consumed with { SessionId = session.Session.SessionId });
            Log.SessionOpened(_logger, session.Session.SessionId, record.UserId);
            return NoeResult<IssuedDeviceSession>.Success(new IssuedDeviceSession(session.Session, token, session.AbsoluteExpiresAt, record.WorkspaceId));
        }, ct);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Internals
    // ------------------------------------------------------------------------------------------------------------

    private DateTimeOffset Now => _time.GetUtcNow();

    private readonly record struct Actor(bool IsSystem, IdentityUserRecord? User, IdentitySessionRecord? Session)
    {
        public UserId? UserId => User?.Account.UserId;
    }

    private static NoeResult<T> Fail<T>(NoeErrorCode code, string message) => NoeResult<T>.Failure(code, message);

    private static NoeResult<DeviceSession> WithoutToken(NoeResult<IssuedDeviceSession> issued) =>
        issued.IsSuccess ? NoeResult<DeviceSession>.Success(issued.Value.Session) : NoeResult<DeviceSession>.Failure(issued.Error);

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

    /// <summary>System is trusted; a User principal must present a live session of that same, enabled user.</summary>
    private static bool TryResolveActor(IIdentityTransaction tx, Principal principal, DateTimeOffset now, out Actor actor, out NoeError error)
    {
        actor = default;
        error = new NoeError(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotAuthenticated);
        switch (principal.Kind)
        {
            case PrincipalKind.System:
            {
                IdentityUserRecord? user = null;
                if (principal.UserId is { } id && (user = tx.FindUser(id)) is not { Account.DisabledAt: null })
                    return false;
                actor = new Actor(IsSystem: true, user, Session: null);
                return true;
            }

            case PrincipalKind.User when principal is { UserId: { } userId, SessionId: { } sessionId }:
            {
                var session = tx.FindSession(sessionId);
                if (session is null || session.Session.UserId != userId || !IsLive(session, now))
                {
                    error = new NoeError(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidSession);
                    return false;
                }

                if (tx.FindUser(userId) is not { Account.DisabledAt: null } user)
                    return false;
                actor = new Actor(IsSystem: false, user, session);
                return true;
            }

            default:
                return false;
        }
    }

    private static bool IsLive(IdentitySessionRecord record, DateTimeOffset now) =>
        record.Session.RevokedAt is null && now < record.Session.ExpiresAt && now < record.AbsoluteExpiresAt;

    private bool HasFreshStepUp(Actor actor, DateTimeOffset now) =>
        actor.IsSystem || (actor.Session is { } s && IsStepUpFresh(s.Session, now, _options.StepUpWindow));

    private static WorkspaceMember? ActiveMember(IIdentityTransaction tx, WorkspaceId workspace, UserId user) =>
        tx.FindMember(workspace, user) is { RemovedAt: null } member ? member : null;

    private static int CountOwners(IIdentityTransaction tx, WorkspaceId workspace) =>
        tx.ListMembers(workspace).Count(m => m is { RemovedAt: null, Role: WorkspaceRole.Owner });

    private static bool CanView(IIdentityTransaction tx, Actor actor, WorkspaceId workspace) =>
        actor.IsSystem || (actor.UserId is { } id && ActiveMember(tx, workspace, id) is not null);

    private static bool SharesWorkspace(IIdentityTransaction tx, UserId? actor, UserId other)
    {
        if (actor is not { } self)
            return false;
        var mine = tx.ListMemberships(self).Where(m => m.RemovedAt is null).Select(m => m.WorkspaceId).ToHashSet();
        return tx.ListMemberships(other).Any(m => m.RemovedAt is null && mine.Contains(m.WorkspaceId));
    }

    /// <summary>Null when the actor is System or an active owner (with a fresh step-up when required); otherwise the refusal.</summary>
    private NoeError? AuthorizeOwner(IIdentityTransaction tx, Actor actor, WorkspaceId workspace, DateTimeOffset now, bool requireStepUp)
    {
        if (tx.FindWorkspace(workspace) is null)
            return new NoeError(NoeErrorCode.NotFound, "Workspace not found.");
        if (actor.IsSystem)
            return null;

        var membership = actor.UserId is { } id ? ActiveMember(tx, workspace, id) : null;
        if (membership is null)
            return new NoeError(NoeErrorCode.NotFound, "Workspace not found.");
        if (membership.Role != WorkspaceRole.Owner)
            return new NoeError(NoeErrorCode.PolicyDenied, IdentitySessionErrors.NotPermitted);
        if (requireStepUp && !HasFreshStepUp(actor, now))
            return new NoeError(NoeErrorCode.PolicyDenied, IdentitySessionErrors.StepUpRequired);
        return null;
    }

    /// <summary>System, the user themself, or an owner of any workspace the user is an active member of.</summary>
    private static bool CanManageSessionsOf(IIdentityTransaction tx, Actor actor, UserId target)
    {
        if (actor.IsSystem || actor.UserId == target)
            return true;
        if (actor.UserId is not { } self)
            return false;

        var owned = tx.ListMemberships(self)
            .Where(m => m is { RemovedAt: null, Role: WorkspaceRole.Owner })
            .Select(m => m.WorkspaceId)
            .ToHashSet();
        return owned.Count > 0 && tx.ListMemberships(target).Any(m => m.RemovedAt is null && owned.Contains(m.WorkspaceId));
    }

    /// <summary>Keeps <see cref="WorkspaceDescriptor.OwnerUserId"/> pointing at an active owner after demotion or removal.</summary>
    private static void KeepPrimaryOwnerCurrent(IIdentityTransaction tx, WorkspaceId workspace)
    {
        if (tx.FindWorkspace(workspace) is not { } descriptor
            || ActiveMember(tx, workspace, descriptor.OwnerUserId) is { Role: WorkspaceRole.Owner })
        {
            return;
        }

        var successor = tx.ListMembers(workspace).FirstOrDefault(m => m is { RemovedAt: null, Role: WorkspaceRole.Owner });
        if (successor is not null)
            tx.PutWorkspace(descriptor with { OwnerUserId = successor.UserId });
    }

    private static bool IsRedeemable(IdentityInviteRecord? record, Sha256Digest hash, DateTimeOffset now) =>
        record is { RevokedAt: null, Invite.UsedAt: null }
        && IdentityTokens.DigestsEqual(record.TokenHash, hash)
        && now < record.Invite.ExpiresAt;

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

    private static partial class Log
    {
        [LoggerMessage(EventId = 1, Level = LogLevel.Information, Message = "Device session {SessionId} opened for user {UserId}.")]
        public static partial void SessionOpened(ILogger logger, SessionId sessionId, UserId userId);

        [LoggerMessage(EventId = 2, Level = LogLevel.Information, Message = "Device session {SessionId} of user {UserId} revoked.")]
        public static partial void SessionRevoked(ILogger logger, SessionId sessionId, UserId userId);

        [LoggerMessage(EventId = 3, Level = LogLevel.Warning, Message = "Sign-in rejected: invalid credentials.")]
        public static partial void SignInFailed(ILogger logger);

        [LoggerMessage(EventId = 4, Level = LogLevel.Warning, Message = "Step-up rejected for session {SessionId}.")]
        public static partial void StepUpFailed(ILogger logger, SessionId sessionId);

        [LoggerMessage(EventId = 5, Level = LogLevel.Warning, Message = "Replayed desktop bootstrap code for user {UserId} rejected.")]
        public static partial void BootstrapReplay(ILogger logger, UserId userId);

        [LoggerMessage(EventId = 6, Level = LogLevel.Information, Message = "Invite {InviteId} created for workspace {WorkspaceId}.")]
        public static partial void InviteCreated(ILogger logger, string inviteId, WorkspaceId workspaceId);

        [LoggerMessage(EventId = 7, Level = LogLevel.Information, Message = "Invite {InviteId} redeemed by new user {UserId}.")]
        public static partial void InviteRedeemed(ILogger logger, string inviteId, UserId userId);

        [LoggerMessage(EventId = 8, Level = LogLevel.Information, Message = "Invite {InviteId} revoked.")]
        public static partial void InviteRevoked(ILogger logger, string inviteId);

        [LoggerMessage(EventId = 9, Level = LogLevel.Warning, Message = "Passphrase check refused: account temporarily locked out.")]
        public static partial void PassphraseLockedOut(ILogger logger);
    }
}
