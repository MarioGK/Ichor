using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

/// <summary>
/// Backing store for <see cref="IdentitySessionService"/>. Adapters (in-memory, atomic JSON, SQLite in D03/D04) provide
/// one primitive: a serializable, all-or-nothing unit of work. Every invariant (single-use invites and bootstrap codes,
/// last-owner protection, revocation) is enforced inside one <see cref="ExecuteAsync{TResult}"/> call, so an adapter only
/// has to guarantee that concurrent units do not interleave and that a unit whose callback throws persists nothing.
/// </summary>
/// <remarks>
/// The callback is synchronous and may run while a lock or a database transaction is held: it must not block on I/O.
/// Expensive work such as PBKDF2 runs before or after the unit, never inside it.
/// </remarks>
public interface IIdentityStore
{
    ValueTask<TResult> ExecuteAsync<TResult>(Func<IIdentityTransaction, TResult> work, CancellationToken ct);
}

/// <summary>
/// Row-level view of the identity tables inside one unit of work. Reads observe earlier writes of the same unit.
/// <c>Put*</c> inserts or replaces by primary key; secret columns are hashes only.
/// </summary>
public interface IIdentityTransaction
{
    IdentityUserRecord? FindUser(UserId user);

    /// <summary>Looks up by the lower-case handle (handles are unique case-insensitively).</summary>
    IdentityUserRecord? FindUserByHandle(string handle);

    /// <summary>Inserts or replaces. Throws <see cref="InvalidOperationException"/> when another user already owns the handle.</summary>
    void PutUser(IdentityUserRecord user);

    /// <summary>Every user row, including disabled ones.</summary>
    IReadOnlyList<IdentityUserRecord> ListUsers();

    WorkspaceDescriptor? FindWorkspace(WorkspaceId workspace);
    void PutWorkspace(WorkspaceDescriptor workspace);

    WorkspaceMember? FindMember(WorkspaceId workspace, UserId user);

    /// <summary>Every membership row of the workspace, including removed ones.</summary>
    IReadOnlyList<WorkspaceMember> ListMembers(WorkspaceId workspace);

    /// <summary>Every membership row of the user, including removed ones.</summary>
    IReadOnlyList<WorkspaceMember> ListMemberships(UserId user);

    void PutMember(WorkspaceMember member);

    IdentityInviteRecord? FindInvite(string inviteId);
    IdentityInviteRecord? FindInviteByTokenHash(Sha256Digest tokenHash);
    void PutInvite(IdentityInviteRecord invite);

    IdentitySessionRecord? FindSession(SessionId session);
    IdentitySessionRecord? FindSessionByTokenHash(Sha256Digest tokenHash);
    IReadOnlyList<IdentitySessionRecord> ListSessionsByUser(UserId user);
    IReadOnlyList<IdentitySessionRecord> ListSessionsByDevice(string deviceId);
    IReadOnlyList<IdentitySessionRecord> ListSessionsByPeer(PeerId peer);
    void PutSession(IdentitySessionRecord session);

    IdentityBootstrapCodeRecord? FindBootstrapCodeByHash(Sha256Digest codeHash);
    void PutBootstrapCode(IdentityBootstrapCodeRecord code);
    void DeleteBootstrapCodesForUser(UserId user);

    /// <summary>Deletes bootstrap codes whose expiry is before <paramref name="cutoff"/>; returns how many.</summary>
    int DeleteBootstrapCodesExpiredBefore(DateTimeOffset cutoff);
}

/// <summary>Optional durability hook for <see cref="InMemoryIdentityStore"/>: load once, save each committed unit.</summary>
public interface IIdentityStorePersistence
{
    IdentityStoreSnapshot? Load();

    /// <summary>Must be atomic: after a crash the previous or the new image is visible, never a torn one. Throwing aborts the commit.</summary>
    void Save(IdentityStoreSnapshot snapshot);
}
