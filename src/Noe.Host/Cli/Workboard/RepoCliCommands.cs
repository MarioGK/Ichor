using Noe.Contracts.Ui;
using Noe.Host.Cli.Core;
using Noe.Web.Projections.Live;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli;

public static partial class TeamsAndWorkboardCommands
{
    // -----------------------------------------------------------------------
    // 2b. repo: list | attach | remove (Multi-Repo Projects)
    // -----------------------------------------------------------------------

    public static Command BuildRepoCommand(NoeCliContext? context = null, CancellationToken ct = default)
    {
        var group = Group("repo", "Manage attached repositories for a multi-repo Noe project.");
        group.Add(BuildRepoListSubcommand(context, ct));
        group.Add(BuildRepoAttachSubcommand(context, ct));
        group.Add(BuildRepoRemoveSubcommand(context, ct));
        return group;
    }

    private static Command BuildRepoListSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("list", "List repositories attached to a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("team|workspace=", "Team id or name (disambiguates duplicate project slugs).", v => teamFilter = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(projectSlug))
                    return WriteError(stderr, "repo.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, EmptyServices);
                var snapshot = await workboard.GetWorkboardAsync(project.Viewer, project.ProjectId, ct).ConfigureAwait(false);
                if (snapshot is null)
                    return WriteError(stderr, "project.not_found", $"Project '{projectSlug.Trim()}' not found.", NoeCliExitCodes.Error, json);

                IReadOnlyList<ProjectRepoCliOutput> items = snapshot.Repositories.Select(ToProjectRepoCliOutput).ToArray();
                if (json)
                    return WriteJson(stdout, items, TeamsAndWorkboardCliJsonContext.Default.IReadOnlyListProjectRepoCliOutput);

                if (items.Count == 0)
                {
                    stdout.WriteLine($"No repositories attached to project '{project.Slug}'.");
                    return NoeCliExitCodes.Success;
                }

                foreach (var repo in items)
                {
                    var primaryTag = repo.IsPrimary ? " [primary]" : string.Empty;
                    stdout.WriteLine($"{repo.Alias}{primaryTag}\t{repo.RemoteUrl ?? repo.LocalPath}\tbranch={repo.DefaultBranch}\tid={repo.RepoId}");
                }

                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildRepoAttachSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? alias = null;
        string? localPath = null;
        string? remoteUrl = null;
        string? branch = null;
        var primary = false;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("attach", "Attach a repository to a multi-repo project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<alias>", "Short repo alias (lowercase alphanumeric, '.', '_', '-').", v => alias = v);
        cmd.Add("<source>", "Git address that servers clone, or a folder on this host that is imported once.", v => localPath = v);
        cmd.Add("remote=", "Optional remote Git URL.", v => remoteUrl = v);
        cmd.Add("branch=", "Default branch (default: main).", v => branch = v);
        cmd.Add("primary", "Mark this repository as the project's primary repo.", v => primary = v is not null);
        cmd.Add("team|workspace=", "Team id or name (disambiguates duplicate project slugs).", v => teamFilter = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(projectSlug))
                    return WriteError(stderr, "repo.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(alias))
                    return WriteError(stderr, "repo.alias_required", "Argument <alias> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(localPath))
                    return WriteError(stderr, "repo.path_required", "Argument <source> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, EmptyServices);

                var attached = await workboard.AttachRepositoryAsync(
                    project.Viewer,
                    project.ProjectId,
                    new AttachProjectRepoRequest(
                        alias.Trim(),
                        localPath.Trim(),
                        string.IsNullOrWhiteSpace(remoteUrl) ? null : remoteUrl.Trim(),
                        string.IsNullOrWhiteSpace(branch) ? "main" : branch.Trim(),
                        primary),
                    ct).ConfigureAwait(false);

                var dto = ToProjectRepoCliOutput(attached);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.ProjectRepoCliOutput);

                stdout.WriteLine($"Attached repo '{dto.Alias}' ({dto.RepoId}) -> {dto.RemoteUrl ?? dto.LocalPath} [branch={dto.DefaultBranch}]");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                alias = null;
                localPath = null;
                remoteUrl = null;
                branch = null;
                primary = false;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static Command BuildRepoRemoveSubcommand(NoeCliContext? explicitContext, CancellationToken ct)
    {
        string? projectSlug = null;
        string? repoId = null;
        string? teamFilter = null;
        string? dataDir = null;
        var json = false;
        var cmd = Leaf("remove", "Detach a repository from a project.");
        cmd.Add("<project-slug>", "Project slug.", v => projectSlug = v);
        cmd.Add("<repo-id>", "Repository id.", v => repoId = v);
        cmd.Add("team|workspace=", "Team id or name (disambiguates duplicate project slugs).", v => teamFilter = v);
        cmd.Add("data-dir=", "Node data {DIR}.", v => dataDir = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var effectiveContext = explicitContext ?? NoeCliContext.CreateDefault();
            var stdout = ResolveOut(explicitContext, runCtx);
            var stderr = ResolveError(explicitContext, runCtx);
            try
            {
                if (string.IsNullOrWhiteSpace(projectSlug))
                    return WriteError(stderr, "repo.project_required", "Argument <project-slug> is required.", NoeCliExitCodes.UsageOrValidation, json);
                if (string.IsNullOrWhiteSpace(repoId))
                    return WriteError(stderr, "repo.id_required", "Argument <repo-id> is required.", NoeCliExitCodes.UsageOrValidation, json);

                var paths = ResolvePaths(effectiveContext, dataDir);
                var resolved = await ResolveProjectAsync(paths, projectSlug.Trim(), teamFilter, ct).ConfigureAwait(false);
                if (!resolved.IsSuccess)
                    return WriteError(stderr, resolved.ErrorCode!, resolved.ErrorMessage!, resolved.ExitCode, json);

                var project = resolved.Value!;
                var store = new SqliteLiveWorkspaceStore(paths.MainDatabase, effectiveContext.TimeProvider);
                var repos = new LiveProjectRepoStore(store);
                var workboard = new WorkboardOrchestrationService(new LiveWorkboardStore(store, repos), repos, EmptyServices);

                var removed = await workboard.RemoveRepositoryAsync(project.Viewer, project.ProjectId, repoId.Trim(), ct).ConfigureAwait(false);
                if (!removed)
                    return WriteError(stderr, "repo.not_found", $"Repository '{repoId.Trim()}' not found for project '{project.Slug}'.", NoeCliExitCodes.Error, json);

                var dto = new ProjectRepoRemoveCliOutput(project.Slug, repoId.Trim(), true);
                if (json)
                    return WriteJson(stdout, dto, TeamsAndWorkboardCliJsonContext.Default.ProjectRepoRemoveCliOutput);

                stdout.WriteLine($"Removed repository '{dto.RepoId}' from project '{dto.ProjectSlug}'.");
                return NoeCliExitCodes.Success;
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                return HandleException(stderr, ex, json);
            }
            finally
            {
                projectSlug = null;
                repoId = null;
                teamFilter = null;
                dataDir = null;
                json = false;
            }
        });
        return cmd;
    }

    private static ProjectRepoCliOutput ToProjectRepoCliOutput(ProjectRepoSummary repo) =>
        new(
            repo.RepoId,
            repo.ProjectId.Value,
            repo.Alias,
            repo.LocalPath,
            repo.RemoteUrl,
            repo.DefaultBranch,
            repo.IsPrimary,
            repo.CreatedAt);
}
