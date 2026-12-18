using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

/// <summary>A <c>users</c> row: the public account plus the optional PBKDF2 passphrase verifier used for sign-in and step-up.</summary>
/// <param name="IsInstanceAdmin">
/// Instance-level administrator flag. Only the bootstrap user and users explicitly promoted by trusted code carry it;
/// owning a workspace never sets it.
/// </param>
public sealed record IdentityUserRecord(UserAccount Account, string? PassphraseVerifier, bool IsInstanceAdmin = false)
{
    /// <summary>Never prints the verifier.</summary>
    public override string ToString() =>
        $"{nameof(IdentityUserRecord)} {{ UserId = {Account.UserId}, Handle = {Account.Handle}, IsInstanceAdmin = {IsInstanceAdmin} }}";
}

/// <summary>An <c>invites</c> row. Only the SHA-256 hash of the invite token is stored.</summary>
public sealed record IdentityInviteRecord(WorkspaceInvite Invite, Sha256Digest TokenHash, DateTimeOffset? RevokedAt = null)
{
    public override string ToString() => $"{nameof(IdentityInviteRecord)} {{ InviteId = {Invite.InviteId}, WorkspaceId = {Invite.WorkspaceId} }}";
}

/// <summary>An <c>app_sessions</c> row. Only the SHA-256 hash of the session token is stored.</summary>
/// <param name="Session">The session as callers see it; <see cref="DeviceSession.ExpiresAt"/> is the sliding expiry.</param>
/// <param name="TokenHash">Purpose-labelled SHA-256 of the cookie token.</param>
/// <param name="AbsoluteExpiresAt">Hard upper bound that sliding renewal never extends past.</param>
public sealed record IdentitySessionRecord(DeviceSession Session, Sha256Digest TokenHash, DateTimeOffset AbsoluteExpiresAt)
{
    public override string ToString() => $"{nameof(IdentitySessionRecord)} {{ SessionId = {Session.SessionId}, UserId = {Session.UserId} }}";
}

/// <summary>A desktop bootstrap code awaiting its single exchange. Only the SHA-256 hash of the code is stored.</summary>
public sealed record IdentityBootstrapCodeRecord(
    Sha256Digest CodeHash,
    UserId UserId,
    WorkspaceId? WorkspaceId,
    DateTimeOffset IssuedAt,
    DateTimeOffset ExpiresAt,
    DateTimeOffset? ConsumedAt = null,
    SessionId? SessionId = null)
{
    public override string ToString() => $"{nameof(IdentityBootstrapCodeRecord)} {{ UserId = {UserId}, ExpiresAt = {ExpiresAt:O} }}";
}

/// <summary>Whole-store image used by persistence adapters (atomic JSON today; SQLite adapters may ignore it).</summary>
public sealed record IdentityStoreSnapshot(
    int Version,
    IReadOnlyList<IdentityUserRecord> Users,
    IReadOnlyList<WorkspaceDescriptor> Workspaces,
    IReadOnlyList<WorkspaceMember> Members,
    IReadOnlyList<IdentityInviteRecord> Invites,
    IReadOnlyList<IdentitySessionRecord> Sessions,
    IReadOnlyList<IdentityBootstrapCodeRecord> BootstrapCodes)
{
    public const int CurrentVersion = 1;

    public static IdentityStoreSnapshot Empty { get; } = new(CurrentVersion, [], [], [], [], [], []);

    public override string ToString() =>
        $"{nameof(IdentityStoreSnapshot)} {{ Users = {Users.Count}, Workspaces = {Workspaces.Count}, Sessions = {Sessions.Count} }}";
}
