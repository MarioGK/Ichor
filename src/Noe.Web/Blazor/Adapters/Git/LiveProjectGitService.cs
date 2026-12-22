using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Blazor.State;
using Noe.Web.Features.Projects;
using Noe.Web.Projections.Live;

namespace Noe.Web.Blazor.Adapters;

/// <summary>
/// Git panel backend over a project's repositories. It checks what the viewer may do and writes the audit log. Git itself
/// runs on the server that has the files, see <see cref="ProjectWork"/>.
/// </summary>
public sealed class LiveProjectGitService(SqliteLiveWorkspaceStore store, LiveProjectRepoStore repos, IProjectServer server) : INoeProjectGitService
{
    public async Task<IReadOnlyList<NoeGitRepository>> ListRepositoriesAsync(ViewerContext viewer, ProjectId projectId,
        CancellationToken ct = default)
    {
        if (!NoeGitPolicy.CanRead(viewer) || !server.HasFiles(viewer.WorkspaceId, projectId)) return [];
        var here = await server.CallAsync<List<ProjectRepository>>(viewer.WorkspaceId, projectId, new(ProjectOperation.Repositories), ct) ?? [];
        return [.. here.Select(r => new NoeGitRepository(r.Alias, r.DefaultBranch, r.IsPrimary, Available: true)),
            .. repos.Find(viewer.WorkspaceId, projectId).Where(r => here.All(h => h.Alias != r.Alias))
                .Select(r => new NoeGitRepository(r.Alias, r.DefaultBranch, r.IsPrimary, Available: false))];
    }

    public Task<NoeGitStatus?> GetStatusAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target,
        CancellationToken ct = default) =>
        ReadAsync<NoeGitStatus>(viewer, projectId, new(ProjectOperation.Status) { Target = target }, ct);

    public Task<NoeGitFileDiff?> GetFileDiffAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target, string path,
        CancellationToken ct = default) =>
        ReadAsync<NoeGitFileDiff>(viewer, projectId, new(ProjectOperation.FileDiff, path) { Target = target }, ct);

    public async Task<IReadOnlyList<NoeGitBranch>> ListBranchesAsync(ViewerContext viewer, ProjectId projectId, NoeGitTarget target,
        CancellationToken ct = default) =>
        await ReadAsync<NoeGitBranch[]>(viewer, projectId, new(ProjectOperation.Branches) { Target = target }, ct) ?? [];

    public async Task<IReadOnlyList<NoeGitWorktree>> ListWorktreesAsync(ViewerContext viewer, ProjectId projectId, string repo,
        CancellationToken ct = default) =>
        await ReadAsync<NoeGitWorktree[]>(viewer, projectId, new(ProjectOperation.Worktrees, repo), ct) ?? [];

    private Task<T?> ReadAsync<T>(ViewerContext viewer, ProjectId project, ProjectCall call, CancellationToken ct) where T : class =>
        NoeGitPolicy.CanRead(viewer) && server.HasFiles(viewer.WorkspaceId, project)
            ? server.CallAsync<T>(viewer.WorkspaceId, project, call, ct) : Task.FromResult<T?>(null);

    public async Task<NoeGitActionResult> RunAsync(ViewerContext viewer, ProjectId projectId, NoeGitActionRequest request,
        CancellationToken ct = default)
    {
        if (!NoeGitPolicy.CanRun(viewer, request.Action))
            return NoeGitActionResult.Fail("forbidden", request.Action is NoeGitAction.Push or NoeGitAction.CreateWorktree
                ? "Only workspace owners can do this."
                : "Your role can't change this repository.");
        if (!server.HasFiles(viewer.WorkspaceId, projectId))
            return NoeGitActionResult.Fail("repo_unavailable", "Repository or worktree is not available.");
        NoeGitActionResult result;
        try
        {
            result = await server.CallAsync<NoeGitActionResult>(viewer.WorkspaceId, projectId, new(ProjectOperation.Git) { Action = request }, ct)
                ?? NoeGitActionResult.Fail("repo_unavailable", "Repository or worktree is not available.");
        }
        catch (ProjectUnavailableException ex) { result = NoeGitActionResult.Fail("server_unavailable", ex.Message); }

        var target = $"{projectId.Value}/{request.Target.Repo}{(request.Target.Worktree is { } worktree ? "#" + worktree : "")}";
        store.Write(db =>
        {
            db.Audit(viewer, $"git.{request.Action.ToString().ToLowerInvariant()}", target, store.Now, result.Ok ? "ok" : result.Code);
            return 0;
        });
        return result;
    }
}
