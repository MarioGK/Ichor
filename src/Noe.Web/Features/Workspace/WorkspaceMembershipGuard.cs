using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;

namespace Noe.Web.Projections.Live;

/// <summary>Shared active-user and workspace-membership checks against <see cref="IIdentityStore"/>.</summary>
internal static class WorkspaceMembershipGuard
{
    internal static bool IsActiveUser(IIdentityTransaction tx, UserId userId) =>
        tx.FindUser(userId)?.Account is { DisabledAt: null };

    internal static ValueTask<bool> IsActiveOwnerAsync(IIdentityStore? identity, ViewerContext viewer, CancellationToken ct)
    {
        if (identity is null || viewer.Role != WorkspaceRole.Owner)
            return ValueTask.FromResult(false);
        return identity.ExecuteAsync(tx =>
            tx.FindMember(viewer.WorkspaceId, viewer.UserId) is { RemovedAt: null, Role: WorkspaceRole.Owner } &&
            IsActiveUser(tx, viewer.UserId), ct);
    }

    internal static ValueTask<bool> IsActiveMemberWithRoleAsync(IIdentityStore identity, ViewerContext viewer, CancellationToken ct) =>
        identity.ExecuteAsync(tx =>
            tx.FindMember(viewer.WorkspaceId, viewer.UserId) is { RemovedAt: null } member &&
            IsActiveUser(tx, viewer.UserId) &&
            member.Role == viewer.Role, ct);

    internal static ValueTask<ViewerContext?> ResolveEditorAsync(
        IIdentityStore? identity, WorkspaceId workspaceId, UserId userId, CancellationToken ct)
    {
        if (identity is null)
            return ValueTask.FromResult<ViewerContext?>(null);
        return identity.ExecuteAsync<ViewerContext?>(tx =>
        {
            if (tx.FindUser(userId) is not { Account: { DisabledAt: null } user } ||
                tx.FindMember(workspaceId, userId) is not { RemovedAt: null, Role: WorkspaceRole.Owner or WorkspaceRole.Collaborator } member)
                return null;
            return new ViewerContext(userId, user.DisplayName, user.Handle, workspaceId, member.Role);
        }, ct);
    }

    internal static ValueTask<WorkspaceDescriptor> RequireWorkspaceAccessAsync(
        IIdentityStore identity, ViewerContext viewer, bool requireOwner, CancellationToken ct) =>
        identity.ExecuteAsync(tx =>
        {
            if (!IsActiveUser(tx, viewer.UserId))
                throw new UnauthorizedAccessException();
            if (tx.FindMember(viewer.WorkspaceId, viewer.UserId) is not { RemovedAt: null } member ||
                requireOwner && (member.Role != WorkspaceRole.Owner || viewer.Role != WorkspaceRole.Owner))
                throw new UnauthorizedAccessException();
            return tx.FindWorkspace(viewer.WorkspaceId) ?? throw new UnauthorizedAccessException();
        }, ct);
}
