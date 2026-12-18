using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Abstractions.Policy;

public interface IIdentitySessionService
{
    ValueTask<NoeResult<UserAccount>> GetUserAsync(Principal actor, UserId user, CancellationToken ct);
    ValueTask<NoeResult<WorkspaceDescriptor>> CreateWorkspaceAsync(Principal actor, string name, string defaultAccent, CancellationToken ct);
    ValueTask<NoeResult<WorkspaceDescriptor>> GetWorkspaceAsync(Principal actor, WorkspaceId workspace, CancellationToken ct);
    ValueTask<NoeResult<IReadOnlyList<WorkspaceMember>>> ListMembersAsync(Principal actor, WorkspaceId workspace, CancellationToken ct);
    ValueTask<NoeResult<WorkspaceMember>> SetRoleAsync(Principal actor, WorkspaceId workspace, UserId member, WorkspaceRole role, CancellationToken ct);
    ValueTask<NoeResult<WorkspaceMember>> RemoveMemberAsync(Principal actor, WorkspaceId workspace, UserId member, CancellationToken ct);

    /// <summary>Owner-issued invites expire within 72 hours.</summary>
    ValueTask<NoeResult<IssuedInvite>> CreateInviteAsync(Principal actor, WorkspaceId workspace, WorkspaceRole role, TimeSpan ttl, CancellationToken ct);

    /// <summary>Consume once and create the user and membership atomically.</summary>
    ValueTask<NoeResult<UserAccount>> AcceptInviteAsync(
        string token, string displayName, string handle, ReadOnlyMemory<char> passphrase, CancellationToken ct);

    ValueTask<NoeResult<DeviceSession>> OpenSessionAsync(
        UserId user, ReadOnlyMemory<char> passphrase, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, CancellationToken ct);
    ValueTask<NoeResult<DeviceSession>> ValidateSessionAsync(SessionId session, string deviceId, Sha256Digest userAgentDigest, CancellationToken ct);
    ValueTask<NoeResult<DeviceSession>> RevokeSessionAsync(Principal actor, SessionId session, CancellationToken ct);
    ValueTask<NoeResult<int>> RevokeDeviceAsync(Principal actor, string deviceId, CancellationToken ct);

    /// <summary>Record successful reauthentication on this session for a ten-minute privileged action window.</summary>
    ValueTask<NoeResult<DeviceSession>> StepUpAsync(Principal actor, ReadOnlyMemory<char> passphrase, CancellationToken ct);

    /// <summary>Exchange a locally issued desktop code once within 60 seconds.</summary>
    ValueTask<NoeResult<DeviceSession>> ExchangeBootstrapCodeAsync(BootstrapCodeExchange exchange, CancellationToken ct);
}
