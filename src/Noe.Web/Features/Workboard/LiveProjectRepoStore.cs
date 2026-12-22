using System.Text.RegularExpressions;
using Noe.Contracts.Ui;
using Noe.Primitives;
using static Noe.Web.Projections.Live.LiveWorkspaceMutator;
using static Noe.Web.Projections.Live.SqliteLiveWorkspaceStore;

namespace Noe.Web.Projections.Live;

public sealed partial class LiveProjectRepoStore
{
    private readonly SqliteLiveWorkspaceStore _store;

    [GeneratedRegex(@"\A[a-z0-9][a-z0-9._-]{0,63}\z")]
    private static partial Regex AliasPattern();

    [GeneratedRegex(@"\A(?:(?:https?|ssh|git|file)://\S+|[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:\S+)\z")]
    private static partial Regex AddressPattern();

    [GeneratedRegex(@"\A[a-z]+://[^/@]*:[^/@]*@")]
    private static partial Regex PasswordPattern();

    /// <summary>A Git address that a server can clone, not a folder.</summary>
    public static bool IsAddress(string source) => AddressPattern().IsMatch(source);

    /// <summary>A name for the repository at an address or in a folder.</summary>
    public static string AliasOf(string source)
    {
        var name = source.TrimEnd('/', '\\');
        name = name[(name.LastIndexOfAny(['/', '\\', ':']) + 1)..].ToLowerInvariant();
        if (name.EndsWith(".git", StringComparison.Ordinal)) name = name[..^4];
        return new string([.. name.Select(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '-' ? c : '-')]).TrimStart('.', '_', '-');
    }

    public LiveProjectRepoStore(SqliteLiveWorkspaceStore store)
    {
        _store = store;
        store.Write(db => db.Execute("""
            CREATE TABLE IF NOT EXISTS app_project_repos(
              repo_id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, project_id TEXT NOT NULL,
              alias TEXT NOT NULL, local_path TEXT NOT NULL, remote_url TEXT, default_branch TEXT NOT NULL,
              is_primary INTEGER NOT NULL CHECK(is_primary IN (0,1)), created_at_utc INTEGER NOT NULL,
              UNIQUE(workspace_id,project_id,alias),
              FOREIGN KEY(workspace_id,project_id) REFERENCES app_projects(workspace_id,project_id)
            ) STRICT;
            CREATE UNIQUE INDEX IF NOT EXISTS app_primary_repo ON app_project_repos(workspace_id,project_id)
              WHERE is_primary=1;
            """));
    }

    // Called inside the same BEGIN IMMEDIATE as reads and mutations, including for newly created projects.
    internal List<ProjectRepoSummary> List(Unit db, WorkspaceId workspace, ProjectId project)
    {
        var ws = workspace.Value;
        var pid = project.Value;
        db.Execute("""
            INSERT INTO app_project_repos(repo_id,workspace_id,project_id,alias,local_path,default_branch,is_primary,created_at_utc)
            SELECT 'repo-' || lower(hex(randomblob(16))),workspace_id,project_id,'primary',repo_path,'main',1,created_at_ms
            FROM app_projects WHERE workspace_id=$0 AND project_id=$1 AND trim(repo_path)<>''
              AND NOT EXISTS(SELECT 1 FROM app_project_repos WHERE workspace_id=$0 AND project_id=$1)
            """, ws, pid);
        return Select(db, workspace, project);
    }

    /// <summary>Lists repositories without reserving the writer slot, except once for a legacy project that has no rows yet.</summary>
    public List<ProjectRepoSummary> Find(WorkspaceId workspace, ProjectId project)
    {
        var (rows, legacy) = _store.Read(db =>
        {
            var found = Select(db, workspace, project);
            return (found, found.Count == 0 && db.Text("""
                SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1 AND trim(repo_path)<>''
                """, workspace.Value, project.Value) is not null);
        });
        return legacy ? _store.Write(db => List(db, workspace, project)) : rows;
    }

    private static List<ProjectRepoSummary> Select(Unit db, WorkspaceId workspace, ProjectId project) =>
        db.Query("""
            SELECT repo_id,alias,local_path,remote_url,default_branch,is_primary,created_at_utc
            FROM app_project_repos WHERE workspace_id=$0 AND project_id=$1 ORDER BY is_primary DESC,created_at_utc,rowid
            """, r => new ProjectRepoSummary(r.GetString(0), project, r.GetString(1), r.GetString(2), r.Optional(3),
                r.GetString(4), r.GetBoolean(5), r.Date(6)), workspace.Value, project.Value);

    internal ProjectRepoSummary Attach(ViewerContext viewer, ProjectId project, AttachProjectRepoRequest request)
    {
        if (viewer.Role != WorkspaceRole.Owner) throw new LiveCommandException("owner_required_for_local_path", 403);
        if (request.Alias is null || !AliasPattern().IsMatch(request.Alias))
            throw new LiveCommandException("invalid_alias");
        if (request.Alias is "drive" or "files") throw new LiveCommandException("alias_reserved");
        var path = (request.LocalPath ?? "").Trim();
        var remote = string.IsNullOrWhiteSpace(request.RemoteUrl) ? null : Required(request.RemoteUrl, "remote_url", 4096);
        if (remote is null && IsAddress(path)) (path, remote) = ("", path);
        if (remote is not null && !IsAddress(remote)) throw new LiveCommandException("invalid_address");
        if (remote is not null && PasswordPattern().IsMatch(remote)) throw new LiveCommandException("address_with_password");
        if (path.Length > 0 || remote is null) path = Required(path, "local_path", 4096);
        if (path.Contains("..", StringComparison.Ordinal)) throw new LiveCommandException("invalid_local_path");
        var branch = Required(request.DefaultBranch, "branch", 256);

        return _store.Write(db =>
        {
            var ws = viewer.WorkspaceId.Value;
            var pid = project.Value;
            if (db.Text("SELECT project_id FROM app_projects WHERE workspace_id=$0 AND project_id=$1", ws, pid) is null)
                throw new KeyNotFoundException();
            var repos = List(db, viewer.WorkspaceId, project);
            if (repos.Any(r => r.Alias == request.Alias)) throw new LiveCommandException("alias_taken", 409);
            if (repos.Any(r => path.Length > 0 ? r.LocalPath.TrimEnd('/', '\\') == path.TrimEnd('/', '\\') : r.RemoteUrl == remote))
                throw new LiveCommandException("repository_attached", 409);
            bool primary = request.IsPrimary || repos.Count == 0;
            var now = _store.Now;
            if (primary)
            {
                db.Execute("UPDATE app_project_repos SET is_primary=0 WHERE workspace_id=$0 AND project_id=$1 AND is_primary=1", ws, pid);
                SetPrimaryPath(db, ws, pid, path, now);
            }
            var id = Id("repo");
            db.Execute("""
                INSERT INTO app_project_repos(repo_id,workspace_id,project_id,alias,local_path,remote_url,default_branch,is_primary,created_at_utc)
                VALUES($0,$1,$2,$3,$4,$5,$6,$7,$8)
                """, id, ws, pid, request.Alias, path, remote, branch, primary, now);
            db.Audit(viewer, "repo.attached", id, now);
            return new ProjectRepoSummary(id, project, request.Alias, path, remote, branch, primary, DateTimeOffset.FromUnixTimeMilliseconds(now));
        });
    }

    internal bool Remove(ViewerContext viewer, ProjectId project, string repoId) => _store.Write(db =>
    {
        if (viewer.Role != WorkspaceRole.Owner) throw new LiveCommandException("owner_required_for_local_path", 403);
        var ws = viewer.WorkspaceId.Value;
        var pid = project.Value;
        var repos = List(db, viewer.WorkspaceId, project);
        if (repos.Find(r => r.RepoId == repoId) is not { } repo) return false;
        db.Execute("DELETE FROM app_project_repos WHERE workspace_id=$0 AND project_id=$1 AND repo_id=$2", ws, pid, repoId);
        var now = _store.Now;
        if (repo.IsPrimary)
        {
            var next = repos.Find(r => r.RepoId != repoId);
            if (next is not null)
                db.Execute("UPDATE app_project_repos SET is_primary=1 WHERE workspace_id=$0 AND project_id=$1 AND repo_id=$2",
                    ws, pid, next.RepoId);
            SetPrimaryPath(db, ws, pid, next?.LocalPath, now);
        }
        db.Audit(viewer, "repo.removed", repoId, now);
        return true;
    });

    // A project that has a repo_path but no rows gets one. Clear it on last detach to prevent that.
    private static void SetPrimaryPath(Unit db, string ws, string pid, string? path, long now) =>
        db.Execute("UPDATE app_projects SET repo_path=$2,updated_at_ms=$3 WHERE workspace_id=$0 AND project_id=$1", ws, pid,
            path is { Length: > 0 } ? path : null, now);

    /// <summary>Where a turn finds a repository from its working directory, the primary one.</summary>
    internal static string FolderOf(ProjectRepoSummary repository) => repository.IsPrimary ? "." : "../" + repository.Alias;
}
