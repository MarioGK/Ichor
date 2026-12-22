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
public sealed partial class IdentitySessionService : IIdentitySessionService, IDeviceSessionTokenService, IWorkspaceMembershipChecker, IDisposable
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

    public void Dispose() => _limiter.Dispose();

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
