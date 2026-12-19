using System.Globalization;
using Noe.Identity.Shares;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Domain;

public static partial class DomainCliCommandGroup
{
    // -----------------------------------------------------------------------
    // 1. project
    // -----------------------------------------------------------------------
    private static Command CreateProjectCommand(DomainCliContext context)
    {
        var group = Group("project", "Manage Noe projects and repository onboarding.");
        group.Add(CreateProjectListCommand(context));
        group.Add(CreateProjectAddCommand(context, "add"));
        group.Add(CreateProjectAddCommand(context, "create"));
        group.Add(CreateProjectShowCommand(context));
        group.Add(CreateProjectArchiveCommand(context));
        return group;
    }

    private static Command CreateProjectListCommand(DomainCliContext context)
    {
        string? workspace = null;
        var json = false;
        var cmd = Leaf("list", "List registered projects.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("workspace=", "Filter by workspace id.", v => workspace = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Projects.ListAsync(workspace, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListProjectSummary);

            var output = context.ResolveOut(runCtx);
            if (result.Value.Count == 0)
            {
                output.WriteLine("No projects registered.");
                return DomainCliExitCodes.Success;
            }

            foreach (var p in result.Value)
            {
                var status = p.Archived ? " [archived]" : string.Empty;
                output.WriteLine($"{p.Slug}\t{p.Name}\t{p.Repository}\tbranch={p.DefaultBranch}{status}");
            }

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateProjectAddCommand(DomainCliContext context, string verb)
    {
        string? repo = null;
        string? slug = null;
        string? name = null;
        string? accent = null;
        var json = false;
        string? workspace = null;
        var cmd = Leaf(verb, "Register a repository as a Noe project.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("repo=", "Repository URL or local path (required).", v => repo = v);
        cmd.Add("slug=", "Unique project slug (required).", v => slug = v);
        cmd.Add("name=", "Optional display name.", v => name = v);
        cmd.Add("workspace=", "Workspace id or name (defaults to the first workspace).", v => workspace = v);
        cmd.Add("accent=", "Optional UI accent token.", v => accent = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(repo))
                return WriteError(context, runCtx, "project.repo_required", "Option --repo is required.", DomainCliExitCodes.InvalidArguments, json);
            if (string.IsNullOrWhiteSpace(slug))
                return WriteError(context, runCtx, "project.slug_required", "Option --slug is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Projects.AddAsync(
                new ProjectAddRequest(repo.Trim(), slug.Trim(), name?.Trim(), accent?.Trim(), workspace?.Trim()), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ProjectSummary);

            var p = result.Value;
            context.ResolveOut(runCtx).WriteLine($"Added project '{p.Slug}' ({p.ProjectId}) -> {p.Repository}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateProjectShowCommand(DomainCliContext context)
    {
        string? slug = null;
        var json = false;
        var cmd = Leaf("show", "Show details for a project.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("<slug>", "Project slug.", v => slug = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(slug))
                return WriteError(context, runCtx, "project.slug_required", "Argument <slug> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Projects.ShowAsync(slug.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ProjectSummary);

            var p = result.Value;
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"slug: {p.Slug}");
            output.WriteLine($"id: {p.ProjectId}");
            output.WriteLine($"name: {p.Name}");
            output.WriteLine($"repo: {p.Repository}");
            output.WriteLine($"workspace: {p.WorkspaceId}");
            output.WriteLine($"branch: {p.DefaultBranch}");
            output.WriteLine($"accent: {p.Accent}");
            output.WriteLine($"archived: {p.Archived}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateProjectArchiveCommand(DomainCliContext context)
    {
        string? slug = null;
        var json = false;
        var cmd = Leaf("archive", "Archive a project.");
        cmd.Add("<slug>", "Project slug.", v => slug = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(slug))
                return WriteError(context, runCtx, "project.slug_required", "Argument <slug> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Projects.ArchiveAsync(slug.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ProjectArchiveResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 9. workspace
    // -----------------------------------------------------------------------
    private static Command CreateWorkspaceCommand(DomainCliContext context)
    {
        var group = Group("workspace", "Manage workspaces, members, and invitations.");
        group.Add(CreateWorkspaceListCommand(context));
        group.Add(CreateWorkspaceCreateCommand(context));
        group.Add(CreateWorkspaceMembersCommand(context));
        group.Add(CreateWorkspaceInviteCommand(context));
        group.Add(CreateWorkspaceRevokeMemberCommand(context));
        return group;
    }

    private static Command CreateWorkspaceListCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("list", "List accessible workspaces.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Workspaces.ListAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListWorkspaceView);

            var output = context.ResolveOut(runCtx);
            foreach (var w in result.Value)
                output.WriteLine($"{w.WorkspaceId}\t{w.Name}\towner={w.OwnerUserId}\taccent={w.DefaultAccent}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateWorkspaceCreateCommand(DomainCliContext context)
    {
        string? name = null;
        var json = false;
        var cmd = Leaf("create", "Create a new workspace.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("name=", "Workspace name (required).", v => name = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(name))
                return WriteError(context, runCtx, "workspace.name_required", "Option --name is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Workspaces.CreateAsync(name.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.WorkspaceView);

            context.ResolveOut(runCtx).WriteLine($"Created workspace '{result.Value.Name}' ({result.Value.WorkspaceId}).");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateWorkspaceMembersCommand(DomainCliContext context)
    {
        string? workspace = null;
        var json = false;
        var cmd = Leaf("members", "List members of a workspace.");
        cmd.Add("workspace=", "Workspace id.", v => workspace = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Workspaces.ListMembersAsync(workspace?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListWorkspaceMemberView);

            var output = context.ResolveOut(runCtx);
            foreach (var m in result.Value)
                output.WriteLine($"{m.UserId}\trole={m.Role}\tjoined={m.JoinedAtUtc:O}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateWorkspaceInviteCommand(DomainCliContext context)
    {
        string? role = null;
        var ttlHours = 72;
        string? ttlRaw = null;
        var json = false;
        var cmd = Leaf("invite", "Create a time-limited workspace invitation.");
        cmd.Add("role=", "Member role: collaborator|viewer|owner (required).", v => role = v);
        cmd.Add("ttl-hours=", "Invite lifetime in hours (default 72, max 72).", v => ttlRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(role))
                return WriteError(context, runCtx, "workspace.role_required", "Option --role is required (collaborator|viewer|owner).", DomainCliExitCodes.InvalidArguments, json);

            var normalizedRole = role.Trim().ToLowerInvariant();
            if (normalizedRole is not ("collaborator" or "viewer" or "owner"))
                return WriteError(context, runCtx, "workspace.invalid_role", $"Invalid role '{role}'. Expected collaborator, viewer, or owner.", DomainCliExitCodes.InvalidArguments, json);

            if (ttlRaw is not null && !int.TryParse(ttlRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out ttlHours))
                return WriteError(context, runCtx, "workspace.invalid_ttl", $"Invalid --ttl-hours value '{ttlRaw}'.", DomainCliExitCodes.InvalidArguments, json);

            if (ttlHours is < 1 or > 72)
                return WriteError(context, runCtx, "workspace.invalid_ttl", "--ttl-hours must be between 1 and 72.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Workspaces.InviteAsync(normalizedRole, ttlHours, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.WorkspaceInviteResult);

            var invite = result.Value;
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"invite: {invite.InviteId} role={invite.Role} expires={invite.ExpiresAtUtc:O}");
            output.WriteLine($"token: {invite.Token}");
            if (invite.RequiresStepUp)
                output.WriteLine("warning: role=owner requires owner step-up reauthentication.");
            output.WriteLine(invite.Notice);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateWorkspaceRevokeMemberCommand(DomainCliContext context)
    {
        string? userId = null;
        var json = false;
        var cmd = Leaf("revoke-member", "Revoke a member's access to the workspace.");
        cmd.Add("<userId>", "User id to revoke.", v => userId = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(userId))
                return WriteError(context, runCtx, "workspace.user_required", "Argument <userId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Workspaces.RevokeMemberAsync(userId.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.WorkspaceMemberRevokeResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 10. share
    // -----------------------------------------------------------------------
    private static Command CreateShareCommand(DomainCliContext context)
    {
        var group = Group("share", "Manage frozen read-only share snapshot links (/s/{token}).");
        group.Add(CreateShareListCommand(context));
        group.Add(CreateShareCreateCommand(context));
        group.Add(CreateShareRevokeCommand(context));
        return group;
    }

    private static Command CreateShareListCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("list", "List active and revoked share snapshots.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Shares.ListAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListShareSnapshotView);

            var output = context.ResolveOut(runCtx);
            foreach (var s in result.Value)
                output.WriteLine($"{s.ShareId}\tkind={s.Kind}\tsource={s.SourceRef}\tviews={s.ViewCount}\texpires={s.ExpiresAtUtc:O}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateShareCreateCommand(DomainCliContext context)
    {
        string? threadId = null;
        var expiresDays = ShareSnapshotOptions.DefaultExpiryDaysValue;
        string? expiresRaw = null;
        var json = false;
        var cmd = Leaf("create", "Freeze a read-only share link for a thread (token printed once).");
        cmd.Add("thread=", "Thread id to snapshot (required).", v => threadId = v);
        cmd.Add("expires-days=", $"Link lifetime in days (default {ShareSnapshotOptions.DefaultExpiryDaysValue}, max {ShareSnapshotOptions.DefaultMaxExpiryDaysValue}).", v => expiresRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(threadId))
                return WriteError(context, runCtx, "share.thread_required", "Option --thread is required.", DomainCliExitCodes.InvalidArguments, json);

            if (expiresRaw is not null && !int.TryParse(expiresRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out expiresDays))
                return WriteError(context, runCtx, "share.invalid_expiry", $"Invalid --expires-days value '{expiresRaw}'.", DomainCliExitCodes.InvalidArguments, json);

            if (expiresDays < 1 || expiresDays > ShareSnapshotOptions.DefaultMaxExpiryDaysValue)
            {
                return WriteError(
                    context,
                    runCtx,
                    "share.expiry_out_of_range",
                    $"--expires-days must be between 1 and {ShareSnapshotOptions.DefaultMaxExpiryDaysValue}.",
                    DomainCliExitCodes.InvalidArguments,
                    json);
            }

            var result = await context.Backends.Shares.CreateAsync(threadId.Trim(), expiresDays, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ShareCreateResult);

            var share = result.Value;
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"shareId: {share.ShareId}");
            output.WriteLine($"url: {share.SharePath}");
            output.WriteLine($"expires: {share.ExpiresAtUtc:O} ({share.ExpiresDays}d)");
            output.WriteLine($"cache-control: {share.CacheControlHeader}");
            output.WriteLine($"warning: Read-only snapshot link shown once. {share.Notice}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateShareRevokeCommand(DomainCliContext context)
    {
        string? shareId = null;
        var json = false;
        var cmd = Leaf("revoke", "Revoke a share snapshot link.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("<shareId>", "Share snapshot id.", v => shareId = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(shareId))
                return WriteError(context, runCtx, "share.id_required", "Argument <shareId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Shares.RevokeAsync(shareId.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.ShareRevokeResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }
}
