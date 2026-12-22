using Noe.Abstractions.Agents;
using Noe.Abstractions.Policy;
using Noe.Primitives;

namespace Noe.Host.Cli.Domain;

public sealed class DefaultProjectCliBackend(IProjectBotService? projectBots = null) : DomainCliBackend, IProjectCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<ProjectSummary>>> ListAsync(string? workspace, CancellationToken ct)
    {
        if (projectBots is null && Local is not null)
            return await Local.Run(store => store.Projects(workspace, ct));

        if (projectBots is null)
            return DomainCliResult<IReadOnlyList<ProjectSummary>>.NotConfigured(nameof(IProjectBotService));

        if (!WorkspaceId.TryParse(workspace ?? "ws_default", out var wsId))
            return DomainCliResult<IReadOnlyList<ProjectSummary>>.Invalid("project.invalid_workspace", $"Invalid workspace id '{workspace}'.");

        var bots = await projectBots.ListBotsAsync(wsId, ct).ConfigureAwait(false);
        var summaries = bots.Select(static b => new ProjectSummary(
            b.ProjectId.Value,
            b.ProjectId.Value,
            b.RepositoryId,
            b.RepositoryId,
            b.WorkspaceId.Value,
            b.DefaultBranch,
            b.AccentToken,
            Archived: false,
            b.CreatedAtUtc)).ToArray();

        return DomainCliResult<IReadOnlyList<ProjectSummary>>.Ok(summaries);
    }

    public async ValueTask<DomainCliResult<ProjectSummary>> AddAsync(ProjectAddRequest request, CancellationToken ct)
    {
        if (projectBots is null && Local is not null)
            return await Local.Run(store => store.CreateProject(request, ct));

        if (projectBots is null)
            return DomainCliResult<ProjectSummary>.NotConfigured(nameof(IProjectBotService));

        if (!ProjectId.TryParse(request.Slug, out var projectId))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_slug", $"Invalid project slug '{request.Slug}'.");

        if (!WorkspaceId.TryParse(request.Workspace ?? "ws_default", out var workspaceId))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_workspace", "Invalid workspace id.");
        var accent = string.IsNullOrWhiteSpace(request.Accent) ? "default" : request.Accent.Trim();
        var result = await projectBots.EnsureBotAsync(projectId, workspaceId, request.Repo, "main", accent, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<ProjectSummary>(result.Error);

        var b = result.Value;
        return DomainCliResult<ProjectSummary>.Ok(new ProjectSummary(
            b.ProjectId.Value,
            request.Slug,
            string.IsNullOrWhiteSpace(request.Name) ? request.Slug : request.Name.Trim(),
            b.RepositoryId,
            b.WorkspaceId.Value,
            b.DefaultBranch,
            b.AccentToken,
            Archived: false,
            b.CreatedAtUtc));
    }

    public async ValueTask<DomainCliResult<ProjectSummary>> ShowAsync(string slug, CancellationToken ct)
    {
        if (projectBots is null && Local is not null)
            return await Local.Run(store => store.ShowProject(slug, ct));

        if (projectBots is null)
            return DomainCliResult<ProjectSummary>.NotConfigured(nameof(IProjectBotService));

        if (!ProjectId.TryParse(slug, out var projectId))
            return DomainCliResult<ProjectSummary>.Invalid("project.invalid_slug", $"Invalid project slug '{slug}'.");

        var bot = await projectBots.GetBotAsync(projectId, ct).ConfigureAwait(false);
        if (bot is null)
            return DomainCliResult<ProjectSummary>.Fail("project.not_found", $"Project '{slug}' was not found.");

        return DomainCliResult<ProjectSummary>.Ok(new ProjectSummary(
            bot.ProjectId.Value,
            slug,
            bot.RepositoryId,
            bot.RepositoryId,
            bot.WorkspaceId.Value,
            bot.DefaultBranch,
            bot.AccentToken,
            Archived: false,
            bot.CreatedAtUtc));
    }

    public ValueTask<DomainCliResult<ProjectArchiveResult>> ArchiveAsync(string slug, CancellationToken ct)
    {
        if (projectBots is null)
            return ValueTask.FromResult(DomainCliResult<ProjectArchiveResult>.NotConfigured(nameof(IProjectBotService)));

        return ValueTask.FromResult(DomainCliResult<ProjectArchiveResult>.NotConfigured("ProjectLifecycleArchive"));
    }
}

public sealed class DefaultWorkspaceCliBackend(IIdentitySessionService? identity = null) : DomainCliBackend, IWorkspaceCliBackend
{
    public ValueTask<DomainCliResult<IReadOnlyList<WorkspaceView>>> ListAsync(CancellationToken ct)
    {
        if (identity is null && Local is not null)
            return Local.Run(store => store.Workspaces(ct));

        if (identity is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<WorkspaceView>>.NotConfigured(nameof(IIdentitySessionService)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<WorkspaceView>>.NotConfigured("IIdentitySessionService.ListWorkspaces"));
    }

    public async ValueTask<DomainCliResult<WorkspaceView>> CreateAsync(string name, CancellationToken ct)
    {
        if (identity is null && Local is not null)
            return await Local.Run(store => store.CreateWorkspace(name, ct));

        if (identity is null)
            return DomainCliResult<WorkspaceView>.NotConfigured(nameof(IIdentitySessionService));

        var result = await identity.CreateWorkspaceAsync(CliPrincipal.LocalOperator, name, "default", ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<WorkspaceView>(result.Error);

        var w = result.Value;
        return DomainCliResult<WorkspaceView>.Ok(new WorkspaceView(
            w.WorkspaceId.Value,
            w.Name,
            w.OwnerUserId.Value,
            w.DefaultAccent,
            w.CreatedAt));
    }

    public async ValueTask<DomainCliResult<IReadOnlyList<WorkspaceMemberView>>> ListMembersAsync(string? workspace, CancellationToken ct)
    {
        if (identity is null)
            return DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.NotConfigured(nameof(IIdentitySessionService));

        if (!WorkspaceId.TryParse(workspace ?? "ws_default", out var wsId))
            return DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.Invalid("workspace.invalid_id", $"Invalid workspace id '{workspace}'.");

        var result = await identity.ListMembersAsync(CliPrincipal.LocalOperator, wsId, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<IReadOnlyList<WorkspaceMemberView>>(result.Error);

        var views = result.Value.Select(static m => new WorkspaceMemberView(
            m.WorkspaceId.Value,
            m.UserId.Value,
            m.Role.ToString().ToLowerInvariant(),
            m.InvitedBy?.Value,
            m.JoinedAt,
            m.RemovedAt)).ToArray();

        return DomainCliResult<IReadOnlyList<WorkspaceMemberView>>.Ok(views);
    }

    public async ValueTask<DomainCliResult<WorkspaceInviteResult>> InviteAsync(string role, int ttlHours, CancellationToken ct)
    {
        if (identity is null)
            return DomainCliResult<WorkspaceInviteResult>.NotConfigured(nameof(IIdentitySessionService));

        if (!TryParseWorkspaceRole(role, out var parsedRole))
            return DomainCliResult<WorkspaceInviteResult>.Invalid("workspace.invalid_role", $"Invalid role '{role}'.");

        var wsId = new WorkspaceId("ws_default");
        var result = await identity.CreateInviteAsync(CliPrincipal.LocalOperator, wsId, parsedRole, TimeSpan.FromHours(ttlHours), ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<WorkspaceInviteResult>(result.Error);

        var requiresStepUp = parsedRole == WorkspaceRole.Owner;
        var notice = requiresStepUp
            ? "Owner invites require owner step-up reauthentication before acceptance."
            : $"Invite expires in {ttlHours}h. Share the token once over a secure channel.";

        return DomainCliResult<WorkspaceInviteResult>.Ok(new WorkspaceInviteResult(
            result.Value.Invite.InviteId,
            result.Value.Invite.WorkspaceId.Value,
            parsedRole.ToString().ToLowerInvariant(),
            ttlHours,
            result.Value.Invite.ExpiresAt,
            result.Value.Token,
            requiresStepUp,
            notice));
    }

    public async ValueTask<DomainCliResult<WorkspaceMemberRevokeResult>> RevokeMemberAsync(string userId, CancellationToken ct)
    {
        if (identity is null)
            return DomainCliResult<WorkspaceMemberRevokeResult>.NotConfigured(nameof(IIdentitySessionService));

        if (!UserId.TryParse(userId, out var parsedUser))
            return DomainCliResult<WorkspaceMemberRevokeResult>.Invalid("workspace.invalid_user", $"Invalid user id '{userId}'.");

        var result = await identity.RemoveMemberAsync(CliPrincipal.LocalOperator, new WorkspaceId("ws_default"), parsedUser, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<WorkspaceMemberRevokeResult>(result.Error);

        return DomainCliResult<WorkspaceMemberRevokeResult>.Ok(new WorkspaceMemberRevokeResult(
            userId,
            Revoked: true,
            $"Removed member '{userId}' from workspace."));
    }

    private static bool TryParseWorkspaceRole(string? raw, out WorkspaceRole role)
    {
        switch (raw?.Trim().ToLowerInvariant())
        {
            case "owner":
                role = WorkspaceRole.Owner;
                return true;
            case "collaborator":
                role = WorkspaceRole.Collaborator;
                return true;
            case "viewer":
                role = WorkspaceRole.Viewer;
                return true;
            default:
                role = default;
                return false;
        }
    }
}
