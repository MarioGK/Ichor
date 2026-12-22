using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

public sealed partial class IdentitySessionService
{
    // ------------------------------------------------------------------------------------------------------------
    // Workspaces and memberships
    // ------------------------------------------------------------------------------------------------------------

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

    /// <summary>Whether <paramref name="user"/> is an enabled, active member of <paramref name="workspace"/> holding exactly <paramref name="role"/>.</summary>
    public async ValueTask<bool> IsActiveMemberAsync(UserId user, WorkspaceId workspace, WorkspaceRole role, CancellationToken ct) =>
        await _store.ExecuteAsync(tx =>
            tx.FindUser(user) is { Account.DisabledAt: null }
            && tx.FindWorkspace(workspace) is not null
            && ActiveMember(tx, workspace, user) is { } member
            && member.Role == role, ct);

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
}
