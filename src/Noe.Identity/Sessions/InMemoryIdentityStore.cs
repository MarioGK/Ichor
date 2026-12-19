using System.Collections.Immutable;
using System.Text.Json;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Identity.Sessions;

/// <summary>
/// Thread-safe default <see cref="IIdentityStore"/>. Units of work run one at a time against an immutable image; the image
/// is swapped in only after the callback returns and the optional <see cref="IIdentityStorePersistence"/> saved it.
/// </summary>
public sealed class InMemoryIdentityStore : IIdentityStore
{
    private readonly Lock _gate = new();
    private readonly IIdentityStorePersistence? _persistence;
    private State _state;

    public InMemoryIdentityStore(IIdentityStorePersistence? persistence = null)
    {
        _persistence = persistence;
        _state = persistence?.Load() is { } snapshot ? State.FromSnapshot(snapshot) : State.Empty;
    }

    public ValueTask<TResult> ExecuteAsync<TResult>(Func<IIdentityTransaction, TResult> work, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(work);
        ct.ThrowIfCancellationRequested();
        lock (_gate)
        {
            var transaction = new Transaction(_state);
            TResult result;
            try
            {
                result = work(transaction);
            }
            finally
            {
                transaction.Close();
            }

            if (!ReferenceEquals(transaction.Current, _state))
            {
                _persistence?.Save(transaction.Current.ToSnapshot());
                _state = transaction.Current;
            }

            return ValueTask.FromResult(result);
        }
    }

    /// <summary>A consistent copy of every row (hashes and verifiers only; never raw secrets).</summary>
    public IdentityStoreSnapshot CreateSnapshot()
    {
        lock (_gate)
        {
            return _state.ToSnapshot();
        }
    }

    private readonly record struct MemberKey(WorkspaceId Workspace, UserId User);

    private sealed record State(
        ImmutableDictionary<UserId, IdentityUserRecord> Users,
        ImmutableDictionary<string, UserId> Handles,
        ImmutableDictionary<WorkspaceId, WorkspaceDescriptor> Workspaces,
        ImmutableDictionary<MemberKey, WorkspaceMember> Members,
        ImmutableDictionary<string, IdentityInviteRecord> Invites,
        ImmutableDictionary<Sha256Digest, string> InviteTokens,
        ImmutableDictionary<SessionId, IdentitySessionRecord> Sessions,
        ImmutableDictionary<Sha256Digest, SessionId> SessionTokens,
        ImmutableDictionary<Sha256Digest, IdentityBootstrapCodeRecord> BootstrapCodes)
    {
        public static State Empty { get; } = new(
            ImmutableDictionary<UserId, IdentityUserRecord>.Empty,
            ImmutableDictionary<string, UserId>.Empty.WithComparers(StringComparer.Ordinal),
            ImmutableDictionary<WorkspaceId, WorkspaceDescriptor>.Empty,
            ImmutableDictionary<MemberKey, WorkspaceMember>.Empty,
            ImmutableDictionary<string, IdentityInviteRecord>.Empty.WithComparers(StringComparer.Ordinal),
            ImmutableDictionary<Sha256Digest, string>.Empty,
            ImmutableDictionary<SessionId, IdentitySessionRecord>.Empty,
            ImmutableDictionary<Sha256Digest, SessionId>.Empty,
            ImmutableDictionary<Sha256Digest, IdentityBootstrapCodeRecord>.Empty);

        public static State FromSnapshot(IdentityStoreSnapshot snapshot)
        {
            ArgumentNullException.ThrowIfNull(snapshot);
            if (snapshot.Version != IdentityStoreSnapshot.CurrentVersion)
            {
                throw new InvalidDataException($"Unsupported identity store version {snapshot.Version}.");
            }

            var transaction = new Transaction(Empty);
            foreach (var user in snapshot.Users)
                transaction.PutUser(user);
            foreach (var workspace in snapshot.Workspaces)
                transaction.PutWorkspace(workspace);
            foreach (var member in snapshot.Members)
                transaction.PutMember(member);
            foreach (var invite in snapshot.Invites)
                transaction.PutInvite(invite);
            foreach (var session in snapshot.Sessions)
                transaction.PutSession(session);
            foreach (var code in snapshot.BootstrapCodes)
                transaction.PutBootstrapCode(code);
            transaction.Close();
            return transaction.Current;
        }

        public IdentityStoreSnapshot ToSnapshot() => new(
            IdentityStoreSnapshot.CurrentVersion,
            [.. Users.Values.OrderBy(u => u.Account.UserId)],
            [.. Workspaces.Values.OrderBy(w => w.WorkspaceId)],
            [.. Members.Values.OrderBy(m => m.WorkspaceId).ThenBy(m => m.UserId)],
            [.. Invites.Values.OrderBy(i => i.Invite.InviteId, StringComparer.Ordinal)],
            [.. Sessions.Values.OrderBy(s => s.Session.SessionId)],
            [.. BootstrapCodes.Values.OrderBy(c => c.CodeHash)]);
    }

    private sealed class Transaction(State state) : IIdentityTransaction
    {
        private bool _closed;

        public State Current { get; private set; } = state;

        public void Close() => _closed = true;

        private State Read()
        {
            ObjectDisposedException.ThrowIf(_closed, this);
            return Current;
        }

        public IdentityUserRecord? FindUser(UserId user) => Read().Users.GetValueOrDefault(user);

        public IReadOnlyList<IdentityUserRecord> ListUsers() => [.. Read().Users.Values];

        public IdentityUserRecord? FindUserByHandle(string handle)
        {
            ArgumentNullException.ThrowIfNull(handle);
            var s = Read();
            return s.Handles.TryGetValue(handle.ToLowerInvariant(), out var id) ? s.Users.GetValueOrDefault(id) : null;
        }

        public void PutUser(IdentityUserRecord user)
        {
            ArgumentNullException.ThrowIfNull(user);
            var s = Read();
            string handle = user.Account.Handle.ToLowerInvariant();
            if (s.Handles.TryGetValue(handle, out var owner) && owner != user.Account.UserId)
            {
                throw new InvalidOperationException("Handle already in use.");
            }

            var handles = s.Handles;
            if (s.Users.TryGetValue(user.Account.UserId, out var previous))
            {
                handles = handles.Remove(previous.Account.Handle.ToLowerInvariant());
            }

            Current = s with { Users = s.Users.SetItem(user.Account.UserId, user), Handles = handles.SetItem(handle, user.Account.UserId) };
        }

        public WorkspaceDescriptor? FindWorkspace(WorkspaceId workspace) => Read().Workspaces.GetValueOrDefault(workspace);

        public void PutWorkspace(WorkspaceDescriptor workspace)
        {
            ArgumentNullException.ThrowIfNull(workspace);
            var s = Read();
            Current = s with { Workspaces = s.Workspaces.SetItem(workspace.WorkspaceId, workspace) };
        }

        public WorkspaceMember? FindMember(WorkspaceId workspace, UserId user) =>
            Read().Members.GetValueOrDefault(new MemberKey(workspace, user));

        public IReadOnlyList<WorkspaceMember> ListMembers(WorkspaceId workspace) =>
            [.. Read().Members.Values.Where(m => m.WorkspaceId == workspace).OrderBy(m => m.JoinedAt).ThenBy(m => m.UserId)];

        public IReadOnlyList<WorkspaceMember> ListMemberships(UserId user) =>
            [.. Read().Members.Values.Where(m => m.UserId == user).OrderBy(m => m.JoinedAt).ThenBy(m => m.WorkspaceId)];

        public void PutMember(WorkspaceMember member)
        {
            ArgumentNullException.ThrowIfNull(member);
            var s = Read();
            Current = s with { Members = s.Members.SetItem(new MemberKey(member.WorkspaceId, member.UserId), member) };
        }

        public IdentityInviteRecord? FindInvite(string inviteId)
        {
            ArgumentNullException.ThrowIfNull(inviteId);
            return Read().Invites.GetValueOrDefault(inviteId);
        }

        public IdentityInviteRecord? FindInviteByTokenHash(Sha256Digest tokenHash)
        {
            var s = Read();
            return s.InviteTokens.TryGetValue(tokenHash, out var id) ? s.Invites.GetValueOrDefault(id) : null;
        }

        public void PutInvite(IdentityInviteRecord invite)
        {
            ArgumentNullException.ThrowIfNull(invite);
            var s = Read();
            string id = invite.Invite.InviteId;
            if (s.InviteTokens.TryGetValue(invite.TokenHash, out var owner) && owner != id)
            {
                throw new InvalidOperationException("Invite token hash collision.");
            }

            var tokens = s.InviteTokens;
            if (s.Invites.TryGetValue(id, out var previous))
            {
                tokens = tokens.Remove(previous.TokenHash);
            }

            Current = s with { Invites = s.Invites.SetItem(id, invite), InviteTokens = tokens.SetItem(invite.TokenHash, id) };
        }

        public IdentitySessionRecord? FindSession(SessionId session) => Read().Sessions.GetValueOrDefault(session);

        public IdentitySessionRecord? FindSessionByTokenHash(Sha256Digest tokenHash)
        {
            var s = Read();
            return s.SessionTokens.TryGetValue(tokenHash, out var id) ? s.Sessions.GetValueOrDefault(id) : null;
        }

        public IReadOnlyList<IdentitySessionRecord> ListSessionsByUser(UserId user) =>
            [.. Read().Sessions.Values.Where(r => r.Session.UserId == user).OrderBy(r => r.Session.SessionId)];

        public IReadOnlyList<IdentitySessionRecord> ListSessionsByDevice(string deviceId)
        {
            ArgumentNullException.ThrowIfNull(deviceId);
            return [.. Read().Sessions.Values
                .Where(r => string.Equals(r.Session.DeviceId, deviceId, StringComparison.Ordinal))
                .OrderBy(r => r.Session.SessionId)];
        }

        public IReadOnlyList<IdentitySessionRecord> ListSessionsByPeer(PeerId peer) =>
            [.. Read().Sessions.Values.Where(r => r.Session.MeshPeerRef == peer).OrderBy(r => r.Session.SessionId)];

        public void PutSession(IdentitySessionRecord session)
        {
            ArgumentNullException.ThrowIfNull(session);
            var s = Read();
            var id = session.Session.SessionId;
            if (s.SessionTokens.TryGetValue(session.TokenHash, out var owner) && owner != id)
            {
                throw new InvalidOperationException("Session token hash collision.");
            }

            var tokens = s.SessionTokens;
            if (s.Sessions.TryGetValue(id, out var previous))
            {
                tokens = tokens.Remove(previous.TokenHash);
            }

            Current = s with { Sessions = s.Sessions.SetItem(id, session), SessionTokens = tokens.SetItem(session.TokenHash, id) };
        }

        public IdentityBootstrapCodeRecord? FindBootstrapCodeByHash(Sha256Digest codeHash) =>
            Read().BootstrapCodes.GetValueOrDefault(codeHash);

        public void PutBootstrapCode(IdentityBootstrapCodeRecord code)
        {
            ArgumentNullException.ThrowIfNull(code);
            var s = Read();
            Current = s with { BootstrapCodes = s.BootstrapCodes.SetItem(code.CodeHash, code) };
        }

        public void DeleteBootstrapCodesForUser(UserId user)
        {
            var s = Read();
            var keys = s.BootstrapCodes.Values.Where(c => c.UserId == user).Select(c => c.CodeHash);
            Current = s with { BootstrapCodes = s.BootstrapCodes.RemoveRange(keys) };
        }

        public int DeleteBootstrapCodesExpiredBefore(DateTimeOffset cutoff)
        {
            var s = Read();
            var expired = s.BootstrapCodes.Values.Where(c => c.ExpiresAt < cutoff).Select(c => c.CodeHash).ToList();
            if (expired.Count > 0)
            {
                Current = s with { BootstrapCodes = s.BootstrapCodes.RemoveRange(expired) };
            }

            return expired.Count;
        }
    }
}

/// <summary>
/// Saves the identity image as one JSON file through write-to-temp, flush-to-disk and atomic rename, so a crash leaves
/// either the previous or the new file. The file is created owner-read/write only on Unix.
/// </summary>
public sealed class AtomicJsonIdentityStorePersistence : IIdentityStorePersistence
{
    private readonly string _path;

    public AtomicJsonIdentityStorePersistence(string path)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(path);
        _path = Path.GetFullPath(path);
    }

    public IdentityStoreSnapshot? Load()
    {
        if (!File.Exists(_path))
        {
            return null;
        }

        using var stream = new FileStream(_path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return JsonSerializer.Deserialize<IdentityStoreSnapshot>(stream, NoeJsonConventions.Options)
            ?? throw new InvalidDataException("Identity store file is empty.");
    }

    public void Save(IdentityStoreSnapshot snapshot)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        string directory = Path.GetDirectoryName(_path)!;
        Directory.CreateDirectory(directory);
        string temp = Path.Combine(directory, $".{Path.GetFileName(_path)}.{Guid.NewGuid():N}.tmp");
        var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
        if (!OperatingSystem.IsWindows())
        {
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }

        try
        {
            using (var stream = new FileStream(temp, options))
            {
                JsonSerializer.Serialize(stream, snapshot, NoeJsonConventions.Options);
                stream.Flush(flushToDisk: true);
            }

            File.Move(temp, _path, overwrite: true);
        }
        catch
        {
            TryDelete(temp);
            throw;
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            File.Delete(path);
        }
        catch (IOException)
        {
        }
        catch (UnauthorizedAccessException)
        {
        }
    }
}
